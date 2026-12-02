import crypto from 'crypto';
import { Router } from 'express';
import mongoose from 'mongoose';
import {
  ProjectModel,
  ClientModel,
  ProjectRoomModel,
  ProjectDocumentModel,
  BoqHeaderModel,
  QuotationModel,
  ExpenseModel,
  PurchaseOrderModel,
  VariationOrderModel,
  InvoiceModel,
  PaymentModel,
  OverheadAllocationModel,
  ActivityHistoryModel,
  AuditLogModel,
  NotificationModel,
  CreditNoteModel,
  RecentItemModel,
  createDoc,
  nextSequenceNumber,
  normalizeDoc,
  normalizeDocs,
} from '../../db/models.ts';
import { runInTransaction, sessionOpt } from '../../db/connection.ts';
import { CacheKeys, warmCache } from '../../lib/cache.ts';
import { AuthRequest, requireAuth, requirePermission } from '../../middleware/auth.ts';
import { asyncHandler, HttpError } from '../../middleware/errorHandler.ts';
import { computeProjectProfitability } from '../../utils/accounting.ts';
import { hasPermission } from '../../utils/rbac.ts';
import {
  assertEnum,
  optionalIsoDate,
  optionalStringId,
  parseBoundedNumber,
  parsePagination,
  requireStringId,
  sanitizeHttpUrl,
} from '../../utils/validation.ts';
import { isExpensePosted } from '../accounting/accounting.helpers.ts';

export const projectsRouter = Router();
projectsRouter.use(requireAuth);

// List Projects
projectsRouter.get(
  '/projects',
  requirePermission('projects.view'),
  asyncHandler(async (req: AuthRequest, res) => {
    const companyId = req.authUser!.companyId;
    const { limit, skip } = parsePagination(req.query as Record<string, unknown>, {
      defaultLimit: 200,
      maxLimit: 500,
    });
    const [projectRows, clientRows] = await Promise.all([
      ProjectModel.find({ companyId }).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
      ClientModel.find({ companyId }).select('name').lean(),
    ]);
    const projDocs = normalizeDocs<any>(projectRows);
    const cliMap = new Map(normalizeDocs<any>(clientRows).map((c) => [c.id, c]));

    const rows = projDocs.map((p) => ({
      id: p.id,
      projectCode: p.projectCode,
      name: p.name,
      clientId: p.clientId,
      clientName: p.clientId ? cliMap.get(p.clientId)?.name ?? null : null,
      address: p.address,
      projectType: p.projectType,
      totalAreaSft: p.totalAreaSft,
      estimatedBudget: p.estimatedBudget,
      approvedContractValue: p.approvedContractValue,
      startDate: p.startDate,
      expectedCompletionDate: p.expectedCompletionDate,
      actualCompletionDate: p.actualCompletionDate,
      status: p.status,
      description: p.description,
      thumbnailUrl: p.thumbnailUrl,
      createdAt: p.createdAt,
    }));

    res.json(rows);
  })
);

// Create Project
projectsRouter.post(
  '/projects',
  requirePermission('projects.edit'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const body = req.body;
    if (!body?.name || typeof body.name !== 'string' || !body.name.trim()) {
      throw new HttpError(400, 'Project name is required');
    }

    const clientId = optionalStringId(body.clientId, 'clientId');
    if (clientId) {
      const cli = await ClientModel.findOne({ _id: clientId, companyId: u.companyId }).select('_id').lean();
      if (!cli) throw new HttpError(404, 'Referenced client not found');
    }

    const areaSft = parseBoundedNumber(body.totalAreaSft, 'totalAreaSft', { min: 0, max: 1e9, defaultValue: 0 });
    const estBudget = parseBoundedNumber(body.estimatedBudget, 'estimatedBudget', { min: 0, max: 1e12, defaultValue: 0 });
    const contractVal = parseBoundedNumber(body.approvedContractValue, 'approvedContractValue', {
      min: 0,
      max: 1e12,
      defaultValue: 0,
    });
    const startDate =
      body.startDate !== undefined && body.startDate !== ''
        ? optionalIsoDate(body.startDate, 'startDate')
        : new Date().toISOString().slice(0, 10);
    const expectedCompletionDate = optionalIsoDate(body.expectedCompletionDate, 'expectedCompletionDate');

    const year = new Date().getUTCFullYear();
    const count = await ProjectModel.countDocuments({ companyId: u.companyId });
    const seq = await nextSequenceNumber(u.companyId, 'PRJ', year, count);
    const code =
      typeof body.projectCode === 'string' && body.projectCode.trim()
        ? body.projectCode.trim().slice(0, 64)
        : `PRJ-${year}-${String(seq).padStart(3, '0')}`;

    const created = await createDoc<any>(ProjectModel, {
      companyId: u.companyId,
      clientId,
      projectCode: code,
      name: body.name.trim().slice(0, 200),
      address: String(body.address || '').slice(0, 500),
      projectType: String(body.projectType || 'Apartment').slice(0, 80),
      totalAreaSft: String(areaSft),
      estimatedBudget: String(estBudget),
      approvedContractValue: String(contractVal),
      startDate,
      expectedCompletionDate,
      status: String(body.status || 'BOQ Preparation').slice(0, 80),
      description: String(body.description || '').slice(0, 2000),
      createdBy: u.userId,
    });

    await createDoc(ActivityHistoryModel, {
      companyId: u.companyId,
      projectId: created.id,
      userId: u.userId,
      userName: u.fullName,
      actionType: 'PROJECT_CREATED',
      title: `Created project ${created.projectCode}`,
      details: created.name,
    });

    warmCache.invalidate(CacheKeys.demoMeta());
    res.status(201).json(created);
  })
);

// Update Project Status / Details
projectsRouter.patch(
  '/projects/:id',
  requirePermission('projects.edit'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const { id } = req.params;
    const existing = normalizeDoc<any>(await ProjectModel.findOne({ _id: id, companyId: u.companyId }).lean());
    if (!existing) throw new HttpError(404, 'Project not found');

    let nextClientId = existing.clientId;
    if (req.body.clientId !== undefined) {
      nextClientId = optionalStringId(req.body.clientId, 'clientId');
      if (nextClientId) {
        const cli = await ClientModel.findOne({ _id: nextClientId, companyId: u.companyId }).select('_id').lean();
        if (!cli) throw new HttpError(404, 'Referenced client not found');
      }
    }

    const updated = normalizeDoc<any>(
      await ProjectModel.findOneAndUpdate(
        { _id: id, companyId: u.companyId },
        {
          $set: {
            name: req.body.name !== undefined ? String(req.body.name).trim().slice(0, 200) : existing.name,
            clientId: nextClientId,
            projectType: req.body.projectType ?? existing.projectType,
            totalAreaSft:
              req.body.totalAreaSft !== undefined
                ? String(parseBoundedNumber(req.body.totalAreaSft, 'totalAreaSft', { min: 0, max: 1e9 }))
                : existing.totalAreaSft,
            status: req.body.status ?? existing.status,
            estimatedBudget:
              req.body.estimatedBudget !== undefined
                ? String(parseBoundedNumber(req.body.estimatedBudget, 'estimatedBudget', { min: 0, max: 1e12 }))
                : existing.estimatedBudget,
            approvedContractValue:
              req.body.approvedContractValue !== undefined
                ? String(
                    parseBoundedNumber(req.body.approvedContractValue, 'approvedContractValue', {
                      min: 0,
                      max: 1e12,
                    })
                  )
                : existing.approvedContractValue,
            address: req.body.address ?? existing.address,
            startDate:
              req.body.startDate !== undefined ? optionalIsoDate(req.body.startDate, 'startDate') : existing.startDate,
            expectedCompletionDate:
              req.body.expectedCompletionDate !== undefined
                ? optionalIsoDate(req.body.expectedCompletionDate, 'expectedCompletionDate')
                : existing.expectedCompletionDate,
            actualCompletionDate:
              req.body.actualCompletionDate !== undefined
                ? optionalIsoDate(req.body.actualCompletionDate, 'actualCompletionDate')
                : existing.actualCompletionDate,
            description: req.body.description ?? existing.description,
            updatedAt: new Date(),
          },
        },
        { new: true }
      ).lean()
    );

    res.json(updated);
  })
);

// Full Project Workspace (parallel single-wave queries)
projectsRouter.get(
  '/projects/:id/workspace',
  requirePermission('projects.view'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const { id } = req.params;
    const [
      projRaw,
      roomsRaw,
      docsRaw,
      boqsRaw,
      qtnsRaw,
      expsRaw,
      posRaw,
      vosRaw,
      invsRaw,
      paysRaw,
      overheadsRaw,
      historyRaw,
      cnsRaw,
    ] = await Promise.all([
      ProjectModel.findOne({ _id: id, companyId: u.companyId }).lean(),
      ProjectRoomModel.find({ projectId: id, companyId: u.companyId }).lean(),
      ProjectDocumentModel.find({ projectId: id, companyId: u.companyId }).lean(),
      BoqHeaderModel.find({ projectId: id, companyId: u.companyId }).lean(),
      QuotationModel.find({ projectId: id, companyId: u.companyId }).lean(),
      ExpenseModel.find({ projectId: id, companyId: u.companyId }).lean(),
      PurchaseOrderModel.find({ projectId: id, companyId: u.companyId }).lean(),
      VariationOrderModel.find({ projectId: id, companyId: u.companyId }).lean(),
      InvoiceModel.find({ projectId: id, companyId: u.companyId }).lean(),
      PaymentModel.find({ projectId: id, companyId: u.companyId }).lean(),
      OverheadAllocationModel.find({ projectId: id, companyId: u.companyId }).lean(),
      ActivityHistoryModel.find({ projectId: id, companyId: u.companyId }).sort({ createdAt: -1 }).lean(),
      CreditNoteModel.find({ projectId: id, companyId: u.companyId }).lean(),
    ]);

    const projDoc = normalizeDoc<any>(projRaw);
    if (!projDoc) throw new HttpError(404, 'Project not found');

    const clientDoc = projDoc.clientId
      ? normalizeDoc<any>(
          await ClientModel.findOne({ _id: projDoc.clientId, companyId: u.companyId })
            .select('name phone email')
            .lean()
        )
      : null;

    const project = {
      id: projDoc.id,
      projectCode: projDoc.projectCode,
      name: projDoc.name,
      clientId: projDoc.clientId,
      clientName: clientDoc?.name ?? null,
      clientPhone: clientDoc?.phone ?? null,
      clientEmail: clientDoc?.email ?? null,
      address: projDoc.address,
      projectType: projDoc.projectType,
      totalAreaSft: projDoc.totalAreaSft,
      estimatedBudget: projDoc.estimatedBudget,
      approvedContractValue: projDoc.approvedContractValue,
      startDate: projDoc.startDate,
      expectedCompletionDate: projDoc.expectedCompletionDate,
      actualCompletionDate: projDoc.actualCompletionDate,
      status: projDoc.status,
      description: projDoc.description,
      thumbnailUrl: projDoc.thumbnailUrl,
    };

    const rooms = normalizeDocs<any>(roomsRaw);
    const docs = normalizeDocs<any>(docsRaw);
    const boqs = normalizeDocs<any>(boqsRaw);
    const qtns = normalizeDocs<any>(qtnsRaw);
    const exps = normalizeDocs<any>(expsRaw);
    const pos = normalizeDocs<any>(posRaw);
    const vos = normalizeDocs<any>(vosRaw);
    const invs = normalizeDocs<any>(invsRaw);
    const pays = normalizeDocs<any>(paysRaw);
    const overheads = normalizeDocs<any>(overheadsRaw);
    const history = normalizeDocs<any>(historyRaw);
    const cns = normalizeDocs<any>(cnsRaw);

    const approvedVos = vos.filter((v) => v.status === 'Approved');
    const approvedVarSelling = approvedVos.reduce(
      (s, v) => s + (v.variationType === 'Deduction' ? -1 : 1) * Number(v.additionalSelling),
      0
    );
    const approvedVarCost = approvedVos.reduce(
      (s, v) => s + (v.variationType === 'Deduction' ? -1 : 1) * Number(v.additionalCost),
      0
    );

    const postedExpenses = exps.filter(isExpensePosted);
    const actualDirectCost = postedExpenses.reduce((s, e) => s + Number(e.totalAmount), 0);
    const actualCashPaidOut = postedExpenses.reduce((s, e) => s + Number(e.paidAmount), 0);

    const issuedInvoicesSubtotal = invs.reduce((s, i) => s + Number(i.subtotal), 0);
    const issuedInvoicesTotal = invs.reduce((s, i) => s + Number(i.totalAmount), 0);
    const appliedClientPayments = invs.reduce((s, i) => s + Number(i.paidAmount), 0);
    const totalClientCashCollected = pays
      .filter((p) => p.paymentDirection === 'Inbound')
      .reduce((s, p) => s + Number(p.amount), 0);
    const creditNotesAmount = cns.reduce((s, cn) => s + Number(cn.amount), 0);

    const committedPoRemaining = pos
      .filter((po) => po.status !== 'Closed' && po.status !== 'Cancelled')
      .reduce((s, po) => s + Number(po.totalAmount) * 0.4, 0);

    const allocatedOverheads = overheads.reduce((s, o) => s + Number(o.amount), 0);

    const profitability = computeProjectProfitability({
      approvedContractValue: project.approvedContractValue,
      approvedVariationsSelling: approvedVarSelling,
      boqEstimatedCost: project.estimatedBudget,
      approvedVariationsCost: approvedVarCost,
      recognizedRevenue: Math.max(0, issuedInvoicesSubtotal - creditNotesAmount),
      issuedInvoices: issuedInvoicesTotal,
      appliedClientPayments,
      totalClientCashCollected,
      creditNotesAmount,
      actualDirectCost,
      actualCashPaidOut,
      committedPoRemaining,
      allocatedOverheads,
    });

    res.json({
      project,
      rooms,
      documents: docs,
      boqs,
      quotations: qtns,
      expenses: exps,
      purchaseOrders: pos,
      variationOrders: vos,
      invoices: invs,
      payments: pays,
      overheads,
      history,
      profitability,
    });
  })
);

// Add Room to Project
projectsRouter.post(
  '/projects/:id/rooms',
  requirePermission('projects.edit'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const proj = await ProjectModel.findOne({ _id: req.params.id, companyId: u.companyId }).select('_id').lean();
    if (!proj) throw new HttpError(404, 'Project not found');
    const areaSft = parseBoundedNumber(req.body.areaSft, 'areaSft', { min: 0, max: 1e9, defaultValue: 0 });
    const room = await createDoc(ProjectRoomModel, {
      companyId: u.companyId,
      projectId: req.params.id,
      name: String(req.body.name || 'New Room').trim().slice(0, 150),
      floorLevel: String(req.body.floorLevel || 'Ground Floor').trim().slice(0, 100),
      areaSft: String(areaSft),
      notes: String(req.body.notes || '').slice(0, 1000),
    });
    res.status(201).json(room);
  })
);

// Add Document record to Project
projectsRouter.post(
  '/projects/:id/documents',
  requirePermission('projects.edit'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const proj = await ProjectModel.findOne({ _id: req.params.id, companyId: u.companyId }).select('_id').lean();
    if (!proj) throw new HttpError(404, 'Project not found');
    const safeUrl = sanitizeHttpUrl(req.body.fileUrl, 'fileUrl', true);
    const doc = await createDoc(ProjectDocumentModel, {
      companyId: u.companyId,
      projectId: req.params.id,
      docType: String(req.body.docType || 'Floor Plan').slice(0, 80),
      title: String(req.body.title || 'Project Drawing').trim().slice(0, 200),
      fileName: String(req.body.fileName || 'drawing.pdf').trim().slice(0, 200),
      fileUrl: safeUrl,
      notes: String(req.body.notes || '').slice(0, 1000),
      uploadedBy: u.userId,
    });
    res.status(201).json(doc);
  })
);

// Variation Orders
projectsRouter.get(
  '/variations',
  requirePermission('boq.view'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const [voRows, projRows] = await Promise.all([
      VariationOrderModel.find({ companyId: u.companyId }).sort({ createdAt: -1 }).lean(),
      ProjectModel.find({ companyId: u.companyId }).select('name projectCode').lean(),
    ]);
    const projMap = new Map(normalizeDocs<any>(projRows).map((p) => [p.id, p]));
    const rows = normalizeDocs<any>(voRows)
      .map((v) => {
        const proj = projMap.get(v.projectId);
        if (!proj) return null;
        return {
          id: v.id,
          projectId: v.projectId,
          projectName: proj.name,
          projectCode: proj.projectCode,
          boqHeaderId: v.boqHeaderId,
          voNumber: v.voNumber,
          title: v.title,
          description: v.description,
          variationType: v.variationType,
          additionalCost: v.additionalCost,
          additionalSelling: v.additionalSelling,
          status: v.status,
          approvedAt: v.approvedAt,
          createdAt: v.createdAt,
        };
      })
      .filter(Boolean);
    res.json(rows);
  })
);

projectsRouter.post(
  '/projects/:id/variations',
  requirePermission('boq.edit'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const proj = await ProjectModel.findOne({ _id: req.params.id, companyId: u.companyId }).select('_id').lean();
    if (!proj) throw new HttpError(404, 'Project not found');

    const boqHeaderId = optionalStringId(req.body.boqHeaderId, 'boqHeaderId');
    if (boqHeaderId) {
      const boq = await BoqHeaderModel.findOne({ _id: boqHeaderId, companyId: u.companyId }).select('_id').lean();
      if (!boq) throw new HttpError(404, 'Referenced BOQ not found');
    }
    const variationType = assertEnum(req.body.variationType, ['Addition', 'Deduction'] as const, 'variationType', 'Addition');
    const additionalCost = parseBoundedNumber(req.body.additionalCost, 'additionalCost', { min: 0, max: 1e12, defaultValue: 0 });
    const additionalSelling = parseBoundedNumber(req.body.additionalSelling, 'additionalSelling', {
      min: 0,
      max: 1e12,
      defaultValue: 0,
    });

    const count = await VariationOrderModel.countDocuments({ projectId: req.params.id, companyId: u.companyId });
    const seq = await nextSequenceNumber(u.companyId, `VO:${req.params.id}`, 0, count);
    const voNumber = `VO-${String(seq).padStart(3, '0')}`;
    const vo = await createDoc(VariationOrderModel, {
      companyId: u.companyId,
      projectId: req.params.id,
      boqHeaderId,
      voNumber,
      title: String(req.body.title || 'Variation Work').trim().slice(0, 200),
      description: String(req.body.description || '').slice(0, 2000),
      variationType,
      additionalCost: String(additionalCost),
      additionalSelling: String(additionalSelling),
      status: 'Pending Approval',
      createdBy: u.userId,
    });
    res.status(201).json(vo);
  })
);

projectsRouter.patch(
  '/variations/:id/approve',
  requirePermission('boq.approve'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const vo = normalizeDoc<any>(
      await VariationOrderModel.findOne({ _id: req.params.id, companyId: u.companyId }).lean()
    );
    if (!vo) throw new HttpError(404, 'Variation order not found');
    if (vo.status === 'Approved') return res.json(vo);

    const result = await runInTransaction(async (session) => {
      const opt = sessionOpt(session);
      // Atomic status transition inside transaction prevents concurrent double-approval race
      const updatedVo = normalizeDoc<any>(
        await VariationOrderModel.findOneAndUpdate(
          { _id: vo.id, companyId: u.companyId, status: mongoose.trusted({ $ne: 'Approved' }) },
          { $set: { status: 'Approved', approvedBy: u.userId, approvedAt: new Date() } },
          { new: true, ...opt }
        ).lean()
      );
      if (!updatedVo) {
        const current = normalizeDoc<any>(
          await VariationOrderModel.findOne({ _id: vo.id, companyId: u.companyId }, null, opt).lean()
        );
        return current;
      }

      const proj = normalizeDoc<any>(
        await ProjectModel.findOne({ _id: vo.projectId, companyId: u.companyId }, null, opt).lean()
      );
      if (proj) {
        const sign = vo.variationType === 'Deduction' ? -1 : 1;
        const nextContract = Math.max(0, Number(proj.approvedContractValue) + sign * Number(vo.additionalSelling));
        const nextBudget = Math.max(0, Number(proj.estimatedBudget) + sign * Number(vo.additionalCost));
        await ProjectModel.updateOne(
          { _id: proj.id, companyId: u.companyId },
          {
            $set: {
              approvedContractValue: nextContract.toFixed(4),
              estimatedBudget: nextBudget.toFixed(4),
              updatedAt: new Date(),
            },
          },
          opt
        );
      }

      await createDoc(
        ActivityHistoryModel,
        {
          companyId: u.companyId,
          projectId: vo.projectId,
          userId: u.userId,
          userName: u.fullName,
          actionType: 'VO_APPROVED',
          title: `Approved Variation ${vo.voNumber}`,
          details: `${vo.title} — Selling BDT ${vo.additionalSelling}`,
        },
        session
      );

      return updatedVo;
    });

    res.json(result);
  })
);

projectsRouter.patch(
  '/variations/:id/reject',
  requirePermission('boq.approve'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const vo = normalizeDoc<any>(
      await VariationOrderModel.findOne({ _id: req.params.id, companyId: u.companyId }).lean()
    );
    if (!vo) throw new HttpError(404, 'Variation order not found');
    if (vo.status === 'Approved') {
      throw new HttpError(409, 'Approved variation order cannot be rejected');
    }
    const updated = normalizeDoc<any>(
      await VariationOrderModel.findOneAndUpdate(
        { _id: vo.id, companyId: u.companyId },
        { $set: { status: 'Rejected' } },
        { new: true }
      ).lean()
    );
    res.json(updated);
  })
);

// Project Documents Registry
projectsRouter.get(
  '/documents',
  requirePermission('projects.view'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const [docRows, projRows] = await Promise.all([
      ProjectDocumentModel.find({ companyId: u.companyId }).sort({ createdAt: -1 }).lean(),
      ProjectModel.find({ companyId: u.companyId }).select('name projectCode').lean(),
    ]);
    const projMap = new Map(normalizeDocs<any>(projRows).map((p) => [p.id, p]));
    const rows = normalizeDocs<any>(docRows)
      .map((d) => {
        const proj = projMap.get(d.projectId);
        if (!proj) return null;
        return {
          id: d.id,
          projectId: d.projectId,
          projectName: proj.name,
          projectCode: proj.projectCode,
          docType: d.docType,
          title: d.title,
          fileName: d.fileName,
          fileUrl: d.fileUrl,
          notes: d.notes,
          createdAt: d.createdAt,
        };
      })
      .filter(Boolean);
    res.json(rows);
  })
);

projectsRouter.post(
  '/documents',
  requirePermission('projects.edit'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const projectId = requireStringId(req.body?.projectId, 'projectId');
    const title = typeof req.body?.title === 'string' ? req.body.title.trim() : '';
    if (!title) throw new HttpError(400, 'Document title is required');
    const proj = await ProjectModel.findOne({ _id: projectId, companyId: u.companyId }).select('_id').lean();
    if (!proj) throw new HttpError(404, 'Project not found');
    const safeUrl = sanitizeHttpUrl(req.body?.fileUrl, 'fileUrl', true);

    const created = await createDoc(ProjectDocumentModel, {
      companyId: u.companyId,
      projectId,
      docType: String(req.body?.docType || 'Floor Plan').slice(0, 80),
      title: title.slice(0, 200),
      fileName: String(req.body?.fileName || 'drawing.pdf').trim().slice(0, 200),
      fileUrl: safeUrl,
      notes: String(req.body?.notes || '').slice(0, 1000),
      uploadedBy: u.userId,
    });
    res.status(201).json(created);
  })
);

// Recent Items
projectsRouter.get(
  '/recents',
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const rows = await RecentItemModel.find({ companyId: u.companyId, userId: u.userId })
      .sort({ accessedAt: -1 })
      .limit(20)
      .lean();
    res.json(normalizeDocs(rows));
  })
);

projectsRouter.post(
  '/recents',
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const { entityType, entityId, title, subtitle = '', route } = req.body;
    if (!entityType || !entityId || !title || !route) {
      throw new HttpError(400, 'entityType, entityId, title, and route are required');
    }
    const row = normalizeDoc<any>(
      await RecentItemModel.findOneAndUpdate(
        {
          companyId: u.companyId,
          userId: u.userId,
          entityType: String(entityType),
          entityId: String(entityId),
        },
        {
          $set: {
            title: String(title),
            subtitle: String(subtitle),
            route: String(route),
            accessedAt: new Date(),
          },
          $setOnInsert: {
            _id: crypto.randomUUID(),
            companyId: u.companyId,
            userId: u.userId,
            entityType: String(entityType),
            entityId: String(entityId),
          },
        },
        { upsert: true, new: true }
      ).lean()
    );
    res.json(row);
  })
);

// Delete Project (with cleanup/unlinking of child entities)
projectsRouter.delete(
  '/projects/:id',
  requirePermission('projects.edit'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const proj = normalizeDoc<any>(
      await ProjectModel.findOne({ _id: req.params.id, companyId: u.companyId }).lean()
    );
    if (!proj) throw new HttpError(404, 'Project not found');

    await runInTransaction(async (session) => {
      const opt = sessionOpt(session);
      await Promise.all([
        ProjectRoomModel.deleteMany({ projectId: proj.id, companyId: u.companyId }, opt),
        ProjectDocumentModel.deleteMany({ projectId: proj.id, companyId: u.companyId }, opt),
        VariationOrderModel.deleteMany({ projectId: proj.id, companyId: u.companyId }, opt),
        OverheadAllocationModel.deleteMany({ projectId: proj.id, companyId: u.companyId }, opt),
        RecentItemModel.deleteMany({ entityType: 'PROJECT', entityId: proj.id, companyId: u.companyId }, opt),
        NotificationModel.deleteMany({ projectId: proj.id, companyId: u.companyId }, opt),
        BoqHeaderModel.updateMany({ projectId: proj.id, companyId: u.companyId }, { $set: { projectId: null } }, opt),
        QuotationModel.updateMany({ projectId: proj.id, companyId: u.companyId }, { $set: { projectId: null } }, opt),
        ExpenseModel.updateMany({ projectId: proj.id, companyId: u.companyId }, { $set: { projectId: null } }, opt),
        PurchaseOrderModel.updateMany({ projectId: proj.id, companyId: u.companyId }, { $set: { projectId: null } }, opt),
        InvoiceModel.updateMany({ projectId: proj.id, companyId: u.companyId }, { $set: { projectId: null } }, opt),
        PaymentModel.updateMany({ projectId: proj.id, companyId: u.companyId }, { $set: { projectId: null } }, opt),
        CreditNoteModel.updateMany({ projectId: proj.id, companyId: u.companyId }, { $set: { projectId: null } }, opt),
        ProjectModel.deleteOne({ _id: proj.id, companyId: u.companyId }, opt),
        createDoc(
          AuditLogModel,
          {
            companyId: u.companyId,
            userId: u.userId,
            userEmail: u.email,
            action: 'PROJECT_DELETED',
            entityType: 'project',
            entityId: proj.id,
            newValueJson: { projectCode: proj.projectCode, name: proj.name },
          },
          session
        ),
      ]);
    });

    res.json({ ok: true, id: proj.id });
  })
);

// Delete Project Room
projectsRouter.delete(
  '/projects/:projectId/rooms/:roomId',
  requirePermission('projects.edit'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const del = await ProjectRoomModel.deleteOne({
      _id: req.params.roomId,
      projectId: req.params.projectId,
      companyId: u.companyId,
    });
    if (!del.deletedCount) throw new HttpError(404, 'Room not found');
    res.json({ ok: true, id: req.params.roomId });
  })
);

projectsRouter.delete(
  '/rooms/:roomId',
  requirePermission('projects.edit'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const del = await ProjectRoomModel.deleteOne({ _id: req.params.roomId, companyId: u.companyId });
    if (!del.deletedCount) throw new HttpError(404, 'Room not found');
    res.json({ ok: true, id: req.params.roomId });
  })
);

// Delete Variation Order (reversing approved contract delta if linked to a project)
projectsRouter.delete(
  '/variations/:id',
  requirePermission('boq.edit'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const vo = normalizeDoc<any>(
      await VariationOrderModel.findOne({ _id: req.params.id, companyId: u.companyId }).lean()
    );
    if (!vo) throw new HttpError(404, 'Variation order not found');
    if (vo.status === 'Approved' && !hasPermission(u.permissions, 'boq.approve', u.roleCode)) {
      throw new HttpError(403, 'Deleting an approved variation order requires BOQ approval permission.');
    }

    await runInTransaction(async (session) => {
      const opt = sessionOpt(session);
      if (vo.status === 'Approved' && vo.projectId) {
        const proj = normalizeDoc<any>(
          await ProjectModel.findOne({ _id: vo.projectId, companyId: u.companyId }, null, opt).lean()
        );
        if (proj) {
          const sign = vo.variationType === 'Deduction' ? -1 : 1;
          const nextContract = Math.max(0, Number(proj.approvedContractValue || 0) - sign * Number(vo.additionalSelling || 0));
          const nextBudget = Math.max(0, Number(proj.estimatedBudget || 0) - sign * Number(vo.additionalCost || 0));
          await ProjectModel.updateOne(
            { _id: proj.id, companyId: u.companyId },
            { $set: { approvedContractValue: nextContract.toFixed(4), estimatedBudget: nextBudget.toFixed(4) } },
            opt
          );
        }
      }
      await VariationOrderModel.deleteOne({ _id: vo.id, companyId: u.companyId }, opt);
    });

    res.json({ ok: true, id: vo.id });
  })
);

// Delete Project Document
projectsRouter.delete(
  '/documents/:id',
  requirePermission('projects.edit'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const del = await ProjectDocumentModel.deleteOne({ _id: req.params.id, companyId: u.companyId });
    if (!del.deletedCount) throw new HttpError(404, 'Document not found');
    res.json({ ok: true, id: req.params.id });
  })
);

// Delete Recent Item
projectsRouter.delete(
  '/recents/:id',
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    await RecentItemModel.deleteOne({ _id: req.params.id, companyId: u.companyId, userId: u.userId });
    res.json({ ok: true, id: req.params.id });
  })
);

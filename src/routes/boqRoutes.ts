import crypto from 'crypto';
import { Router } from 'express';
import {
  ProjectModel,
  ClientModel,
  ProjectRoomModel,
  ProjectDocumentModel,
  BoqHeaderModel,
  BoqVersionModel,
  BoqSectionModel,
  BoqItemModel,
  QuotationModel,
  ExpenseModel,
  PurchaseOrderModel,
  VariationOrderModel,
  InvoiceModel,
  PaymentModel,
  OverheadAllocationModel,
  ActivityHistoryModel,
  AuditLogModel,
  CompanySettingsModel,
  CreditNoteModel,
  BoqTemplateModel,
  BoqTemplateItemModel,
  MaterialRecipeModel,
  MaterialRecipeItemModel,
  RecentItemModel,
  createDoc,
  insertManyDocs,
  normalizeDoc,
  normalizeDocs,
} from '../db/models.ts';
import { runInTransaction, sessionOpt } from '../db/connection.ts';
import { AuthRequest, requireAuth, requirePermission } from '../middleware/auth.ts';
import {
  calculateBoqRow,
  CalcMethod,
  MeasurementMode,
  CostingMode,
  DeductionScope,
  serializeMeasurementResult,
} from '../utils/measurement.ts';
import { computeProjectProfitability } from '../utils/accounting.ts';

export const boqRouter = Router();

boqRouter.use(requireAuth);

// List Projects
boqRouter.get('/projects', requirePermission('projects.view'), async (req: AuthRequest, res) => {
  try {
    const companyId = req.authUser!.companyId;
    const [projectRows, clientRows] = await Promise.all([
      ProjectModel.find({ companyId }).sort({ createdAt: -1 }).lean(),
      ClientModel.find({ companyId }).lean(),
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
  } catch (error) {
    console.error('Get projects error:', error);
    res.status(500).json({ error: 'Failed to load projects' });
  }
});

// Create Project
boqRouter.post('/projects', requirePermission('projects.edit'), async (req: AuthRequest, res) => {
  try {
    const u = req.authUser!;
    const body = req.body;
    if (!body?.name) return res.status(400).json({ error: 'Project name is required' });

    const count = await ProjectModel.countDocuments({ companyId: u.companyId });
    const code = body.projectCode || `PRJ-2026-${String(count + 1).padStart(3, '0')}`;

    const created = await createDoc<any>(ProjectModel, {
      companyId: u.companyId,
      clientId: body.clientId || null,
      projectCode: code,
      name: String(body.name).trim(),
      address: String(body.address || ''),
      projectType: String(body.projectType || 'Apartment'),
      totalAreaSft: String(body.totalAreaSft || 0),
      estimatedBudget: String(body.estimatedBudget || 0),
      approvedContractValue: String(body.approvedContractValue || 0),
      startDate: String(body.startDate || new Date().toISOString().slice(0, 10)),
      expectedCompletionDate: String(body.expectedCompletionDate || ''),
      status: String(body.status || 'BOQ Preparation'),
      description: String(body.description || ''),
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

    res.status(201).json(created);
  } catch (error) {
    console.error('Create project error:', error);
    res.status(500).json({ error: 'Failed to create project' });
  }
});

// Update Project Status / Details
boqRouter.patch('/projects/:id', requirePermission('projects.edit'), async (req: AuthRequest, res) => {
  try {
    const u = req.authUser!;
    const { id } = req.params;
    const existing = normalizeDoc<any>(await ProjectModel.findOne({ _id: id, companyId: u.companyId }).lean());
    if (!existing) return res.status(404).json({ error: 'Project not found' });

    const updated = normalizeDoc<any>(
      await ProjectModel.findOneAndUpdate(
        { _id: id, companyId: u.companyId },
        {
          $set: {
            name: req.body.name ?? existing.name,
            clientId: req.body.clientId !== undefined ? req.body.clientId || null : existing.clientId,
            projectType: req.body.projectType ?? existing.projectType,
            totalAreaSft: req.body.totalAreaSft !== undefined ? String(req.body.totalAreaSft) : existing.totalAreaSft,
            status: req.body.status ?? existing.status,
            estimatedBudget: req.body.estimatedBudget !== undefined ? String(req.body.estimatedBudget) : existing.estimatedBudget,
            approvedContractValue:
              req.body.approvedContractValue !== undefined ? String(req.body.approvedContractValue) : existing.approvedContractValue,
            address: req.body.address ?? existing.address,
            startDate: req.body.startDate ?? existing.startDate,
            expectedCompletionDate: req.body.expectedCompletionDate ?? existing.expectedCompletionDate,
            actualCompletionDate: req.body.actualCompletionDate ?? existing.actualCompletionDate,
            description: req.body.description ?? existing.description,
            updatedAt: new Date(),
          },
        },
        { new: true }
      ).lean()
    );

    res.json(updated);
  } catch (error) {
    console.error('Update project error:', error);
    res.status(500).json({ error: 'Failed to update project' });
  }
});

// Full Project Workspace
boqRouter.get('/projects/:id/workspace', requirePermission('projects.view'), async (req: AuthRequest, res) => {
  try {
    const u = req.authUser!;
    const { id } = req.params;
    const projDoc = normalizeDoc<any>(await ProjectModel.findOne({ _id: id, companyId: u.companyId }).lean());
    if (!projDoc) return res.status(404).json({ error: 'Project not found' });

    const clientDoc = projDoc.clientId
      ? normalizeDoc<any>(await ClientModel.findOne({ _id: projDoc.clientId, companyId: u.companyId }).lean())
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

    const [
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
    const approvedVarSelling = approvedVos.reduce((s, v) => s + Number(v.additionalSelling), 0);
    const approvedVarCost = approvedVos.reduce((s, v) => s + Number(v.additionalCost), 0);

    const postedExpenses = exps.filter(
      (e) => e.postingStatus === 'Posted' || e.approvalStatus === 'Posted' || e.approvalStatus === 'Paid'
    );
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
      recognizedRevenue: issuedInvoicesSubtotal,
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
  } catch (error) {
    console.error('Project workspace error:', error);
    res.status(500).json({ error: 'Failed to load project workspace' });
  }
});

// Add Room to Project
boqRouter.post('/projects/:id/rooms', requirePermission('projects.edit'), async (req: AuthRequest, res) => {
  try {
    const u = req.authUser!;
    const room = await createDoc(ProjectRoomModel, {
      companyId: u.companyId,
      projectId: req.params.id,
      name: String(req.body.name || 'New Room'),
      floorLevel: String(req.body.floorLevel || 'Ground Floor'),
      areaSft: String(req.body.areaSft || 0),
      notes: String(req.body.notes || ''),
    });
    res.status(201).json(room);
  } catch (error) {
    console.error('Add room error:', error);
    res.status(500).json({ error: 'Failed to add room' });
  }
});

// Add Document record to Project
boqRouter.post('/projects/:id/documents', requirePermission('projects.edit'), async (req: AuthRequest, res) => {
  try {
    const u = req.authUser!;
    const doc = await createDoc(ProjectDocumentModel, {
      companyId: u.companyId,
      projectId: req.params.id,
      docType: String(req.body.docType || 'Floor Plan'),
      title: String(req.body.title || 'Project Drawing'),
      fileName: String(req.body.fileName || 'drawing.pdf'),
      fileUrl: String(req.body.fileUrl || ''),
      notes: String(req.body.notes || ''),
      uploadedBy: u.userId,
    });
    res.status(201).json(doc);
  } catch (error) {
    console.error('Add document error:', error);
    res.status(500).json({ error: 'Failed to save document metadata' });
  }
});

// Variation Orders
boqRouter.get('/variations', requirePermission('boq.view'), async (req: AuthRequest, res) => {
  try {
    const u = req.authUser!;
    const [voRows, projRows] = await Promise.all([
      VariationOrderModel.find({ companyId: u.companyId }).sort({ createdAt: -1 }).lean(),
      ProjectModel.find({ companyId: u.companyId }).lean(),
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
  } catch (error) {
    console.error('List variations error:', error);
    res.status(500).json({ error: 'Failed to load variation orders' });
  }
});

boqRouter.post('/projects/:id/variations', requirePermission('boq.edit'), async (req: AuthRequest, res) => {
  try {
    const u = req.authUser!;
    const proj = await ProjectModel.findOne({ _id: req.params.id, companyId: u.companyId }).lean();
    if (!proj) return res.status(404).json({ error: 'Project not found' });

    const count = await VariationOrderModel.countDocuments({ projectId: req.params.id, companyId: u.companyId });
    const voNumber = `VO-${String(count + 1).padStart(3, '0')}`;
    const vo = await createDoc(VariationOrderModel, {
      companyId: u.companyId,
      projectId: req.params.id,
      boqHeaderId: req.body.boqHeaderId || null,
      voNumber,
      title: String(req.body.title || 'Variation Work'),
      description: String(req.body.description || ''),
      variationType: String(req.body.variationType || 'Addition'),
      additionalCost: String(req.body.additionalCost || 0),
      additionalSelling: String(req.body.additionalSelling || 0),
      status: 'Pending Approval',
      createdBy: u.userId,
    });
    res.status(201).json(vo);
  } catch (error) {
    console.error('Create VO error:', error);
    res.status(500).json({ error: 'Failed to create variation order' });
  }
});

boqRouter.patch('/variations/:id/approve', requirePermission('boq.approve'), async (req: AuthRequest, res) => {
  try {
    const u = req.authUser!;
    const vo = normalizeDoc<any>(
      await VariationOrderModel.findOne({ _id: req.params.id, companyId: u.companyId }).lean()
    );
    if (!vo) return res.status(404).json({ error: 'Variation order not found' });
    if (vo.status === 'Approved') return res.json(vo);

    const result = await runInTransaction(async (session) => {
      const opt = sessionOpt(session);
      const updatedVo = normalizeDoc<any>(
        await VariationOrderModel.findOneAndUpdate(
          { _id: vo.id, companyId: u.companyId },
          { $set: { status: 'Approved', approvedBy: u.userId, approvedAt: new Date() } },
          { new: true, ...opt }
        ).lean()
      );

      const proj = normalizeDoc<any>(await ProjectModel.findById(vo.projectId, null, opt).lean());
      if (proj) {
        const sign = vo.variationType === 'Deduction' ? -1 : 1;
        const nextContract = Number(proj.approvedContractValue) + sign * Number(vo.additionalSelling);
        const nextBudget = Number(proj.estimatedBudget) + sign * Number(vo.additionalCost);
        await ProjectModel.updateOne(
          { _id: proj.id },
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
  } catch (error) {
    console.error('Approve VO error:', error);
    res.status(500).json({ error: 'Failed to approve variation order' });
  }
});

boqRouter.patch('/variations/:id/reject', requirePermission('boq.approve'), async (req: AuthRequest, res) => {
  try {
    const u = req.authUser!;
    const vo = normalizeDoc<any>(
      await VariationOrderModel.findOne({ _id: req.params.id, companyId: u.companyId }).lean()
    );
    if (!vo) return res.status(404).json({ error: 'Variation order not found' });
    if (vo.status === 'Approved') {
      return res.status(409).json({ error: 'Approved variation order cannot be rejected' });
    }
    const updated = normalizeDoc<any>(
      await VariationOrderModel.findOneAndUpdate(
        { _id: vo.id, companyId: u.companyId },
        { $set: { status: 'Rejected' } },
        { new: true }
      ).lean()
    );
    res.json(updated);
  } catch (error) {
    console.error('Reject VO error:', error);
    res.status(500).json({ error: 'Failed to reject variation order' });
  }
});

// List all BOQs
boqRouter.get('/boqs', requirePermission('boq.view'), async (req: AuthRequest, res) => {
  try {
    const u = req.authUser!;
    const [headerDocs, projDocs, verDocs] = await Promise.all([
      BoqHeaderModel.find({ companyId: u.companyId }).sort({ updatedAt: -1 }).lean(),
      ProjectModel.find({ companyId: u.companyId }).lean(),
      BoqVersionModel.find({ companyId: u.companyId }).lean(),
    ]);

    const projMap = new Map(normalizeDocs<any>(projDocs).map((p) => [p.id, p]));
    const versions = normalizeDocs<any>(verDocs);

    const enriched = normalizeDocs<any>(headerDocs)
      .map((h) => {
        const proj = projMap.get(h.projectId);
        if (!proj) return null;
        const myVersions = versions
          .filter((v) => v.boqHeaderId === h.id)
          .sort((a, b) => b.versionNumber - a.versionNumber);
        const activeVer = myVersions.find((v) => v.id === h.activeVersionId) || myVersions[0];
        return {
          id: h.id,
          projectId: h.projectId,
          projectName: proj.name,
          projectCode: proj.projectCode,
          boqCode: h.boqCode,
          title: h.title,
          activeVersionId: h.activeVersionId,
          status: h.status,
          measurementMode: h.measurementMode,
          updatedAt: h.updatedAt,
          versions: myVersions,
          totalCost: activeVer ? Number(activeVer.totalEstimatedCost) : 0,
          totalAmount: activeVer ? Number(activeVer.totalSellingAmount) : 0,
          totalProfit: activeVer ? Number(activeVer.totalProfit) : 0,
          activeVersionLabel: activeVer?.versionLabel || 'Draft V1',
        };
      })
      .filter(Boolean);

    res.json(enriched);
  } catch (error) {
    console.error('List BOQs error:', error);
    res.status(500).json({ error: 'Failed to load BOQs' });
  }
});

// Create BOQ Header + Initial Draft V1
boqRouter.post('/boqs', requirePermission('boq.edit'), async (req: AuthRequest, res) => {
  try {
    const u = req.authUser!;
    const { projectId, title, measurementMode = 'shorthand', notes = '' } = req.body;
    if (!projectId || !title) {
      return res.status(400).json({ error: 'Project and BOQ title are required' });
    }

    const count = await BoqHeaderModel.countDocuments({ companyId: u.companyId });
    const boqCode = `BOQ-${String(count + 1).padStart(3, '0')}`;

    const created = await runInTransaction(async (session) => {
      const opt = sessionOpt(session);
      const header = await createDoc<any>(
        BoqHeaderModel,
        {
          companyId: u.companyId,
          projectId,
          boqCode,
          title: String(title).trim(),
          status: 'Draft',
          measurementMode,
          notes,
          createdBy: u.userId,
        },
        session
      );

      const v1 = await createDoc<any>(
        BoqVersionModel,
        {
          companyId: u.companyId,
          boqHeaderId: header.id,
          versionLabel: 'Draft V1',
          versionNumber: 1,
          status: 'Draft',
          isLocked: false,
          createdBy: u.userId,
        },
        session
      );

      const updatedHeader = normalizeDoc<any>(
        await BoqHeaderModel.findOneAndUpdate(
          { _id: header.id },
          { $set: { activeVersionId: v1.id } },
          { new: true, ...opt }
        ).lean()
      );

      await createDoc(
        ActivityHistoryModel,
        {
          companyId: u.companyId,
          projectId,
          userId: u.userId,
          userName: u.fullName,
          actionType: 'BOQ_CREATED',
          title: `Created ${boqCode} (${title})`,
          details: 'Initialized Draft V1 in Bangladeshi feet-inch mode.',
        },
        session
      );

      return { header: updatedHeader, version: v1 };
    });

    res.status(201).json(created);
  } catch (error) {
    console.error('Create BOQ error:', error);
    res.status(500).json({ error: 'Failed to create BOQ' });
  }
});

// Get single BOQ with versions & items
boqRouter.get('/boqs/:id', requirePermission('boq.view'), async (req: AuthRequest, res) => {
  try {
    const u = req.authUser!;
    const header = normalizeDoc<any>(
      await BoqHeaderModel.findOne({ _id: req.params.id, companyId: u.companyId }).lean()
    );
    if (!header) return res.status(404).json({ error: 'BOQ not found' });

    const [projectDoc, verDocs] = await Promise.all([
      ProjectModel.findById(header.projectId).lean(),
      BoqVersionModel.find({ boqHeaderId: header.id, companyId: u.companyId })
        .sort({ versionNumber: -1 })
        .lean(),
    ]);

    const project = normalizeDoc<any>(projectDoc);
    const versions = normalizeDocs<any>(verDocs);
    const requestedVerId = (req.query.versionId as string) || header.activeVersionId || versions[0]?.id;
    const activeVersion = versions.find((v) => v.id === requestedVerId) || versions[0];

    const [itemDocs, sectionDocs] = activeVersion
      ? await Promise.all([
          BoqItemModel.find({ boqVersionId: activeVersion.id, companyId: u.companyId })
            .sort({ sortOrder: 1, slNumber: 1 })
            .lean(),
          BoqSectionModel.find({ boqVersionId: activeVersion.id, companyId: u.companyId })
            .sort({ sortOrder: 1 })
            .lean(),
        ])
      : [[], []];

    res.json({
      header,
      project,
      versions,
      activeVersion,
      sections: normalizeDocs<any>(sectionDocs),
      items: normalizeDocs<any>(itemDocs),
    });
  } catch (error) {
    console.error('Get BOQ detail error:', error);
    res.status(500).json({ error: 'Failed to load BOQ details' });
  }
});

// Save items for an unlocked BOQ version (server-authoritative Feet-Inch recalculation + optimistic concurrency)
boqRouter.put('/boq-versions/:versionId/items', requirePermission('boq.edit'), async (req: AuthRequest, res) => {
  try {
    const u = req.authUser!;
    const { versionId } = req.params;
    const { items = [], measurementMode = 'shorthand', expectedVersion } = req.body;

    const version = normalizeDoc<any>(
      await BoqVersionModel.findOne({ _id: versionId, companyId: u.companyId }).lean()
    );
    if (!version) return res.status(404).json({ error: 'BOQ version not found' });
    if (version.isLocked) {
      return res.status(409).json({
        error: `Version "${version.versionLabel}" is locked/approved. Create a new revision to make changes.`,
      });
    }
    if (expectedVersion !== undefined && Number(expectedVersion) !== version.version) {
      return res.status(409).json({
        error: 'BOQ version was modified by another session. Reload the sheet to inspect the latest changes before saving.',
      });
    }

    const settings = normalizeDoc<any>(await CompanySettingsModel.findOne({ companyId: u.companyId }).lean());
    const roundingInc = settings?.billingRoundingIncrement || '0';

    const header = normalizeDoc<any>(
      await BoqHeaderModel.findOne({ _id: version.boqHeaderId, companyId: u.companyId }).lean()
    );

    const computedRows: Array<Record<string, any>> = [];
    let sumCost = 0;
    let sumAmount = 0;

    for (let i = 0; i < items.length; i++) {
      const row = items[i];
      if (row.isManualOverride && !String(row.overrideReason || '').trim()) {
        return res.status(400).json({
          error: `Row #${i + 1} (${row.itemCode || row.description}) requires an override explanation.`,
        });
      }

      const costingMode = (row.costingMode === 'all_inclusive' ? 'all_inclusive' : 'detailed') as CostingMode;
      const deductionScope = (row.deductionScope === 'per_item' ? 'per_item' : 'total_line') as DeductionScope;

      const calc = calculateBoqRow({
        calcMethod: (row.calcMethod || 'face_area') as CalcMethod,
        measurementMode: (row.measurementMode || measurementMode || 'shorthand') as MeasurementMode,
        lengthInput: String(row.lengthInput ?? '0'),
        widthHeightInput: String(row.widthHeightInput ?? '0'),
        depthInput: String(row.depthInput ?? '0'),
        quantity: row.quantity ?? 1,
        deductionQty: row.deductionQty ?? 0,
        deductionScope,
        wastagePct: row.wastagePct ?? 0,
        costingMode,
        allInclusiveRate: row.allInclusiveRate ?? 0,
        materialRate: row.materialRate ?? 0,
        labourRate: row.labourRate ?? 0,
        sellingRate: row.sellingRate ?? 0,
        billingRoundingIncrement: roundingInc,
        customFormula: row.customFormula || '',
        manualOverrideQty: row.isManualOverride ? row.manualQty ?? row.calculatedQty : null,
      });

      sumCost += calc.totalCost.toNumber();
      sumAmount += calc.totalAmount.toNumber();

      computedRows.push({
        companyId: u.companyId,
        boqVersionId: versionId,
        slNumber: i + 1,
        itemCode: String(row.itemCode || `ITM-${String(i + 1).padStart(2, '0')}`),
        workCategory: String(row.workCategory || 'Interior Work'),
        location: String(row.location || 'General'),
        description: String(row.description || 'Interior specification'),
        calcMethod: String(row.calcMethod || 'face_area'),
        lengthInput: String(row.lengthInput ?? '0'),
        widthHeightInput: String(row.widthHeightInput ?? '0'),
        depthInput: String(row.depthInput ?? '0'),
        quantity: String(row.quantity ?? 1),
        unit: String(row.unit || 'SFT'),
        calculatedQty: calc.calculatedQty.toFixed(6),
        deductionQty: calc.deductionQty.toFixed(6),
        deductionScope,
        netQty: calc.netQty.toFixed(6),
        wastagePct: String(row.wastagePct ?? 0),
        costingMode,
        allInclusiveRate: String(row.allInclusiveRate ?? 0),
        materialRate: String(row.materialRate ?? 0),
        labourRate: String(row.labourRate ?? 0),
        costRate: calc.costRate.toFixed(4),
        sellingRate: String(row.sellingRate ?? 0),
        totalCost: calc.totalCost.toFixed(4),
        totalAmount: calc.totalAmount.toFixed(4),
        profit: calc.profit.toFixed(4),
        isManualOverride: Boolean(row.isManualOverride),
        overrideReason: String(row.overrideReason || ''),
        customFormula: String(row.customFormula || ''),
        remarks: String(row.remarks || ''),
        sortOrder: i + 1,
      });
    }

    const totalProfit = sumAmount - sumCost;

    const txResult = await runInTransaction(async (session) => {
      const opt = sessionOpt(session);
      await BoqItemModel.deleteMany({ boqVersionId: versionId, companyId: u.companyId }, opt);
      const inserted = await insertManyDocs(BoqItemModel, computedRows, session);

      const nextVersion = version.version + 1;
      await BoqVersionModel.updateOne(
        { _id: versionId, companyId: u.companyId },
        {
          $set: {
            totalEstimatedCost: sumCost.toFixed(4),
            totalSellingAmount: sumAmount.toFixed(4),
            totalProfit: totalProfit.toFixed(4),
            version: nextVersion,
          },
        },
        opt
      );

      if (header) {
        await BoqHeaderModel.updateOne(
          { _id: header.id, companyId: u.companyId },
          { $set: { activeVersionId: versionId, measurementMode, updatedAt: new Date() } },
          opt
        );

        await createDoc(
          ActivityHistoryModel,
          {
            companyId: u.companyId,
            projectId: header.projectId,
            userId: u.userId,
            userName: u.fullName,
            actionType: 'BOQ_SAVED',
            title: `Updated ${header.boqCode} (${version.versionLabel})`,
            details: `${computedRows.length} items · Selling Total BDT ${sumAmount.toFixed(2)}`,
          },
          session
        );
      }

      return { inserted, nextVersion };
    });

    res.json({
      items: txResult.inserted,
      version: txResult.nextVersion,
      totals: {
        totalEstimatedCost: Number(sumCost.toFixed(2)),
        totalSellingAmount: Number(sumAmount.toFixed(2)),
        totalProfit: Number(totalProfit.toFixed(2)),
      },
    });
  } catch (error: any) {
    console.error('Save BOQ items error:', error);
    res.status(400).json({ error: error?.message || 'Failed to recalculate and save BOQ items' });
  }
});

// Create new BOQ Version (Clone or Approve/Lock)
boqRouter.post('/boqs/:id/versions', requirePermission('boq.edit'), async (req: AuthRequest, res) => {
  try {
    const u = req.authUser!;
    const { id } = req.params;
    const {
      sourceVersionId,
      versionLabel = 'Revised V2',
      lockVersion = false,
      approveAsClientContract = false,
      notes = '',
    } = req.body;

    if (approveAsClientContract && u.roleCode !== 'owner' && u.roleCode !== 'md' && u.roleCode !== 'estimator' && u.roleCode !== 'super_admin') {
      return res.status(403).json({ error: 'Insufficient permission to approve BOQ version' });
    }

    const header = normalizeDoc<any>(await BoqHeaderModel.findOne({ _id: id, companyId: u.companyId }).lean());
    if (!header) return res.status(404).json({ error: 'BOQ not found' });

    const existingVersions = normalizeDocs<any>(await BoqVersionModel.find({ boqHeaderId: id }).lean());
    const maxNum = existingVersions.reduce((m, v) => Math.max(m, v.versionNumber), 0);

    const srcId = sourceVersionId || header.activeVersionId || existingVersions[0]?.id;
    const srcVersion = existingVersions.find((v) => v.id === srcId);
    const srcItems = srcId
      ? normalizeDocs<any>(await BoqItemModel.find({ boqVersionId: srcId }).sort({ sortOrder: 1 }).lean())
      : [];

    const created = await runInTransaction(async (session) => {
      const opt = sessionOpt(session);
      const newVer = await createDoc<any>(
        BoqVersionModel,
        {
          companyId: u.companyId,
          boqHeaderId: id,
          versionLabel: String(versionLabel),
          versionNumber: maxNum + 1,
          status: approveAsClientContract ? 'Approved' : 'Draft',
          isLocked: Boolean(lockVersion || approveAsClientContract),
          totalEstimatedCost: srcVersion?.totalEstimatedCost || '0',
          totalSellingAmount: srcVersion?.totalSellingAmount || '0',
          totalProfit: srcVersion?.totalProfit || '0',
          notes,
          createdBy: u.userId,
          ...(approveAsClientContract ? { approvedBy: u.userId, approvedAt: new Date() } : {}),
        },
        session
      );

      if (srcItems.length > 0) {
        await insertManyDocs(
          BoqItemModel,
          srcItems.map((it) => ({
            companyId: u.companyId,
            boqVersionId: newVer.id,
            slNumber: it.slNumber,
            itemCode: it.itemCode,
            workCategory: it.workCategory,
            location: it.location,
            description: it.description,
            calcMethod: it.calcMethod,
            lengthInput: it.lengthInput,
            widthHeightInput: it.widthHeightInput,
            depthInput: it.depthInput,
            quantity: it.quantity,
            unit: it.unit,
            calculatedQty: it.calculatedQty,
            deductionQty: it.deductionQty,
            deductionScope: it.deductionScope,
            netQty: it.netQty,
            wastagePct: it.wastagePct,
            costingMode: it.costingMode,
            allInclusiveRate: it.allInclusiveRate,
            materialRate: it.materialRate,
            labourRate: it.labourRate,
            costRate: it.costRate,
            sellingRate: it.sellingRate,
            totalCost: it.totalCost,
            totalAmount: it.totalAmount,
            profit: it.profit,
            isManualOverride: it.isManualOverride,
            overrideReason: it.overrideReason,
            customFormula: it.customFormula,
            remarks: it.remarks,
            sortOrder: it.sortOrder,
          })),
          session
        );
      }

      await BoqHeaderModel.updateOne(
        { _id: id },
        {
          $set: {
            activeVersionId: newVer.id,
            status: approveAsClientContract ? 'Client Approved' : header.status,
            updatedAt: new Date(),
          },
        },
        opt
      );

      if (approveAsClientContract && srcVersion) {
        await ProjectModel.updateOne(
          { _id: header.projectId },
          {
            $set: {
              estimatedBudget: srcVersion.totalEstimatedCost,
              approvedContractValue: srcVersion.totalSellingAmount,
              updatedAt: new Date(),
            },
          },
          opt
        );
      }

      await createDoc(
        AuditLogModel,
        {
          companyId: u.companyId,
          userId: u.userId,
          userEmail: u.email,
          action: approveAsClientContract ? 'BOQ_APPROVED' : 'BOQ_VERSION_CREATED',
          entityType: 'boq_version',
          entityId: newVer.id,
          newValueJson: { versionLabel, isLocked: newVer.isLocked },
        },
        session
      );

      return newVer;
    });

    res.status(201).json(created);
  } catch (error) {
    console.error('Create BOQ version error:', error);
    res.status(500).json({ error: 'Failed to create BOQ version' });
  }
});

// Compare two BOQ versions
boqRouter.get('/boq-versions/compare', requirePermission('boq.view'), async (req: AuthRequest, res) => {
  try {
    const u = req.authUser!;
    const v1 = String(req.query.v1 || '');
    const v2 = String(req.query.v2 || '');
    if (!v1 || !v2) return res.status(400).json({ error: 'Both v1 and v2 version IDs are required' });

    const [items1Raw, items2Raw] = await Promise.all([
      BoqItemModel.find({ boqVersionId: v1, companyId: u.companyId }).lean(),
      BoqItemModel.find({ boqVersionId: v2, companyId: u.companyId }).lean(),
    ]);

    const items1 = normalizeDocs<any>(items1Raw);
    const items2 = normalizeDocs<any>(items2Raw);
    const map1 = new Map(items1.map((i) => [i.itemCode, i]));
    const map2 = new Map(items2.map((i) => [i.itemCode, i]));
    const allCodes = Array.from(new Set([...map1.keys(), ...map2.keys()]));

    const diffs = allCodes.map((code) => {
      const a = map1.get(code);
      const b = map2.get(code);
      let changeType: 'Added' | 'Removed' | 'Modified' | 'Unchanged' = 'Unchanged';
      if (!a && b) changeType = 'Added';
      else if (a && !b) changeType = 'Removed';
      else if (
        a &&
        b &&
        (Number(a.netQty) !== Number(b.netQty) ||
          Number(a.sellingRate) !== Number(b.sellingRate) ||
          a.description !== b.description)
      ) {
        changeType = 'Modified';
      }
      return {
        itemCode: code,
        description: b?.description || a?.description || '',
        changeType,
        v1Qty: a ? Number(a.netQty) : 0,
        v2Qty: b ? Number(b.netQty) : 0,
        v1Rate: a ? Number(a.sellingRate) : 0,
        v2Rate: b ? Number(b.sellingRate) : 0,
        v1Amount: a ? Number(a.totalAmount) : 0,
        v2Amount: b ? Number(b.totalAmount) : 0,
        deltaAmount: (b ? Number(b.totalAmount) : 0) - (a ? Number(a.totalAmount) : 0),
      };
    });

    res.json({ diffs });
  } catch (error) {
    console.error('Compare BOQ versions error:', error);
    res.status(500).json({ error: 'Failed to compare BOQ versions' });
  }
});

// Server-side Measurement Calculation Verification
boqRouter.post('/measurements/calculate', requireAuth, async (req: AuthRequest, res) => {
  try {
    const calc = calculateBoqRow({
      calcMethod: (req.body.calcMethod || 'face_area') as CalcMethod,
      measurementMode: (req.body.measurementMode || 'shorthand') as MeasurementMode,
      lengthInput: String(req.body.lengthInput ?? '0'),
      widthHeightInput: String(req.body.widthHeightInput ?? '0'),
      depthInput: String(req.body.depthInput ?? '0'),
      quantity: req.body.quantity ?? 1,
      deductionQty: req.body.deductionQty ?? 0,
      deductionScope: req.body.deductionScope === 'per_item' ? 'per_item' : 'total_line',
      wastagePct: req.body.wastagePct ?? 0,
      costingMode: req.body.costingMode === 'all_inclusive' ? 'all_inclusive' : 'detailed',
      allInclusiveRate: req.body.allInclusiveRate ?? 0,
      materialRate: req.body.materialRate ?? 0,
      labourRate: req.body.labourRate ?? 0,
      sellingRate: req.body.sellingRate ?? 0,
      billingRoundingIncrement: req.body.billingRoundingIncrement ?? 0,
      customFormula: req.body.customFormula || '',
    });
    res.json(serializeMeasurementResult(calc));
  } catch (err: any) {
    res.status(400).json({ error: err?.message || 'Invalid measurement input' });
  }
});

// Site Measurements & Rooms Overview
boqRouter.get('/measurements', requirePermission('boq.view'), async (req: AuthRequest, res) => {
  try {
    const u = req.authUser!;
    const [projRows, roomRows] = await Promise.all([
      ProjectModel.find({ companyId: u.companyId }).sort({ createdAt: -1 }).lean(),
      ProjectRoomModel.find({ companyId: u.companyId }).sort({ sortOrder: 1 }).lean(),
    ]);
    res.json({ projects: normalizeDocs(projRows), rooms: normalizeDocs(roomRows) });
  } catch {
    res.status(500).json({ error: 'Failed to load site measurements' });
  }
});

// Project Documents Registry
boqRouter.get('/documents', requirePermission('projects.view'), async (req: AuthRequest, res) => {
  try {
    const u = req.authUser!;
    const [docRows, projRows] = await Promise.all([
      ProjectDocumentModel.find({ companyId: u.companyId }).sort({ createdAt: -1 }).lean(),
      ProjectModel.find({ companyId: u.companyId }).lean(),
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
  } catch {
    res.status(500).json({ error: 'Failed to load project documents' });
  }
});

boqRouter.post('/documents', requirePermission('projects.edit'), async (req: AuthRequest, res) => {
  try {
    const u = req.authUser!;
    const { projectId, docType = 'Floor Plan', title, fileName, fileUrl = '', notes = '' } = req.body;
    if (!projectId || !title) return res.status(400).json({ error: 'Project and document title are required' });
    const proj = await ProjectModel.findOne({ _id: projectId, companyId: u.companyId }).lean();
    if (!proj) return res.status(404).json({ error: 'Project not found' });

    const created = await createDoc(ProjectDocumentModel, {
      companyId: u.companyId,
      projectId,
      docType,
      title: String(title).trim(),
      fileName: String(fileName || 'drawing.pdf').trim(),
      fileUrl: String(fileUrl || ''),
      notes: String(notes || ''),
      uploadedBy: u.userId,
    });
    res.status(201).json(created);
  } catch {
    res.status(500).json({ error: 'Failed to save document record' });
  }
});

// Recent Items
boqRouter.get('/recents', requireAuth, async (req: AuthRequest, res) => {
  try {
    const u = req.authUser!;
    const rows = await RecentItemModel.find({ companyId: u.companyId, userId: u.userId })
      .sort({ accessedAt: -1 })
      .limit(20)
      .lean();
    res.json(normalizeDocs(rows));
  } catch {
    res.status(500).json({ error: 'Failed to load recent items' });
  }
});

boqRouter.post('/recents', requireAuth, async (req: AuthRequest, res) => {
  try {
    const u = req.authUser!;
    const { entityType, entityId, title, subtitle = '', route } = req.body;
    if (!entityType || !entityId || !title || !route) {
      return res.status(400).json({ error: 'entityType, entityId, title, and route are required' });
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
  } catch {
    res.status(500).json({ error: 'Failed to record recent item' });
  }
});

// BOQ Templates
boqRouter.get('/boq-templates', requirePermission('boq.view'), async (req: AuthRequest, res) => {
  try {
    const u = req.authUser!;
    const [tplDocs, itemDocs] = await Promise.all([
      BoqTemplateModel.find({ companyId: u.companyId }).sort({ code: 1 }).lean(),
      BoqTemplateItemModel.find({ companyId: u.companyId }).sort({ sortOrder: 1 }).lean(),
    ]);
    const tpls = normalizeDocs<any>(tplDocs);
    const items = normalizeDocs<any>(itemDocs);
    const enriched = tpls.map((t) => ({
      ...t,
      items: items.filter((it) => it.templateId === t.id),
    }));
    res.json(enriched);
  } catch {
    res.status(500).json({ error: 'Failed to load BOQ templates' });
  }
});

boqRouter.post('/boq-templates', requirePermission('boq.edit'), async (req: AuthRequest, res) => {
  try {
    const u = req.authUser!;
    const { name, projectType = 'Apartment', description = '', items = [] } = req.body;
    if (!name) return res.status(400).json({ error: 'Template name is required' });
    const count = await BoqTemplateModel.countDocuments({ companyId: u.companyId });
    const code = `TPL-${String(count + 1).padStart(3, '0')}`;

    const created = await runInTransaction(async (session) => {
      const tpl = await createDoc<any>(
        BoqTemplateModel,
        {
          companyId: u.companyId,
          code,
          name: String(name).trim(),
          projectType,
          description,
          createdBy: u.userId,
        },
        session
      );

      if (items.length > 0) {
        await insertManyDocs(
          BoqTemplateItemModel,
          items.map((it: any, idx: number) => ({
            companyId: u.companyId,
            templateId: tpl.id,
            slNumber: idx + 1,
            itemCode: String(it.itemCode || `ITM-${idx + 1}`),
            workCategory: String(it.workCategory || 'Interior Work'),
            location: String(it.location || 'General'),
            description: String(it.description || 'Template specification'),
            calcMethod: String(it.calcMethod || 'face_area'),
            unit: String(it.unit || 'SFT'),
            wastagePct: String(it.wastagePct ?? 5),
            costingMode: String(it.costingMode || 'detailed'),
            allInclusiveRate: String(it.allInclusiveRate ?? 0),
            materialRate: String(it.materialRate ?? 0),
            labourRate: String(it.labourRate ?? 0),
            sellingRate: String(it.sellingRate ?? 0),
            sortOrder: idx + 1,
          })),
          session
        );
      }
      return tpl;
    });
    res.status(201).json(created);
  } catch {
    res.status(500).json({ error: 'Failed to create BOQ template' });
  }
});

boqRouter.post('/boqs/:id/apply-template', requirePermission('boq.edit'), async (req: AuthRequest, res) => {
  try {
    const u = req.authUser!;
    const { templateId } = req.body;
    if (!templateId) return res.status(400).json({ error: 'templateId is required' });

    const header = normalizeDoc<any>(
      await BoqHeaderModel.findOne({ _id: req.params.id, companyId: u.companyId }).lean()
    );
    if (!header || !header.activeVersionId) return res.status(404).json({ error: 'BOQ not found' });

    const activeVer = normalizeDoc<any>(
      await BoqVersionModel.findOne({ _id: header.activeVersionId, companyId: u.companyId }).lean()
    );
    if (!activeVer || activeVer.isLocked) {
      return res.status(409).json({ error: 'Active BOQ version is locked. Clone a revision before applying a template.' });
    }

    const tplItems = normalizeDocs<any>(
      await BoqTemplateItemModel.find({ templateId, companyId: u.companyId }).sort({ sortOrder: 1 }).lean()
    );
    if (tplItems.length === 0) return res.status(404).json({ error: 'Template has no items' });

    const startSl = await BoqItemModel.countDocuments({ boqVersionId: activeVer.id, companyId: u.companyId });
    const toInsert: Array<Record<string, any>> = [];
    let addCost = 0;
    let addSell = 0;

    tplItems.forEach((ti, idx) => {
      const calc = calculateBoqRow({
        calcMethod: ti.calcMethod as CalcMethod,
        measurementMode: 'shorthand',
        lengthInput: '10.0',
        widthHeightInput: '4.0',
        depthInput: '0',
        quantity: 1,
        deductionQty: 0,
        wastagePct: Number(ti.wastagePct || 5),
        costingMode: ti.costingMode === 'all_inclusive' ? 'all_inclusive' : 'detailed',
        allInclusiveRate: Number(ti.allInclusiveRate || 0),
        materialRate: Number(ti.materialRate || 0),
        labourRate: Number(ti.labourRate || 0),
        sellingRate: Number(ti.sellingRate || 0),
      });
      addCost += calc.totalCost.toNumber();
      addSell += calc.totalAmount.toNumber();
      toInsert.push({
        companyId: u.companyId,
        boqVersionId: activeVer.id,
        slNumber: startSl + idx + 1,
        itemCode: ti.itemCode,
        workCategory: ti.workCategory,
        location: ti.location,
        description: ti.description,
        calcMethod: ti.calcMethod,
        lengthInput: '10.0',
        widthHeightInput: '4.0',
        depthInput: '0',
        quantity: '1',
        unit: ti.unit,
        calculatedQty: calc.calculatedQty.toFixed(6),
        deductionQty: '0',
        deductionScope: 'total_line',
        netQty: calc.netQty.toFixed(6),
        wastagePct: ti.wastagePct,
        costingMode: ti.costingMode,
        allInclusiveRate: ti.allInclusiveRate,
        materialRate: ti.materialRate,
        labourRate: ti.labourRate,
        costRate: calc.costRate.toFixed(4),
        sellingRate: ti.sellingRate,
        totalCost: calc.totalCost.toFixed(4),
        totalAmount: calc.totalAmount.toFixed(4),
        profit: calc.profit.toFixed(4),
        remarks: 'Added from BOQ Template',
        sortOrder: startSl + idx + 1,
      });
    });

    await runInTransaction(async (session) => {
      const opt = sessionOpt(session);
      await insertManyDocs(BoqItemModel, toInsert, session);
      const nextCost = Number(activeVer.totalEstimatedCost) + addCost;
      const nextSell = Number(activeVer.totalSellingAmount) + addSell;
      await BoqVersionModel.updateOne(
        { _id: activeVer.id },
        {
          $set: {
            totalEstimatedCost: nextCost.toFixed(4),
            totalSellingAmount: nextSell.toFixed(4),
            totalProfit: (nextSell - nextCost).toFixed(4),
            version: activeVer.version + 1,
          },
        },
        opt
      );
    });

    res.json({ added: toInsert.length });
  } catch (error) {
    console.error('Apply template error:', error);
    res.status(500).json({ error: 'Failed to apply BOQ template' });
  }
});

// Material Recipes (BOM)
boqRouter.get('/material-recipes', requirePermission('materials.view'), async (req: AuthRequest, res) => {
  try {
    const u = req.authUser!;
    const [recipeDocs, itemDocs] = await Promise.all([
      MaterialRecipeModel.find({ companyId: u.companyId }).sort({ code: 1 }).lean(),
      MaterialRecipeItemModel.find({ companyId: u.companyId }).lean(),
    ]);
    const recipes = normalizeDocs<any>(recipeDocs);
    const items = normalizeDocs<any>(itemDocs);
    res.json(
      recipes.map((r) => ({
        ...r,
        items: items.filter((it) => it.recipeId === r.id),
      }))
    );
  } catch {
    res.status(500).json({ error: 'Failed to load material recipes' });
  }
});

boqRouter.post('/material-recipes', requirePermission('materials.edit'), async (req: AuthRequest, res) => {
  try {
    const u = req.authUser!;
    const { workCategory, name, outputUnit = 'SFT', description = '', items = [] } = req.body;
    if (!workCategory || !name) return res.status(400).json({ error: 'Work category and recipe name are required' });
    const count = await MaterialRecipeModel.countDocuments({ companyId: u.companyId });
    const code = `RCP-${String(count + 1).padStart(3, '0')}`;

    const created = await runInTransaction(async (session) => {
      const recipe = await createDoc<any>(
        MaterialRecipeModel,
        { companyId: u.companyId, code, workCategory, name, outputUnit, description },
        session
      );
      if (items.length > 0) {
        await insertManyDocs(
          MaterialRecipeItemModel,
          items.map((it: any) => ({
            companyId: u.companyId,
            recipeId: recipe.id,
            materialId: it.materialId || null,
            materialName: String(it.materialName),
            unit: String(it.unit || 'Pcs'),
            qtyPerOutputUnit: String(it.qtyPerOutputUnit || 1),
            wastagePct: String(it.wastagePct ?? 5),
          })),
          session
        );
      }
      return recipe;
    });
    res.status(201).json(created);
  } catch {
    res.status(500).json({ error: 'Failed to save material recipe' });
  }
});

boqRouter.get('/boqs/:id/material-requirements', requirePermission('boq.view'), async (req: AuthRequest, res) => {
  try {
    const u = req.authUser!;
    const header = normalizeDoc<any>(
      await BoqHeaderModel.findOne({ _id: req.params.id, companyId: u.companyId }).lean()
    );
    if (!header || !header.activeVersionId) return res.status(404).json({ error: 'BOQ not found' });

    const [itemDocs, recipeDocs, recipeItemDocs] = await Promise.all([
      BoqItemModel.find({ boqVersionId: header.activeVersionId, companyId: u.companyId }).lean(),
      MaterialRecipeModel.find({ companyId: u.companyId }).lean(),
      MaterialRecipeItemModel.find({ companyId: u.companyId }).lean(),
    ]);

    const items = normalizeDocs<any>(itemDocs);
    const recipes = normalizeDocs<any>(recipeDocs);
    const recipeItems = normalizeDocs<any>(recipeItemDocs);

    const agg = new Map<string, { materialName: string; unit: string; netRequired: number; grossWithWastage: number }>();
    for (const bi of items) {
      const catLower = bi.workCategory.toLowerCase();
      const matchedRecipe = recipes.find(
        (r) => catLower.includes(r.workCategory.toLowerCase()) || r.workCategory.toLowerCase().includes(catLower)
      );
      if (!matchedRecipe) continue;
      const comps = recipeItems.filter((ri) => ri.recipeId === matchedRecipe.id);
      const boqQty = Number(bi.netQty || 0);
      for (const c of comps) {
        const netReq = boqQty * Number(c.qtyPerOutputUnit || 0);
        const grossReq = netReq * (1 + Number(c.wastagePct || 0) / 100);
        const key = `${c.materialName}__${c.unit}`;
        const prev = agg.get(key) || { materialName: c.materialName, unit: c.unit, netRequired: 0, grossWithWastage: 0 };
        prev.netRequired += netReq;
        prev.grossWithWastage += grossReq;
        agg.set(key, prev);
      }
    }

    res.json({
      boqCode: header.boqCode,
      requirements: Array.from(agg.values()).map((r) => ({
        ...r,
        netRequired: Number(r.netRequired.toFixed(2)),
        grossWithWastage: Number(r.grossWithWastage.toFixed(2)),
      })),
    });
  } catch {
    res.status(500).json({ error: 'Failed to compute material requirements' });
  }
});

import { Router } from 'express';
import mongoose from 'mongoose';
import {
  ProjectModel,
  ClientModel,
  ProjectRoomModel,
  BoqHeaderModel,
  BoqVersionModel,
  BoqSectionModel,
  BoqItemModel,
  BoqTemplateModel,
  BoqTemplateItemModel,
  MaterialRecipeModel,
  MaterialRecipeItemModel,
  CompanyModel,
  CompanySettingsModel,
  ActivityHistoryModel,
  AuditLogModel,
  createDoc,
  insertManyDocs,
  nextSequenceNumber,
  normalizeDoc,
  normalizeDocs,
} from '../../db/models.ts';
import { runInTransaction, sessionOpt } from '../../db/connection.ts';
import { AuthRequest, requireAuth, requirePermission } from '../../middleware/auth.ts';
import { asyncHandler, HttpError } from '../../middleware/errorHandler.ts';
import { hasPermission } from '../../utils/rbac.ts';
import {
  optionalStringId,
  parseBoundedNumber,
  parsePagination,
  requireStringId,
} from '../../utils/validation.ts';
import {
  calculateBoqRow,
  CalcMethod,
  MeasurementMode,
  serializeMeasurementResult,
} from '../../utils/measurement.ts';
import {
  buildComputedBoqItems,
  computeDiscountAndGrandTotal,
} from './boq.helpers.ts';

export const boqRouter = Router();
boqRouter.use(requireAuth);

async function verifyTenantProjectAndClient(
  companyId: string,
  projectId: string | null,
  clientId: string | null
) {
  const checks: Array<Promise<unknown>> = [];
  if (projectId) {
    checks.push(
      ProjectModel.findOne({ _id: projectId, companyId })
        .select('_id')
        .lean()
        .then((p) => {
          if (!p) throw new HttpError(404, 'Referenced project not found in this workspace');
        })
    );
  }
  if (clientId) {
    checks.push(
      ClientModel.findOne({ _id: clientId, companyId })
        .select('_id')
        .lean()
        .then((c) => {
          if (!c) throw new HttpError(404, 'Referenced client not found in this workspace');
        })
    );
  }
  if (checks.length > 0) await Promise.all(checks);
}

async function generateUniqueBoqCode(companyId: string, preferred?: unknown): Promise<string> {
  const year = new Date().getUTCFullYear();
  if (typeof preferred === 'string' && preferred.trim()) {
    const clean = preferred.trim().slice(0, 64);
    const exists = await BoqHeaderModel.exists({ companyId, boqCode: clean });
    if (!exists) return clean;
  }
  const count = await BoqHeaderModel.countDocuments({ companyId });
  for (let attempt = 0; attempt < 50; attempt++) {
    const seq = await nextSequenceNumber(companyId, 'BOQ', year, count);
    const candidate = `BOQ-${year}-${String(seq).padStart(4, '0')}`;
    const exists = await BoqHeaderModel.exists({ companyId, boqCode: candidate });
    if (!exists) return candidate;
  }
  return `BOQ-${year}-${Date.now().toString().slice(-5)}`;
}

// List all BOQs (with optional status & search query filters)
boqRouter.get(
  '/boqs',
  requirePermission('boq.view'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const statusFilter = String(req.query.status || '').trim().toLowerCase();
    const searchQuery = String(req.query.q || '').trim().toLowerCase();
    const { limit, skip } = parsePagination(req.query as Record<string, unknown>, {
      defaultLimit: 200,
      maxLimit: 500,
    });

    const headerDocs = await BoqHeaderModel.find({ companyId: u.companyId })
      .sort({ createdAt: -1, updatedAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean();
    const headerIds = headerDocs.map((h: any) => String(h._id));
    const [projDocs, clientDocs, verDocs] = await Promise.all([
      ProjectModel.find({ companyId: u.companyId }).select('name projectCode clientId address').lean(),
      ClientModel.find({ companyId: u.companyId }).select('name phone email address').lean(),
      headerIds.length > 0
        ? BoqVersionModel.find({ companyId: u.companyId, boqHeaderId: mongoose.trusted({ $in: headerIds }) }).lean()
        : Promise.resolve([]),
    ]);

    const projMap = new Map(normalizeDocs<any>(projDocs).map((p) => [p.id, p]));
    const clientMap = new Map(normalizeDocs<any>(clientDocs).map((c) => [c.id, c]));
    const versions = normalizeDocs<any>(verDocs);

    const enriched = normalizeDocs<any>(headerDocs)
      .map((h) => {
        const proj = h.projectId ? projMap.get(h.projectId) : null;
        const resolvedClientId = h.clientId || proj?.clientId || null;
        const cli = resolvedClientId ? clientMap.get(resolvedClientId) : null;
        const myVersions = versions
          .filter((v) => v.boqHeaderId === h.id)
          .sort((a, b) => b.versionNumber - a.versionNumber);
        const activeVer = myVersions.find((v) => v.id === h.activeVersionId) || myVersions[0];

        const verCost = activeVer ? Number(activeVer.totalEstimatedCost) : 0;
        const verAmount = activeVer ? Number(activeVer.totalSellingAmount) : 0;
        const subtotal = h.subtotal && Number(h.subtotal) > 0 ? Number(h.subtotal) : verAmount;
        const discountAmount = Number(h.discountAmount || 0);
        const grandTotal =
          h.grandTotal !== undefined && h.grandTotal !== null && (Number(h.grandTotal) > 0 || discountAmount > 0)
            ? Number(h.grandTotal)
            : verAmount;

        return {
          id: h.id,
          projectId: h.projectId || null,
          projectName: proj?.name || h.projectLocation || 'Independent Client BOQ',
          projectCode: proj?.projectCode || '',
          clientId: resolvedClientId,
          clientName: h.clientName || cli?.name || '',
          clientPhone: h.clientPhone || cli?.phone || '',
          clientEmail: h.clientEmail || cli?.email || '',
          clientAddress: h.clientAddress || cli?.address || '',
          projectLocation: h.projectLocation || proj?.address || '',
          boqCode: h.boqCode,
          boqDate: h.boqDate || new Date(h.createdAt).toLocaleDateString('en-GB', { day: '2-digit', month: 'long', year: 'numeric' }),
          title: h.title,
          subject: h.subject || '',
          currency: h.currency || 'BDT',
          subtotal,
          discountType: h.discountType || 'fixed',
          discountValue: Number(h.discountValue || 0),
          discountAmount,
          grandTotal,
          activeVersionId: h.activeVersionId,
          status: h.status || 'Draft',
          measurementMode: h.measurementMode,
          createdAt: h.createdAt,
          updatedAt: h.updatedAt,
          versions: myVersions,
          totalCost: verCost,
          totalAmount: grandTotal,
          totalProfit: activeVer ? Number(activeVer.totalProfit) : 0,
          activeVersionLabel: activeVer?.versionLabel || 'Draft V1',
        };
      })
      .filter((row) => {
        if (statusFilter && statusFilter !== 'all') {
          const st = String(row.status || '').toLowerCase();
          if (statusFilter === 'approved') {
            if (!st.includes('approved')) return false;
          } else if (statusFilter === 'sent') {
            if (!st.includes('sent')) return false;
          } else if (st !== statusFilter) {
            return false;
          }
        }
        if (searchQuery) {
          const hay = [
            row.boqCode,
            row.title,
            row.clientName,
            row.clientPhone,
            row.projectLocation,
            row.projectName,
          ]
            .join(' ')
            .toLowerCase();
          if (!hay.includes(searchQuery)) return false;
        }
        return true;
      });

    res.json(enriched);
  })
);

// Create BOQ Header + Initial Draft V1 + Optional Inline Items (Architectural & Engineering formats)
boqRouter.post(
  '/boqs',
  requirePermission('boq.edit'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const {
      boqCode: rawBoqCode,
      boqDate = '',
      title,
      subject = 'Financial proposal of interior decoration works',
      introText = '',
      clientName = '',
      clientPhone = '',
      clientEmail = '',
      clientAddress = '',
      projectLocation = '',
      currency = 'BDT',
      status = 'Draft',
      discountType = 'fixed',
      discountValue = 0,
      paymentTerms = '',
      termsNotes = '',
      measurementMode = 'shorthand',
      notes = '',
      items = [],
    } = req.body;

    const projectId = optionalStringId(req.body.projectId, 'projectId');
    const clientId = optionalStringId(req.body.clientId, 'clientId');
    const safeDiscountValue = parseBoundedNumber(discountValue, 'discountValue', {
      min: 0,
      max: 1e12,
      defaultValue: 0,
    });
    const requestedStatus = String(status || 'Draft').trim();
    if (
      requestedStatus.toLowerCase().includes('approved') &&
      !hasPermission(u.permissions, 'boq.approve', u.roleCode)
    ) {
      throw new HttpError(403, 'Insufficient permission to create an approved BOQ');
    }

    const cleanTitle = String(title || '').trim() || (clientName ? 'Interior Decoration Works' : '');
    if (!cleanTitle) {
      throw new HttpError(400, 'BOQ title or client name is required');
    }

    await verifyTenantProjectAndClient(u.companyId, projectId, clientId);

    const [boqCode, settingsRaw] = await Promise.all([
      generateUniqueBoqCode(u.companyId, rawBoqCode),
      CompanySettingsModel.findOne({ companyId: u.companyId }).select('billingRoundingIncrement').lean(),
    ]);
    const roundingInc = normalizeDoc<any>(settingsRaw)?.billingRoundingIncrement || '0';

    const created = await runInTransaction(async (session) => {
      const opt = sessionOpt(session);
      const header = await createDoc<any>(
        BoqHeaderModel,
        {
          companyId: u.companyId,
          projectId,
          clientId,
          boqCode,
          boqDate: String(boqDate || ''),
          title: cleanTitle,
          subject: String(subject || ''),
          introText: String(introText || ''),
          clientName: String(clientName || ''),
          clientPhone: String(clientPhone || ''),
          clientEmail: String(clientEmail || ''),
          clientAddress: String(clientAddress || ''),
          projectLocation: String(projectLocation || ''),
          currency: String(currency || 'BDT'),
          status: requestedStatus,
          measurementMode,
          notes: String(notes || ''),
          paymentTerms: String(paymentTerms || ''),
          termsNotes: String(termsNotes || ''),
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

      let savedItems: any[] = [];
      let sumCost = 0;
      let sumAmount = 0;

      if (Array.isArray(items) && items.length > 0) {
        const calcRes = buildComputedBoqItems({
          items,
          companyId: u.companyId,
          boqVersionId: v1.id,
          measurementMode,
          roundingInc,
        });
        sumCost = calcRes.sumCost;
        sumAmount = calcRes.sumAmount;
        if (calcRes.computedRows.length > 0) {
          savedItems = await insertManyDocs(BoqItemModel, calcRes.computedRows, session);
        }
      }

      const totals = computeDiscountAndGrandTotal(sumAmount, discountType, safeDiscountValue);
      const totalProfit = Number((sumAmount - sumCost).toFixed(2));

      await BoqVersionModel.updateOne(
        { _id: v1.id },
        {
          $set: {
            totalEstimatedCost: sumCost.toFixed(4),
            totalSellingAmount: sumAmount.toFixed(4),
            totalProfit: totalProfit.toFixed(4),
          },
        },
        opt
      );

      const updatedHeader = normalizeDoc<any>(
        await BoqHeaderModel.findOneAndUpdate(
          { _id: header.id },
          {
            $set: {
              activeVersionId: v1.id,
              subtotal: totals.subtotal,
              discountType: totals.discountType,
              discountValue: totals.discountValue,
              discountAmount: totals.discountAmount,
              grandTotal: totals.grandTotal,
            },
          },
          { new: true, ...opt }
        ).lean()
      );

      await createDoc(
        ActivityHistoryModel,
        {
          companyId: u.companyId,
          projectId: projectId || null,
          userId: u.userId,
          userName: u.fullName,
          actionType: 'BOQ_CREATED',
          title: `Created ${boqCode} (${cleanTitle})`,
          details: clientName
            ? `Client: ${clientName} · Net Total ${currency} ${totals.grandTotal.toFixed(2)}`
            : 'Initialized Draft V1 in architectural feet-inch mode.',
        },
        session
      );

      return { header: updatedHeader, version: v1, items: savedItems };
    });

    res.status(201).json(created);
  })
);

// Update full BOQ proposal details + active unlocked version items
boqRouter.put(
  '/boqs/:id',
  requirePermission('boq.edit'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const { id } = req.params;
    const header = normalizeDoc<any>(
      await BoqHeaderModel.findOne({ _id: id, companyId: u.companyId }).lean()
    );
    if (!header) throw new HttpError(404, 'BOQ not found');

    const {
      projectId,
      clientId,
      boqCode,
      boqDate,
      title,
      subject,
      introText,
      clientName,
      clientPhone,
      clientEmail,
      clientAddress,
      projectLocation,
      currency,
      status,
      discountType,
      discountValue,
      paymentTerms,
      termsNotes,
      measurementMode,
      notes,
      items,
      versionId: bodyVersionId,
    } = req.body;

    const cleanProjectId =
      projectId !== undefined ? optionalStringId(projectId, 'projectId') : undefined;
    const cleanClientId =
      clientId !== undefined ? optionalStringId(clientId, 'clientId') : undefined;
    await verifyTenantProjectAndClient(
      u.companyId,
      cleanProjectId ?? null,
      cleanClientId ?? null
    );

    if (
      status !== undefined &&
      String(status).toLowerCase().includes('approved') &&
      !String(header.status || '').toLowerCase().includes('approved') &&
      !hasPermission(u.permissions, 'boq.approve', u.roleCode)
    ) {
      throw new HttpError(403, 'Insufficient permission to set BOQ status to Approved');
    }

    const explicitVersionId = optionalStringId(bodyVersionId, 'versionId');
    const targetVersionId = explicitVersionId || header.activeVersionId;
    const version = targetVersionId
      ? normalizeDoc<any>(
          await BoqVersionModel.findOne({
            _id: targetVersionId,
            boqHeaderId: header.id,
            companyId: u.companyId,
          }).lean()
        )
      : null;
    if (explicitVersionId && !version) {
      throw new HttpError(404, 'Target BOQ version not found for this BOQ');
    }

    if (Array.isArray(items) && version?.isLocked) {
      throw new HttpError(
        409,
        `Version "${version.versionLabel}" is locked/approved. Clone a new revision before modifying items.`
      );
    }

    const settingsRaw = await CompanySettingsModel.findOne({ companyId: u.companyId })
      .select('billingRoundingIncrement')
      .lean();
    const roundingInc = normalizeDoc<any>(settingsRaw)?.billingRoundingIncrement || '0';

    const txResult = await runInTransaction(async (session) => {
      const opt = sessionOpt(session);
      let savedItems: any[] = [];
      let sumCost = version ? Number(version.totalEstimatedCost || 0) : 0;
      let sumAmount = version ? Number(version.totalSellingAmount || 0) : Number(header.subtotal || 0);

      if (Array.isArray(items) && version) {
        let calcRes;
        try {
          calcRes = buildComputedBoqItems({
            items,
            companyId: u.companyId,
            boqVersionId: version.id,
            measurementMode: measurementMode || header.measurementMode || 'shorthand',
            roundingInc,
          });
        } catch (err: any) {
          throw new HttpError(400, err?.message || 'Failed to compute BOQ items');
        }
        sumCost = calcRes.sumCost;
        sumAmount = calcRes.sumAmount;

        await BoqItemModel.deleteMany({ boqVersionId: version.id, companyId: u.companyId }, opt);
        if (calcRes.computedRows.length > 0) {
          savedItems = await insertManyDocs(BoqItemModel, calcRes.computedRows, session);
        }

        await BoqVersionModel.updateOne(
          { _id: version.id, companyId: u.companyId },
          {
            $set: {
              totalEstimatedCost: sumCost.toFixed(4),
              totalSellingAmount: sumAmount.toFixed(4),
              totalProfit: (sumAmount - sumCost).toFixed(4),
              version: (version.version || 1) + 1,
            },
          },
          opt
        );
      }

      const totals = computeDiscountAndGrandTotal(
        sumAmount,
        discountType !== undefined ? discountType : header.discountType,
        discountValue !== undefined ? discountValue : header.discountValue
      );

      const cleanBoqCode = boqCode !== undefined ? String(boqCode).trim() || header.boqCode : header.boqCode;
      if (cleanBoqCode !== header.boqCode) {
        const dup = await BoqHeaderModel.findOne({
          companyId: u.companyId,
          boqCode: cleanBoqCode,
          _id: mongoose.trusted({ $ne: header.id }),
        }).lean();
        if (dup) {
          throw new HttpError(409, `BOQ Reference # "${cleanBoqCode}" already exists.`);
        }
      }

      const updatedHeader = normalizeDoc<any>(
        await BoqHeaderModel.findOneAndUpdate(
          { _id: header.id, companyId: u.companyId },
          {
            $set: {
              ...(cleanProjectId !== undefined ? { projectId: cleanProjectId } : {}),
              ...(cleanClientId !== undefined ? { clientId: cleanClientId } : {}),
              boqCode: cleanBoqCode,
              ...(boqDate !== undefined ? { boqDate: String(boqDate) } : {}),
              ...(title !== undefined ? { title: String(title).trim() || header.title } : {}),
              ...(subject !== undefined ? { subject: String(subject) } : {}),
              ...(introText !== undefined ? { introText: String(introText) } : {}),
              ...(clientName !== undefined ? { clientName: String(clientName) } : {}),
              ...(clientPhone !== undefined ? { clientPhone: String(clientPhone) } : {}),
              ...(clientEmail !== undefined ? { clientEmail: String(clientEmail) } : {}),
              ...(clientAddress !== undefined ? { clientAddress: String(clientAddress) } : {}),
              ...(projectLocation !== undefined ? { projectLocation: String(projectLocation) } : {}),
              ...(currency !== undefined ? { currency: String(currency || 'BDT') } : {}),
              ...(status !== undefined ? { status: String(status) } : {}),
              ...(paymentTerms !== undefined ? { paymentTerms: String(paymentTerms) } : {}),
              ...(termsNotes !== undefined ? { termsNotes: String(termsNotes) } : {}),
              ...(measurementMode !== undefined ? { measurementMode: String(measurementMode) } : {}),
              ...(notes !== undefined ? { notes: String(notes) } : {}),
              subtotal: totals.subtotal,
              discountType: totals.discountType,
              discountValue: totals.discountValue,
              discountAmount: totals.discountAmount,
              grandTotal: totals.grandTotal,
              updatedAt: new Date(),
            },
          },
          { new: true, ...opt }
        ).lean()
      );

      await createDoc(
        ActivityHistoryModel,
        {
          companyId: u.companyId,
          projectId: updatedHeader.projectId || null,
          userId: u.userId,
          userName: u.fullName,
          actionType: 'BOQ_SAVED',
          title: `Updated ${updatedHeader.boqCode} (${updatedHeader.title})`,
          details: `${savedItems.length} items · Grand Total ${updatedHeader.currency || 'BDT'} ${totals.grandTotal.toFixed(2)}`,
        },
        session
      );

      return { header: updatedHeader, items: savedItems, totals };
    });

    res.json(txResult);
  })
);

// Duplicate existing BOQ into a fresh Draft BOQ
boqRouter.post(
  '/boqs/:id/duplicate',
  requirePermission('boq.edit'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const header = normalizeDoc<any>(
      await BoqHeaderModel.findOne({ _id: req.params.id, companyId: u.companyId }).lean()
    );
    if (!header) throw new HttpError(404, 'BOQ not found');

    const newBoqCode = await generateUniqueBoqCode(u.companyId);
    const srcVersion = header.activeVersionId
      ? normalizeDoc<any>(await BoqVersionModel.findOne({ _id: header.activeVersionId, companyId: u.companyId }).lean())
      : null;
    const srcItems = srcVersion
      ? normalizeDocs<any>(
          await BoqItemModel.find({ boqVersionId: srcVersion.id, companyId: u.companyId })
            .sort({ sortOrder: 1, slNumber: 1 })
            .lean()
        )
      : [];

    const duplicated = await runInTransaction(async (session) => {
      const opt = sessionOpt(session);
      const newHeader = await createDoc<any>(
        BoqHeaderModel,
        {
          companyId: u.companyId,
          projectId: header.projectId || null,
          clientId: header.clientId || null,
          boqCode: newBoqCode,
          boqDate: header.boqDate || '',
          title: `${header.title} (Copy)`,
          subject: header.subject || '',
          introText: header.introText || '',
          clientName: header.clientName || '',
          clientPhone: header.clientPhone || '',
          clientEmail: header.clientEmail || '',
          clientAddress: header.clientAddress || '',
          projectLocation: header.projectLocation || '',
          currency: header.currency || 'BDT',
          subtotal: Number(header.subtotal || 0),
          discountType: header.discountType || 'fixed',
          discountValue: Number(header.discountValue || 0),
          discountAmount: Number(header.discountAmount || 0),
          grandTotal: Number(header.grandTotal || 0),
          paymentTerms: header.paymentTerms || '',
          termsNotes: header.termsNotes || '',
          status: 'Draft',
          measurementMode: header.measurementMode || 'shorthand',
          notes: header.notes || '',
          createdBy: u.userId,
        },
        session
      );

      const v1 = await createDoc<any>(
        BoqVersionModel,
        {
          companyId: u.companyId,
          boqHeaderId: newHeader.id,
          versionLabel: 'Draft V1',
          versionNumber: 1,
          status: 'Draft',
          isLocked: false,
          totalEstimatedCost: srcVersion?.totalEstimatedCost || '0',
          totalSellingAmount: srcVersion?.totalSellingAmount || '0',
          totalProfit: srcVersion?.totalProfit || '0',
          createdBy: u.userId,
        },
        session
      );

      if (srcItems.length > 0) {
        await insertManyDocs(
          BoqItemModel,
          srcItems.map((it) => ({
            companyId: u.companyId,
            boqVersionId: v1.id,
            isSection: Boolean(it.isSection),
            slNumber: it.slNumber,
            itemCode: it.itemCode,
            workCategory: it.workCategory,
            location: it.location,
            description: it.description,
            itemDescription: it.itemDescription || '',
            materialSpec: it.materialSpec || '',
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

      const finalHeader = normalizeDoc<any>(
        await BoqHeaderModel.findOneAndUpdate(
          { _id: newHeader.id },
          { $set: { activeVersionId: v1.id } },
          { new: true, ...opt }
        ).lean()
      );

      return { header: finalHeader, version: v1 };
    });

    res.status(201).json(duplicated);
  })
);

// Delete a BOQ and its versions/items
boqRouter.delete(
  '/boqs/:id',
  requirePermission('boq.edit'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const header = normalizeDoc<any>(
      await BoqHeaderModel.findOne({ _id: req.params.id, companyId: u.companyId }).lean()
    );
    if (!header) throw new HttpError(404, 'BOQ not found');

    const verDocs = normalizeDocs<any>(
      await BoqVersionModel.find({ boqHeaderId: header.id, companyId: u.companyId }).select('_id isLocked status').lean()
    );
    const hasLockedOrApproved =
      String(header.status || '').toLowerCase().includes('approved') ||
      verDocs.some((v) => Boolean(v.isLocked) || String(v.status || '').toLowerCase().includes('approved'));
    if (hasLockedOrApproved && !hasPermission(u.permissions, 'boq.approve', u.roleCode)) {
      throw new HttpError(403, 'Deleting a locked or client-approved BOQ requires BOQ approval permission.');
    }
    const verIds = verDocs.map((v) => v.id);

    await runInTransaction(async (session) => {
      const opt = sessionOpt(session);
      if (verIds.length > 0) {
        await BoqItemModel.deleteMany({ boqVersionId: mongoose.trusted({ $in: verIds }), companyId: u.companyId }, opt);
        await BoqSectionModel.deleteMany({ boqVersionId: mongoose.trusted({ $in: verIds }), companyId: u.companyId }, opt);
      }
      await BoqVersionModel.deleteMany({ boqHeaderId: header.id, companyId: u.companyId }, opt);
      await BoqHeaderModel.deleteOne({ _id: header.id, companyId: u.companyId }, opt);
      await createDoc(
        AuditLogModel,
        {
          companyId: u.companyId,
          userId: u.userId,
          userEmail: u.email,
          action: 'BOQ_DELETED',
          entityType: 'boq_header',
          entityId: header.id,
          newValueJson: { boqCode: header.boqCode, title: header.title },
        },
        session
      );
    });

    res.json({ ok: true, id: header.id });
  })
);

// Get single BOQ with versions, items & company branding/defaults
boqRouter.get(
  '/boqs/:id',
  requirePermission('boq.view'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const header = normalizeDoc<any>(
      await BoqHeaderModel.findOne({ _id: req.params.id, companyId: u.companyId }).lean()
    );
    if (!header) throw new HttpError(404, 'BOQ not found');

    const [projectDoc, verDocs, companyDoc, settingsDoc] = await Promise.all([
      header.projectId
        ? ProjectModel.findOne({ _id: header.projectId, companyId: u.companyId }).lean()
        : Promise.resolve(null),
      BoqVersionModel.find({ boqHeaderId: header.id, companyId: u.companyId })
        .sort({ versionNumber: -1 })
        .lean(),
      CompanyModel.findById(u.companyId).lean(),
      CompanySettingsModel.findOne({ companyId: u.companyId }).lean(),
    ]);

    const project = normalizeDoc<any>(projectDoc);
    const clientId = header.clientId || project?.clientId || null;
    const client = clientId
      ? normalizeDoc<any>(await ClientModel.findOne({ _id: clientId, companyId: u.companyId }).lean())
      : null;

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
      client,
      company: normalizeDoc<any>(companyDoc),
      settings: normalizeDoc<any>(settingsDoc),
      versions,
      activeVersion,
      sections: normalizeDocs<any>(sectionDocs),
      items: normalizeDocs<any>(itemDocs),
    });
  })
);

// Save items for an unlocked BOQ version (server-authoritative Feet-Inch recalculation + optimistic concurrency)
boqRouter.put(
  '/boq-versions/:versionId/items',
  requirePermission('boq.edit'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const { versionId } = req.params;
    const { items = [], measurementMode = 'shorthand', expectedVersion } = req.body;

    const version = normalizeDoc<any>(
      await BoqVersionModel.findOne({ _id: versionId, companyId: u.companyId }).lean()
    );
    if (!version) throw new HttpError(404, 'BOQ version not found');
    if (version.isLocked) {
      throw new HttpError(
        409,
        `Version "${version.versionLabel}" is locked/approved. Create a new revision to make changes.`
      );
    }
    if (expectedVersion !== undefined && Number(expectedVersion) !== version.version) {
      throw new HttpError(
        409,
        'BOQ version was modified by another session. Reload the sheet to inspect the latest changes before saving.'
      );
    }

    const [settingsRaw, headerRaw] = await Promise.all([
      CompanySettingsModel.findOne({ companyId: u.companyId }).select('billingRoundingIncrement').lean(),
      BoqHeaderModel.findOne({ _id: version.boqHeaderId, companyId: u.companyId }).lean(),
    ]);
    const settings = normalizeDoc<any>(settingsRaw);
    const roundingInc = settings?.billingRoundingIncrement || '0';
    const header = normalizeDoc<any>(headerRaw);

    let calcRes;
    try {
      calcRes = buildComputedBoqItems({
        items,
        companyId: u.companyId,
        boqVersionId: versionId,
        measurementMode,
        roundingInc,
      });
    } catch (calcErr: any) {
      throw new HttpError(400, calcErr?.message || 'Failed to recalculate BOQ items');
    }

    const { computedRows, sumCost, sumAmount } = calcRes;
    const totalProfit = sumAmount - sumCost;

    const txResult = await runInTransaction(async (session) => {
      const opt = sessionOpt(session);
      await BoqItemModel.deleteMany({ boqVersionId: versionId, companyId: u.companyId }, opt);
      const inserted = computedRows.length > 0 ? await insertManyDocs(BoqItemModel, computedRows, session) : [];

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
        const totals = computeDiscountAndGrandTotal(sumAmount, header.discountType, header.discountValue);
        await BoqHeaderModel.updateOne(
          { _id: header.id, companyId: u.companyId },
          {
            $set: {
              activeVersionId: versionId,
              measurementMode,
              subtotal: totals.subtotal,
              discountAmount: totals.discountAmount,
              grandTotal: totals.grandTotal,
              updatedAt: new Date(),
            },
          },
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
  })
);

// Create new BOQ Version (Clone or Approve/Lock)
boqRouter.post(
  '/boqs/:id/versions',
  requirePermission('boq.edit'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const { id } = req.params;
    const {
      sourceVersionId,
      versionLabel = 'Revised V2',
      lockVersion = false,
      approveAsClientContract = false,
      notes = '',
    } = req.body;

    if (approveAsClientContract && !hasPermission(u.permissions, 'boq.approve', u.roleCode)) {
      throw new HttpError(403, 'Insufficient permission to approve BOQ version');
    }

    const header = normalizeDoc<any>(await BoqHeaderModel.findOne({ _id: id, companyId: u.companyId }).lean());
    if (!header) throw new HttpError(404, 'BOQ not found');

    const existingVersions = normalizeDocs<any>(
      await BoqVersionModel.find({ boqHeaderId: header.id, companyId: u.companyId }).lean()
    );
    const maxNum = existingVersions.reduce((m, v) => Math.max(m, v.versionNumber), 0);

    const requestedSrcId = optionalStringId(sourceVersionId, 'sourceVersionId');
    const srcId = requestedSrcId || header.activeVersionId || existingVersions[0]?.id;
    const srcVersion = existingVersions.find((v) => v.id === srcId);
    if (requestedSrcId && !srcVersion) {
      throw new HttpError(404, 'Source BOQ version not found for this BOQ');
    }
    const srcItems = srcVersion
      ? normalizeDocs<any>(
          await BoqItemModel.find({ boqVersionId: srcVersion.id, companyId: u.companyId })
            .sort({ sortOrder: 1 })
            .lean()
        )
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
            isSection: Boolean(it.isSection),
            slNumber: it.slNumber,
            itemCode: it.itemCode,
            workCategory: it.workCategory,
            location: it.location,
            description: it.description,
            itemDescription: it.itemDescription || '',
            materialSpec: it.materialSpec || '',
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
        { _id: header.id, companyId: u.companyId },
        {
          $set: {
            activeVersionId: newVer.id,
            status: approveAsClientContract ? 'Client Approved' : header.status,
            updatedAt: new Date(),
          },
        },
        opt
      );

      if (approveAsClientContract && srcVersion && header.projectId) {
        await ProjectModel.updateOne(
          { _id: header.projectId, companyId: u.companyId },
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
  })
);

// Compare two BOQ versions
boqRouter.get(
  '/boq-versions/compare',
  requirePermission('boq.view'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const v1 = String(req.query.v1 || '');
    const v2 = String(req.query.v2 || '');
    if (!v1 || !v2) throw new HttpError(400, 'Both v1 and v2 version IDs are required');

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
  })
);

// Server-side Measurement Calculation Verification
boqRouter.post(
  '/measurements/calculate',
  requirePermission('boq.view'),
  asyncHandler(async (req: AuthRequest, res) => {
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
      throw new HttpError(400, err?.message || 'Invalid measurement input');
    }
  })
);

// Site Measurements & Rooms Overview
boqRouter.get(
  '/measurements',
  requirePermission('boq.view'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const [projRows, roomRows] = await Promise.all([
      ProjectModel.find({ companyId: u.companyId }).sort({ createdAt: -1 }).lean(),
      ProjectRoomModel.find({ companyId: u.companyId }).sort({ sortOrder: 1 }).lean(),
    ]);
    res.json({ projects: normalizeDocs(projRows), rooms: normalizeDocs(roomRows) });
  })
);

// BOQ Templates
boqRouter.get(
  '/boq-templates',
  requirePermission('boq.view'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const [tplDocs, itemDocs] = await Promise.all([
      BoqTemplateModel.find({ companyId: u.companyId }).sort({ code: 1 }).lean(),
      BoqTemplateItemModel.find({ companyId: u.companyId }).sort({ sortOrder: 1 }).lean(),
    ]);
    const tpls = normalizeDocs<any>(tplDocs);
    const items = normalizeDocs<any>(itemDocs);
    res.json(
      tpls.map((t) => ({
        ...t,
        items: items.filter((it) => it.templateId === t.id),
      }))
    );
  })
);

boqRouter.post(
  '/boq-templates',
  requirePermission('boq.edit'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const { name, projectType = 'Apartment', description = '', items = [] } = req.body;
    if (!name) throw new HttpError(400, 'Template name is required');
    const count = await BoqTemplateModel.countDocuments({ companyId: u.companyId });
    const seq = await nextSequenceNumber(u.companyId, 'TPL', 0, count);
    const code = `TPL-${String(seq).padStart(3, '0')}`;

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
  })
);

boqRouter.post(
  '/boqs/:id/apply-template',
  requirePermission('boq.edit'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const templateId = requireStringId(req.body?.templateId, 'templateId');

    const header = normalizeDoc<any>(
      await BoqHeaderModel.findOne({ _id: req.params.id, companyId: u.companyId }).lean()
    );
    if (!header || !header.activeVersionId) throw new HttpError(404, 'BOQ not found');

    const [activeVerRaw, tplDoc, tplItemsRaw] = await Promise.all([
      BoqVersionModel.findOne({ _id: header.activeVersionId, companyId: u.companyId }).lean(),
      BoqTemplateModel.findOne({ _id: templateId, companyId: u.companyId }).select('_id').lean(),
      BoqTemplateItemModel.find({ templateId, companyId: u.companyId }).sort({ sortOrder: 1 }).lean(),
    ]);
    if (!tplDoc) throw new HttpError(404, 'BOQ template not found');
    const activeVer = normalizeDoc<any>(activeVerRaw);
    if (!activeVer || activeVer.isLocked) {
      throw new HttpError(409, 'Active BOQ version is locked. Clone a revision before applying a template.');
    }

    const tplItems = normalizeDocs<any>(tplItemsRaw);
    if (tplItems.length === 0) throw new HttpError(404, 'Template has no items');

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
        { _id: activeVer.id, companyId: u.companyId },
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
  })
);

// Material Requirements (BOM) for BOQ
boqRouter.get(
  '/boqs/:id/material-requirements',
  requirePermission('boq.view'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const header = normalizeDoc<any>(
      await BoqHeaderModel.findOne({ _id: req.params.id, companyId: u.companyId }).lean()
    );
    if (!header || !header.activeVersionId) throw new HttpError(404, 'BOQ not found');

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
  })
);

// Delete reusable BOQ template
boqRouter.delete(
  '/boq-templates/:id',
  requirePermission('boq.edit'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const tpl = normalizeDoc<any>(
      await BoqTemplateModel.findOne({ _id: req.params.id, companyId: u.companyId }).lean()
    );
    if (!tpl) throw new HttpError(404, 'BOQ template not found');

    await runInTransaction(async (session) => {
      const opt = sessionOpt(session);
      await BoqTemplateItemModel.deleteMany({ templateId: tpl.id, companyId: u.companyId }, opt);
      await BoqTemplateModel.deleteOne({ _id: tpl.id, companyId: u.companyId }, opt);
      await createDoc(
        AuditLogModel,
        {
          companyId: u.companyId,
          userId: u.userId,
          userEmail: u.email,
          action: 'BOQ_TEMPLATE_DELETED',
          entityType: 'boq_template',
          entityId: tpl.id,
          newValueJson: { code: tpl.code, name: tpl.name },
        },
        session
      );
    });

    res.json({ ok: true, id: tpl.id });
  })
);

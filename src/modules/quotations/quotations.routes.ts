import { Router } from 'express';
import { Decimal } from 'decimal.js';
import {
  QuotationModel,
  QuotationItemModel,
  QuotationVersionModel,
  ProjectModel,
  ClientModel,
  BoqItemModel,
  ActivityHistoryModel,
  AuditLogModel,
  createDoc,
  insertManyDocs,
  normalizeDoc,
  normalizeDocs,
} from '../../db/models.ts';
import { runInTransaction, sessionOpt } from '../../db/connection.ts';
import { AuthRequest, requireAuth, requirePermission } from '../../middleware/auth.ts';
import { asyncHandler, HttpError } from '../../middleware/errorHandler.ts';
import { amountInWordsEN, amountInWordsBN } from '../../utils/accounting.ts';
import { hasPermission } from '../../utils/rbac.ts';

export const quotationsRouter = Router();
quotationsRouter.use(requireAuth);

const QUOTATION_TRANSITIONS: Record<string, string[]> = {
  Draft: ['Issued'],
  Issued: ['Accepted', 'Rejected', 'Expired'],
  Submitted: ['Accepted', 'Rejected', 'Expired'],
  Rejected: ['Draft'],
};

quotationsRouter.get(
  '/quotations',
  requirePermission('quotations.view'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const [qtnRaw, projRaw, cliRaw, itemRaw] = await Promise.all([
      QuotationModel.find({ companyId: u.companyId }).sort({ createdAt: -1 }).lean(),
      ProjectModel.find({ companyId: u.companyId }).select('name').lean(),
      ClientModel.find({ companyId: u.companyId }).select('name address phone').lean(),
      QuotationItemModel.find({ companyId: u.companyId }).sort({ sortOrder: 1 }).lean(),
    ]);

    const projMap = new Map(normalizeDocs<any>(projRaw).map((p) => [p.id, p]));
    const cliMap = new Map(normalizeDocs<any>(cliRaw).map((c) => [c.id, c]));
    const allItems = normalizeDocs<any>(itemRaw);
    const canExposeCost = hasPermission(u.permissions, 'quotations.expose_cost', u.roleCode);

    const enriched = normalizeDocs<any>(qtnRaw)
      .map((q) => {
        const proj = q.projectId ? projMap.get(q.projectId) : null;
        const cli = q.clientId ? cliMap.get(q.clientId) : null;
        return {
          id: q.id,
          projectId: q.projectId || null,
          projectName: proj?.name || cli?.name || 'Standalone Quotation',
          clientId: q.clientId,
          clientName: cli?.name ?? null,
          clientAddress: cli?.address ?? null,
          clientPhone: cli?.phone ?? null,
          boqVersionId: q.boqVersionId,
          quotationNumber: q.quotationNumber,
          quotationType: q.quotationType,
          quotationDate: q.quotationDate,
          validUntil: q.validUntil,
          subtotal: q.subtotal,
          discountAmount: q.discountAmount,
          designFee: q.designFee,
          transportFee: q.transportFee,
          installationFee: q.installationFee,
          taxRate: q.taxRate,
          taxInclusive: q.taxInclusive,
          taxAmount: q.taxAmount,
          grandTotal: q.grandTotal,
          amountInWordsEn: q.amountInWordsEn,
          amountInWordsBn: q.amountInWordsBn,
          exposeInternalCost: q.exposeInternalCost,
          paymentScheduleJson: q.paymentScheduleJson,
          terms: q.terms,
          warranty: q.warranty,
          exclusions: q.exclusions,
          status: q.status,
          version: q.version,
          items: allItems
            .filter((it) => it.quotationId === q.id)
            .map((it) => ({
              ...it,
              internalCost: canExposeCost && q.exposeInternalCost ? it.internalCost : undefined,
            })),
        };
      })
      .filter(Boolean);

    res.json(enriched);
  })
);

quotationsRouter.post(
  '/quotations',
  requirePermission('quotations.edit'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const {
      projectId,
      boqVersionId,
      quotationType = 'Detailed Item-Wise',
      discountAmount = 0,
      designFee = 0,
      transportFee = 0,
      installationFee = 0,
      taxRate = 7.5,
      taxInclusive = false,
      exposeInternalCost = false,
      terms = '',
      warranty = '',
      exclusions = '',
    } = req.body;

    if (!projectId || !boqVersionId) {
      throw new HttpError(400, 'Project and BOQ version are required to generate a quotation');
    }

    const [projRaw, bItemsRaw, existingCount] = await Promise.all([
      ProjectModel.findOne({ _id: projectId, companyId: u.companyId }).lean(),
      BoqItemModel.find({ boqVersionId, companyId: u.companyId }).sort({ sortOrder: 1 }).lean(),
      QuotationModel.countDocuments({ companyId: u.companyId }),
    ]);

    const proj = normalizeDoc<any>(projRaw);
    if (!proj) throw new HttpError(404, 'Project not found');
    const bItems = normalizeDocs<any>(bItemsRaw).filter((bi) => !bi.isSection);

    const subtotal = bItems.reduce((s, it) => s.plus(new Decimal(it.totalAmount)), new Decimal(0));
    const disc = new Decimal(discountAmount || 0);
    const desFee = new Decimal(designFee || 0);
    const trnFee = new Decimal(transportFee || 0);
    const insFee = new Decimal(installationFee || 0);
    const rate = new Decimal(taxRate || 0);

    const taxableBase = Decimal.max(new Decimal(0), subtotal.minus(disc).plus(desFee).plus(trnFee).plus(insFee));
    let taxAmt = new Decimal(0);
    let grandTotal = taxableBase;

    if (taxInclusive && rate.gt(0)) {
      taxAmt = taxableBase.minus(taxableBase.div(new Decimal(1).plus(rate.div(100))));
      grandTotal = taxableBase;
    } else {
      taxAmt = taxableBase.times(rate).div(100);
      grandTotal = taxableBase.plus(taxAmt);
    }

    const qNumber = `QTN-2026-${String(existingCount + 1).padStart(3, '0')}`;
    const today = new Date().toISOString().slice(0, 10);
    const validUntil = new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10);

    const canExpose = hasPermission(u.permissions, 'quotations.expose_cost', u.roleCode) && Boolean(exposeInternalCost);
    const gtNum = grandTotal.toDecimalPlaces(2).toNumber();

    const created = await runInTransaction(async (session) => {
      const qtn = await createDoc<any>(
        QuotationModel,
        {
          companyId: u.companyId,
          projectId,
          clientId: proj.clientId,
          boqVersionId,
          quotationNumber: qNumber,
          quotationType,
          quotationDate: today,
          validUntil,
          subtotal: subtotal.toFixed(4),
          discountAmount: disc.toFixed(4),
          designFee: desFee.toFixed(4),
          transportFee: trnFee.toFixed(4),
          installationFee: insFee.toFixed(4),
          taxRate: rate.toFixed(4),
          taxInclusive: Boolean(taxInclusive),
          taxAmount: taxAmt.toFixed(4),
          grandTotal: grandTotal.toFixed(4),
          amountInWordsEn: amountInWordsEN(gtNum),
          amountInWordsBn: amountInWordsBN(gtNum),
          exposeInternalCost: canExpose,
          paymentScheduleJson: [
            { stage: 'Booking & Mobilization (40%)', percentage: 40, amount: Number((gtNum * 0.4).toFixed(2)) },
            { stage: 'Material Delivery & Framing (35%)', percentage: 35, amount: Number((gtNum * 0.35).toFixed(2)) },
            { stage: 'Final Installation & Handover (25%)', percentage: 25, amount: Number((gtNum * 0.25).toFixed(2)) },
          ],
          terms: terms || '1. Standard 18mm BWP plywood & branded hardware.\n2. Valid for 30 days.',
          warranty: warranty || '12 months workmanship warranty.',
          exclusions: exclusions || 'Loose furniture & electrical appliances unless specified.',
          status: 'Draft',
          version: 1,
          createdBy: u.userId,
        },
        session
      );

      if (bItems.length > 0) {
        await insertManyDocs(
          QuotationItemModel,
          bItems.map((bi, idx) => ({
            companyId: u.companyId,
            quotationId: qtn.id,
            slNumber: idx + 1,
            itemCode: bi.itemCode,
            workCategory: bi.workCategory,
            location: bi.location,
            description: bi.description,
            unit: bi.unit,
            quantity: bi.netQty,
            unitRate: bi.sellingRate,
            amount: bi.totalAmount,
            internalCost: bi.totalCost,
            sortOrder: idx + 1,
          })),
          session
        );
      }

      await createDoc(
        ActivityHistoryModel,
        {
          companyId: u.companyId,
          projectId,
          userId: u.userId,
          userName: u.fullName,
          actionType: 'QUOTATION_CREATED',
          title: `Generated ${qNumber}`,
          details: `${quotationType} — Grand Total BDT ${gtNum.toLocaleString()}`,
        },
        session
      );

      return qtn;
    });

    res.status(201).json(created);
  })
);

quotationsRouter.patch(
  '/quotations/:id/status',
  requirePermission('quotations.edit'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const nextStatus = String(req.body.status || '').trim();
    const qtn = normalizeDoc<any>(
      await QuotationModel.findOne({ _id: req.params.id, companyId: u.companyId }).lean()
    );
    if (!qtn) throw new HttpError(404, 'Quotation not found');

    if (qtn.status === 'Accepted' || qtn.status === 'Superseded') {
      throw new HttpError(409, `Quotation ${qtn.quotationNumber} is ${qtn.status} and cannot change status.`);
    }

    const allowed = QUOTATION_TRANSITIONS[qtn.status] || [];
    if (!allowed.includes(nextStatus)) {
      throw new HttpError(400, `Invalid quotation status transition from "${qtn.status}" to "${nextStatus}".`);
    }

    const updated = await runInTransaction(async (session) => {
      const opt = sessionOpt(session);
      const resQ = normalizeDoc<any>(
        await QuotationModel.findOneAndUpdate(
          { _id: qtn.id, companyId: u.companyId },
          { $set: { status: nextStatus, updatedAt: new Date() } },
          { new: true, ...opt }
        ).lean()
      );

      await createDoc(
        ActivityHistoryModel,
        {
          companyId: u.companyId,
          projectId: qtn.projectId,
          userId: u.userId,
          userName: u.fullName,
          actionType: 'QUOTATION_STATUS',
          title: `${qtn.quotationNumber} marked ${nextStatus}`,
          details: `Previous status: ${qtn.status}`,
        },
        session
      );

      await createDoc(
        AuditLogModel,
        {
          companyId: u.companyId,
          userId: u.userId,
          userEmail: u.email,
          action: 'QUOTATION_STATUS_CHANGE',
          entityType: 'quotation',
          entityId: qtn.id,
          oldValueJson: { status: qtn.status },
          newValueJson: { status: nextStatus },
        },
        session
      );

      return resQ;
    });

    res.json(updated);
  })
);

quotationsRouter.post(
  '/quotations/:id/revise',
  requirePermission('quotations.edit'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const orig = normalizeDoc<any>(
      await QuotationModel.findOne({ _id: req.params.id, companyId: u.companyId }).lean()
    );
    if (!orig) throw new HttpError(404, 'Quotation not found');
    if (orig.status === 'Accepted') {
      throw new HttpError(409, 'Accepted quotations are contractually locked. Create a Variation Order instead.');
    }

    const origItems = normalizeDocs<any>(
      await QuotationItemModel.find({ quotationId: orig.id, companyId: u.companyId }).sort({ sortOrder: 1 }).lean()
    );

    const nextVer = orig.version + 1;
    const baseNum = orig.quotationNumber.replace(/-R\d+$/, '');
    const revNum = `${baseNum}-R${nextVer}`;
    const today = new Date().toISOString().slice(0, 10);
    const validUntil = new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10);

    const revised = await runInTransaction(async (session) => {
      const opt = sessionOpt(session);
      await QuotationModel.updateOne(
        { _id: orig.id, companyId: u.companyId },
        { $set: { status: 'Superseded', updatedAt: new Date() } },
        opt
      );

      const newQtn = await createDoc<any>(
        QuotationModel,
        {
          companyId: u.companyId,
          projectId: orig.projectId,
          clientId: orig.clientId,
          boqVersionId: orig.boqVersionId,
          quotationNumber: revNum,
          quotationType: 'Revised Quotation',
          quotationDate: today,
          validUntil,
          subtotal: orig.subtotal,
          discountAmount: orig.discountAmount,
          designFee: orig.designFee,
          transportFee: orig.transportFee,
          installationFee: orig.installationFee,
          taxRate: orig.taxRate,
          taxInclusive: orig.taxInclusive,
          taxAmount: orig.taxAmount,
          grandTotal: orig.grandTotal,
          amountInWordsEn: orig.amountInWordsEn,
          amountInWordsBn: orig.amountInWordsBn,
          exposeInternalCost: orig.exposeInternalCost,
          paymentScheduleJson: orig.paymentScheduleJson,
          terms: orig.terms,
          warranty: orig.warranty,
          exclusions: orig.exclusions,
          status: 'Draft',
          version: nextVer,
          createdBy: u.userId,
        },
        session
      );

      if (origItems.length > 0) {
        await insertManyDocs(
          QuotationItemModel,
          origItems.map((it) => ({
            companyId: u.companyId,
            quotationId: newQtn.id,
            slNumber: it.slNumber,
            itemCode: it.itemCode,
            workCategory: it.workCategory,
            location: it.location,
            description: it.description,
            unit: it.unit,
            quantity: it.quantity,
            unitRate: it.unitRate,
            amount: it.amount,
            internalCost: it.internalCost,
            sortOrder: it.sortOrder,
          })),
          session
        );
      }

      await createDoc(
        ActivityHistoryModel,
        {
          companyId: u.companyId,
          projectId: orig.projectId,
          userId: u.userId,
          userName: u.fullName,
          actionType: 'QUOTATION_REVISED',
          title: `Created Revision ${revNum}`,
          details: `Supersedes ${orig.quotationNumber}`,
        },
        session
      );

      return newQtn;
    });

    res.status(201).json(revised);
  })
);

quotationsRouter.delete(
  '/quotations/:id',
  requirePermission('quotations.edit'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const qtn = normalizeDoc<any>(
      await QuotationModel.findOne({ _id: req.params.id, companyId: u.companyId }).lean()
    );
    if (!qtn) throw new HttpError(404, 'Quotation not found');

    await runInTransaction(async (session) => {
      const opt = sessionOpt(session);
      await Promise.all([
        QuotationItemModel.deleteMany({ quotationId: qtn.id, companyId: u.companyId }, opt),
        QuotationVersionModel.deleteMany({ quotationId: qtn.id, companyId: u.companyId }, opt),
        QuotationModel.deleteOne({ _id: qtn.id, companyId: u.companyId }, opt),
        createDoc(
          AuditLogModel,
          {
            companyId: u.companyId,
            userId: u.userId,
            userEmail: u.email,
            action: 'QUOTATION_DELETED',
            entityType: 'quotation',
            entityId: qtn.id,
            newValueJson: { quotationNumber: qtn.quotationNumber, grandTotal: qtn.grandTotal },
          },
          session
        ),
      ]);
    });

    res.json({ ok: true, id: qtn.id });
  })
);

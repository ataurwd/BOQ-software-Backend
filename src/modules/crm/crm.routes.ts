import { Router } from 'express';
import {
  ClientModel,
  SupplierModel,
  ContractorModel,
  ExpenseModel,
  ProjectModel,
  BoqHeaderModel,
  QuotationModel,
  InvoiceModel,
  PaymentModel,
  CreditNoteModel,
  PurchaseOrderModel,
  MaterialRateModel,
  AuditLogModel,
  createDoc,
  nextSequenceNumber,
  normalizeDoc,
  normalizeDocs,
} from '../../db/models.ts';
import { runInTransaction, sessionOpt } from '../../db/connection.ts';
import { AuthRequest, requireAuth, requirePermission } from '../../middleware/auth.ts';
import { asyncHandler, HttpError } from '../../middleware/errorHandler.ts';
import { parseBoundedNumber, parsePagination } from '../../utils/validation.ts';
import { isExpensePosted } from '../accounting/accounting.helpers.ts';

export const crmRouter = Router();
crmRouter.use(requireAuth);

// Clients
crmRouter.get(
  '/clients',
  requirePermission('projects.view'),
  asyncHandler(async (req: AuthRequest, res) => {
    const { limit, skip } = parsePagination(req.query as Record<string, unknown>, { defaultLimit: 250, maxLimit: 500 });
    const rows = await ClientModel.find({ companyId: req.authUser!.companyId })
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean();
    res.json(normalizeDocs(rows));
  })
);

crmRouter.post(
  '/clients',
  requirePermission('projects.edit'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const name = String(req.body.name || '').trim();
    if (!name) throw new HttpError(400, 'Client name is required');
    const count = await ClientModel.countDocuments({ companyId: u.companyId });
    const seq = await nextSequenceNumber(u.companyId, 'CL', 0, count);
    const code = `CL-${String(seq).padStart(3, '0')}`;
    const created = await createDoc(ClientModel, {
      companyId: u.companyId,
      code,
      name,
      contactPerson: String(req.body.contactPerson || ''),
      phone: String(req.body.phone || ''),
      email: String(req.body.email || ''),
      address: String(req.body.address || ''),
      city: String(req.body.city || 'Dhaka'),
      clientType: String(req.body.clientType || 'Residential'),
      tinNumber: String(req.body.tinNumber || ''),
      notes: String(req.body.notes || ''),
    });
    res.status(201).json(created);
  })
);

// Suppliers & Contractors
crmRouter.get(
  '/suppliers',
  requirePermission('materials.view'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const [supRaw, expRaw] = await Promise.all([
      SupplierModel.find({ companyId: u.companyId }).sort({ code: 1 }).lean(),
      ExpenseModel.find({ companyId: u.companyId })
        .select('supplierId totalAmount paidAmount postingStatus approvalStatus')
        .lean(),
    ]);
    const supRows = normalizeDocs<any>(supRaw);
    const expRows = normalizeDocs<any>(expRaw);
    const enriched = supRows.map((s) => {
      const sExps = expRows.filter((e) => e.supplierId === s.id && isExpensePosted(e));
      const billed = sExps.reduce((sum, e) => sum + Number(e.totalAmount), 0);
      const paid = sExps.reduce((sum, e) => sum + Number(e.paidAmount), 0);
      return {
        ...s,
        totalBilled: billed,
        totalPaid: paid,
        balanceDue: Math.max(0, Number(s.openingBalance) + billed - paid),
      };
    });
    res.json(enriched);
  })
);

crmRouter.post(
  '/suppliers',
  requirePermission('materials.edit'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const name = String(req.body.name || '').trim();
    if (!name) throw new HttpError(400, 'Supplier name is required');
    const openingBalance = parseBoundedNumber(req.body.openingBalance, 'openingBalance', {
      min: 0,
      max: 1e12,
      defaultValue: 0,
    });
    const count = await SupplierModel.countDocuments({ companyId: u.companyId });
    const seq = await nextSequenceNumber(u.companyId, 'SUP', 0, count);
    const created = await createDoc(SupplierModel, {
      companyId: u.companyId,
      code: `SUP-${String(seq).padStart(3, '0')}`,
      name,
      contactPerson: String(req.body.contactPerson || ''),
      phone: String(req.body.phone || ''),
      email: String(req.body.email || ''),
      address: String(req.body.address || ''),
      category: String(req.body.category || 'Board & Laminate'),
      paymentTerms: String(req.body.paymentTerms || 'Net 30'),
      openingBalance: String(openingBalance),
    });
    res.status(201).json(created);
  })
);

crmRouter.get(
  '/contractors',
  requirePermission('projects.view'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const [conRaw, expRaw] = await Promise.all([
      ContractorModel.find({ companyId: u.companyId }).sort({ code: 1 }).lean(),
      ExpenseModel.find({ companyId: u.companyId })
        .select('contractorId totalAmount paidAmount postingStatus approvalStatus')
        .lean(),
    ]);
    const conRows = normalizeDocs<any>(conRaw);
    const expRows = normalizeDocs<any>(expRaw);
    const enriched = conRows.map((c) => {
      const cExps = expRows.filter((e) => e.contractorId === c.id && isExpensePosted(e));
      const billed = cExps.reduce((sum, e) => sum + Number(e.totalAmount), 0);
      const paid = cExps.reduce((sum, e) => sum + Number(e.paidAmount), 0);
      return {
        ...c,
        totalBilled: billed,
        totalPaid: paid,
        balanceDue: Math.max(0, Number(c.openingBalance) + billed - paid),
      };
    });
    res.json(enriched);
  })
);

crmRouter.post(
  '/contractors',
  requirePermission('projects.edit'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const name = String(req.body.name || '').trim();
    if (!name) throw new HttpError(400, 'Contractor name is required');
    const openingBalance = parseBoundedNumber(req.body.openingBalance, 'openingBalance', {
      min: 0,
      max: 1e12,
      defaultValue: 0,
    });
    const count = await ContractorModel.countDocuments({ companyId: u.companyId });
    const seq = await nextSequenceNumber(u.companyId, 'CON', 0, count);
    const created = await createDoc(ContractorModel, {
      companyId: u.companyId,
      code: `CON-${String(seq).padStart(3, '0')}`,
      name,
      specialty: String(req.body.specialty || 'Carpentry & Joinery'),
      phone: String(req.body.phone || ''),
      email: String(req.body.email || ''),
      address: String(req.body.address || ''),
      dailyOrRateInfo: String(req.body.dailyOrRateInfo || ''),
      openingBalance: String(openingBalance),
    });
    res.status(201).json(created);
  })
);

crmRouter.delete(
  '/clients/:id',
  requirePermission('projects.edit'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const cli = normalizeDoc<any>(
      await ClientModel.findOne({ _id: req.params.id, companyId: u.companyId }).lean()
    );
    if (!cli) throw new HttpError(404, 'Client not found');

    await runInTransaction(async (session) => {
      const opt = sessionOpt(session);
      await Promise.all([
        ProjectModel.updateMany({ clientId: cli.id, companyId: u.companyId }, { $set: { clientId: null } }, opt),
        BoqHeaderModel.updateMany({ clientId: cli.id, companyId: u.companyId }, { $set: { clientId: null } }, opt),
        QuotationModel.updateMany({ clientId: cli.id, companyId: u.companyId }, { $set: { clientId: null } }, opt),
        InvoiceModel.updateMany({ clientId: cli.id, companyId: u.companyId }, { $set: { clientId: null } }, opt),
        PaymentModel.updateMany({ clientId: cli.id, companyId: u.companyId }, { $set: { clientId: null } }, opt),
        CreditNoteModel.updateMany({ clientId: cli.id, companyId: u.companyId }, { $set: { clientId: null } }, opt),
        ClientModel.deleteOne({ _id: cli.id, companyId: u.companyId }, opt),
        createDoc(
          AuditLogModel,
          {
            companyId: u.companyId,
            userId: u.userId,
            userEmail: u.email,
            action: 'CLIENT_DELETED',
            entityType: 'client',
            entityId: cli.id,
            newValueJson: { code: cli.code, name: cli.name },
          },
          session
        ),
      ]);
    });

    res.json({ ok: true, id: cli.id });
  })
);

crmRouter.delete(
  '/suppliers/:id',
  requirePermission('materials.edit'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const sup = normalizeDoc<any>(
      await SupplierModel.findOne({ _id: req.params.id, companyId: u.companyId }).lean()
    );
    if (!sup) throw new HttpError(404, 'Supplier not found');

    await runInTransaction(async (session) => {
      const opt = sessionOpt(session);
      await Promise.all([
        MaterialRateModel.updateMany({ supplierId: sup.id, companyId: u.companyId }, { $set: { supplierId: null } }, opt),
        PurchaseOrderModel.updateMany({ supplierId: sup.id, companyId: u.companyId }, { $set: { supplierId: null } }, opt),
        ExpenseModel.updateMany({ supplierId: sup.id, companyId: u.companyId }, { $set: { supplierId: null } }, opt),
        PaymentModel.updateMany({ supplierId: sup.id, companyId: u.companyId }, { $set: { supplierId: null } }, opt),
        SupplierModel.deleteOne({ _id: sup.id, companyId: u.companyId }, opt),
        createDoc(
          AuditLogModel,
          {
            companyId: u.companyId,
            userId: u.userId,
            userEmail: u.email,
            action: 'SUPPLIER_DELETED',
            entityType: 'supplier',
            entityId: sup.id,
            newValueJson: { code: sup.code, name: sup.name },
          },
          session
        ),
      ]);
    });

    res.json({ ok: true, id: sup.id });
  })
);

crmRouter.delete(
  '/contractors/:id',
  requirePermission('projects.edit'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const con = normalizeDoc<any>(
      await ContractorModel.findOne({ _id: req.params.id, companyId: u.companyId }).lean()
    );
    if (!con) throw new HttpError(404, 'Contractor not found');

    await runInTransaction(async (session) => {
      const opt = sessionOpt(session);
      await Promise.all([
        ExpenseModel.updateMany({ contractorId: con.id, companyId: u.companyId }, { $set: { contractorId: null } }, opt),
        PaymentModel.updateMany({ contractorId: con.id, companyId: u.companyId }, { $set: { contractorId: null } }, opt),
        ContractorModel.deleteOne({ _id: con.id, companyId: u.companyId }, opt),
        createDoc(
          AuditLogModel,
          {
            companyId: u.companyId,
            userId: u.userId,
            userEmail: u.email,
            action: 'CONTRACTOR_DELETED',
            entityType: 'contractor',
            entityId: con.id,
            newValueJson: { code: con.code, name: con.name },
          },
          session
        ),
      ]);
    });

    res.json({ ok: true, id: con.id });
  })
);

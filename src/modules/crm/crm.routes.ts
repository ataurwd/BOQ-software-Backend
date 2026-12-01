import { Router } from 'express';
import {
  ClientModel,
  SupplierModel,
  ContractorModel,
  ExpenseModel,
  createDoc,
  normalizeDocs,
} from '../../db/models.ts';
import { AuthRequest, requireAuth, requirePermission } from '../../middleware/auth.ts';
import { asyncHandler, HttpError } from '../../middleware/errorHandler.ts';
import { isExpensePosted } from '../accounting/accounting.helpers.ts';

export const crmRouter = Router();
crmRouter.use(requireAuth);

// Clients
crmRouter.get(
  '/clients',
  requirePermission('projects.view'),
  asyncHandler(async (req: AuthRequest, res) => {
    const rows = await ClientModel.find({ companyId: req.authUser!.companyId }).sort({ createdAt: -1 }).lean();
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
    const code = `CL-${String(count + 1).padStart(3, '0')}`;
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
    const count = await SupplierModel.countDocuments({ companyId: u.companyId });
    const created = await createDoc(SupplierModel, {
      companyId: u.companyId,
      code: `SUP-${String(count + 1).padStart(3, '0')}`,
      name,
      contactPerson: String(req.body.contactPerson || ''),
      phone: String(req.body.phone || ''),
      email: String(req.body.email || ''),
      address: String(req.body.address || ''),
      category: String(req.body.category || 'Board & Laminate'),
      paymentTerms: String(req.body.paymentTerms || 'Net 30'),
      openingBalance: String(Number(req.body.openingBalance || 0)),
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
    const count = await ContractorModel.countDocuments({ companyId: u.companyId });
    const created = await createDoc(ContractorModel, {
      companyId: u.companyId,
      code: `CON-${String(count + 1).padStart(3, '0')}`,
      name,
      specialty: String(req.body.specialty || 'Carpentry & Joinery'),
      phone: String(req.body.phone || ''),
      email: String(req.body.email || ''),
      address: String(req.body.address || ''),
      dailyOrRateInfo: String(req.body.dailyOrRateInfo || ''),
      openingBalance: String(Number(req.body.openingBalance || 0)),
    });
    res.status(201).json(created);
  })
);

import crypto from 'crypto';
import { Router } from 'express';
import { Decimal } from 'decimal.js';
import {
  CompanyModel,
  CompanySettingsModel,
  CompanyMembershipModel,
  RoleModel,
  UserModel,
  ClientModel,
  SupplierModel,
  ContractorModel,
  ProjectModel,
  BoqItemModel,
  MaterialCategoryModel,
  MaterialModel,
  MaterialRateModel,
  RateHistoryModel,
  QuotationModel,
  QuotationItemModel,
  PurchaseOrderModel,
  PurchaseOrderItemModel,
  ExpenseCategoryModel,
  ExpenseModel,
  ExpenseApprovalModel,
  InvoiceModel,
  InvoiceItemModel,
  PaymentModel,
  PaymentAllocationModel,
  ChartOfAccountModel,
  BankAccountModel,
  BankReconciliationModel,
  JournalEntryModel,
  JournalEntryLineModel,
  FiscalPeriodModel,
  CreditNoteModel,
  IdempotencyKeyModel,
  VariationOrderModel,
  OverheadAllocationModel,
  SystemDefaultModel,
  ActivityHistoryModel,
  AuditLogModel,
  NotificationModel,
  ReportModel,
  createDoc,
  insertManyDocs,
  normalizeDoc,
  normalizeDocs,
} from '../db/models.ts';
import { runInTransaction, sessionOpt } from '../db/connection.ts';
import { AuthRequest, requireAuth, requirePermission, hashPassword } from '../middleware/auth.ts';
import {
  amountInWordsEN,
  amountInWordsBN,
  validateBalancedJournal,
  computeProjectProfitability,
  validatePaymentAllocation,
  isDateInClosedFiscalPeriod,
} from '../utils/accounting.ts';
import { hasPermission, parseRolePermissions } from '../utils/rbac.ts';

export const financeRouter = Router();
financeRouter.use(requireAuth);

function isExpensePosted(e: { postingStatus?: string | null; approvalStatus?: string | null }): boolean {
  return e.postingStatus === 'Posted' || e.approvalStatus === 'Posted' || e.approvalStatus === 'Paid';
}

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function assertOpenFiscalPeriod(companyId: string, entryDate: string) {
  const periods = normalizeDocs<any>(await FiscalPeriodModel.find({ companyId }).lean());
  const check = isDateInClosedFiscalPeriod(entryDate, periods);
  if (check.closed) {
    throw new HttpError(
      403,
      `Accounting period "${check.periodName}" is closed for date ${entryDate}. Reopen the period or choose an open fiscal date.`
    );
  }
}

async function runWithIdempotency(
  req: AuthRequest,
  res: any,
  companyId: string,
  endpoint: string,
  fn: () => Promise<{ status: number; body: unknown }>
) {
  const rawKey = req.headers['idempotency-key'];
  const key = typeof rawKey === 'string' ? rawKey.trim() : '';
  if (key) {
    const existing = normalizeDoc<any>(
      await IdempotencyKeyModel.findOne({ companyId, idempotencyKey: key }).lean()
    );
    if (existing) {
      return res.status(existing.responseStatus).json(existing.responseBodyJson);
    }
  }
  const result = await fn();
  if (key) {
    await IdempotencyKeyModel.updateOne(
      { companyId, idempotencyKey: key },
      {
        $setOnInsert: {
          _id: crypto.randomUUID(),
          companyId,
          idempotencyKey: key,
          endpoint,
          responseStatus: result.status,
          responseBodyJson: result.body as any,
        },
      },
      { upsert: true }
    );
  }
  return res.status(result.status).json(result.body);
}

// Executive Dashboard
financeRouter.get('/dashboard', requirePermission('dashboard.view'), async (req: AuthRequest, res) => {
  try {
    const u = req.authUser!;
    const companyId = u.companyId;
    const projectFilter = String(req.query.projectId || 'all');
    const clientFilter = String(req.query.clientId || 'all');
    const categoryFilter = String(req.query.category || 'all');
    const fromDate = String(req.query.from || '');
    const toDate = String(req.query.to || '');

    const [
      allProjectsRaw,
      allExpensesRaw,
      allInvoicesRaw,
      allPaymentsRaw,
      allBanksRaw,
      allOverheadsRaw,
      allClientsRaw,
      allCreditsRaw,
    ] = await Promise.all([
      ProjectModel.find({ companyId }).lean(),
      ExpenseModel.find({ companyId }).lean(),
      InvoiceModel.find({ companyId }).lean(),
      PaymentModel.find({ companyId }).lean(),
      BankAccountModel.find({ companyId }).lean(),
      OverheadAllocationModel.find({ companyId }).lean(),
      ClientModel.find({ companyId }).lean(),
      CreditNoteModel.find({ companyId }).lean(),
    ]);

    const allProjects = normalizeDocs<any>(allProjectsRaw);
    const allExpenses = normalizeDocs<any>(allExpensesRaw);
    const allInvoices = normalizeDocs<any>(allInvoicesRaw);
    const allPayments = normalizeDocs<any>(allPaymentsRaw);
    const allBanks = normalizeDocs<any>(allBanksRaw);
    const allOverheads = normalizeDocs<any>(allOverheadsRaw);
    const allClients = normalizeDocs<any>(allClientsRaw);
    const allCredits = normalizeDocs<any>(allCreditsRaw);

    const filteredProjects = allProjects.filter((p) => {
      if (projectFilter !== 'all' && p.id !== projectFilter) return false;
      if (clientFilter !== 'all' && p.clientId !== clientFilter) return false;
      if (categoryFilter !== 'all' && p.projectType !== categoryFilter) return false;
      return true;
    });
    const projectIdSet = new Set(filteredProjects.map((p) => p.id));

    const matchDate = (d: string) => {
      if (fromDate && d < fromDate) return false;
      if (toDate && d > toDate) return false;
      return true;
    };

    const filteredExpenses = allExpenses.filter(
      (e) => (!e.projectId || projectIdSet.has(e.projectId)) && matchDate(e.expenseDate) && isExpensePosted(e)
    );
    const filteredInvoices = allInvoices.filter(
      (inv) => projectIdSet.has(inv.projectId) && matchDate(inv.invoiceDate)
    );
    const filteredPayments = allPayments.filter(
      (p) => (!p.projectId || projectIdSet.has(p.projectId)) && matchDate(p.paymentDate)
    );
    const filteredCredits = allCredits.filter(
      (c) => (!c.projectId || projectIdSet.has(c.projectId)) && matchDate(c.creditDate)
    );
    const filteredOverheads = allOverheads.filter((o) => projectIdSet.has(o.projectId));

    const totalProjects = filteredProjects.length;
    const completedProjects = filteredProjects.filter((p) => ['Completed', 'Handover'].includes(p.status)).length;
    const runningProjects = filteredProjects.filter((p) => !['Completed', 'Handover', 'Archived'].includes(p.status)).length;

    const totalApprovedContractValue = filteredProjects.reduce((s, p) => s + Number(p.approvedContractValue), 0);
    const totalEstimatedCost = filteredProjects.reduce((s, p) => s + Number(p.estimatedBudget), 0);
    const totalActualExpenses = filteredExpenses.reduce((s, e) => s + Number(e.totalAmount), 0);
    const totalCreditsAmt = filteredCredits.reduce((s, c) => s + Number(c.amount), 0);
    const recognizedRevenue = Math.max(0, filteredInvoices.reduce((s, i) => s + Number(i.subtotal), 0) - totalCreditsAmt);
    const totalInvoiced = filteredInvoices.reduce((s, i) => s + Number(i.totalAmount), 0);
    const totalClientCollections = filteredPayments
      .filter((p) => p.paymentDirection === 'Inbound')
      .reduce((s, p) => s + Number(p.amount), 0);
    const outstandingClientPayments = Math.max(
      0,
      filteredInvoices.reduce((s, i) => s + (Number(i.totalAmount) - Number(i.paidAmount)), 0) - totalCreditsAmt
    );
    const supplierDues = Math.max(
      0,
      filteredExpenses.reduce((s, e) => s + (Number(e.totalAmount) - Number(e.paidAmount)), 0)
    );
    const allocatedOverheads = filteredOverheads.reduce((s, o) => s + Number(o.amount), 0);

    const grossProfit = recognizedRevenue - totalActualExpenses;
    const netProfit = grossProfit - allocatedOverheads;
    const profitMarginPct = recognizedRevenue > 0 ? Number(((netProfit / recognizedRevenue) * 100).toFixed(2)) : 0;
    const cashAndBankBalance = allBanks.reduce((s, b) => s + Number(b.currentBalance), 0);

    const monthlyMap = new Map<string, { month: string; income: number; expense: number; cashIn: number; cashOut: number }>();
    const ensureMonth = (ym: string) => {
      if (!monthlyMap.has(ym)) {
        monthlyMap.set(ym, { month: ym, income: 0, expense: 0, cashIn: 0, cashOut: 0 });
      }
      return monthlyMap.get(ym)!;
    };

    for (const inv of filteredInvoices) {
      const m = ensureMonth(inv.invoiceDate.slice(0, 7));
      m.income += Number(inv.subtotal);
    }
    for (const exp of filteredExpenses) {
      const m = ensureMonth(exp.expenseDate.slice(0, 7));
      m.expense += Number(exp.totalAmount);
      m.cashOut += Number(exp.paidAmount);
    }
    for (const p of filteredPayments) {
      const m = ensureMonth(p.paymentDate.slice(0, 7));
      if (p.paymentDirection === 'Inbound') m.cashIn += Number(p.amount);
      else m.cashOut += Number(p.amount);
    }

    const monthlySeries = Array.from(monthlyMap.values())
      .sort((a, b) => a.month.localeCompare(b.month))
      .map((r) => ({
        ...r,
        profit: Number((r.income - r.expense).toFixed(2)),
        netCashFlow: Number((r.cashIn - r.cashOut).toFixed(2)),
      }));

    const projectComparison = filteredProjects.map((p) => {
      const pExps = filteredExpenses.filter((e) => e.projectId === p.id);
      const pInvs = filteredInvoices.filter((i) => i.projectId === p.id);
      const pOvhs = filteredOverheads.filter((o) => o.projectId === p.id);
      const actualCost = pExps.reduce((s, e) => s + Number(e.totalAmount), 0);
      const rev = pInvs.reduce((s, i) => s + Number(i.subtotal), 0);
      const ovh = pOvhs.reduce((s, o) => s + Number(o.amount), 0);
      const prof = rev - actualCost - ovh;
      return {
        id: p.id,
        code: p.projectCode,
        name: p.name.length > 22 ? `${p.name.slice(0, 22)}...` : p.name,
        fullName: p.name,
        status: p.status,
        estimatedCost: Number(p.estimatedBudget),
        actualCost,
        contractValue: Number(p.approvedContractValue),
        recognizedRevenue: rev,
        netProfit: prof,
      };
    });

    const catMap = new Map<string, number>();
    for (const e of filteredExpenses) {
      catMap.set(e.categoryName, (catMap.get(e.categoryName) || 0) + Number(e.totalAmount));
    }
    const expenseByCategory = Array.from(catMap.entries()).map(([name, value]) => ({ name, value }));

    const paymentStatusBreakdown = [
      { name: 'Collected', value: totalClientCollections },
      { name: 'Outstanding', value: outstandingClientPayments },
    ];

    const statusMap = new Map<string, number>();
    for (const p of filteredProjects) {
      statusMap.set(p.status, (statusMap.get(p.status) || 0) + 1);
    }
    const projectStatusBreakdown = Array.from(statusMap.entries()).map(([name, count]) => ({ name, count }));

    const canSeeFinancials = hasPermission(u.permissions, 'dashboard.financial');

    res.json({
      canSeeFinancials,
      kpis: {
        totalProjects,
        runningProjects,
        completedProjects,
        totalApprovedContractValue: canSeeFinancials ? totalApprovedContractValue : null,
        totalEstimatedCost: canSeeFinancials ? totalEstimatedCost : null,
        totalActualExpenses: canSeeFinancials ? totalActualExpenses : null,
        recognizedRevenue: canSeeFinancials ? recognizedRevenue : null,
        totalInvoiced: canSeeFinancials ? totalInvoiced : null,
        totalClientCollections: canSeeFinancials ? totalClientCollections : null,
        outstandingClientPayments: canSeeFinancials ? outstandingClientPayments : null,
        supplierDues: canSeeFinancials ? supplierDues : null,
        grossProfit: canSeeFinancials ? grossProfit : null,
        netProfit: canSeeFinancials ? netProfit : null,
        profitMarginPct: canSeeFinancials ? profitMarginPct : null,
        cashAndBankBalance: canSeeFinancials ? cashAndBankBalance : null,
      },
      charts: {
        monthlySeries,
        projectComparison,
        expenseByCategory,
        paymentStatusBreakdown,
        projectStatusBreakdown,
      },
      filterOptions: {
        projects: allProjects.map((p) => ({ id: p.id, name: p.name, code: p.projectCode, type: p.projectType })),
        clients: allClients.map((c) => ({ id: c.id, name: c.name })),
      },
    });
  } catch (error) {
    console.error('Dashboard error:', error);
    res.status(500).json({ error: 'Failed to load dashboard metrics' });
  }
});

// Clients
financeRouter.get('/clients', requirePermission('projects.view'), async (req: AuthRequest, res) => {
  try {
    const rows = await ClientModel.find({ companyId: req.authUser!.companyId }).sort({ createdAt: -1 }).lean();
    res.json(normalizeDocs(rows));
  } catch {
    res.status(500).json({ error: 'Failed to load clients' });
  }
});

financeRouter.post('/clients', requirePermission('projects.edit'), async (req: AuthRequest, res) => {
  try {
    const u = req.authUser!;
    const name = String(req.body.name || '').trim();
    if (!name) return res.status(400).json({ error: 'Client name is required' });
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
  } catch {
    res.status(500).json({ error: 'Failed to create client' });
  }
});

// Suppliers & Contractors
financeRouter.get('/suppliers', requirePermission('materials.view'), async (req: AuthRequest, res) => {
  try {
    const u = req.authUser!;
    const [supRaw, expRaw] = await Promise.all([
      SupplierModel.find({ companyId: u.companyId }).sort({ code: 1 }).lean(),
      ExpenseModel.find({ companyId: u.companyId }).lean(),
    ]);
    const supRows = normalizeDocs<any>(supRaw);
    const expRows = normalizeDocs<any>(expRaw);
    const enriched = supRows.map((s) => {
      const sExps = expRows.filter((e) => e.supplierId === s.id && isExpensePosted(e));
      const billed = sExps.reduce((sum, e) => sum + Number(e.totalAmount), 0);
      const paid = sExps.reduce((sum, e) => sum + Number(e.paidAmount), 0);
      return { ...s, totalBilled: billed, totalPaid: paid, balanceDue: Math.max(0, Number(s.openingBalance) + billed - paid) };
    });
    res.json(enriched);
  } catch {
    res.status(500).json({ error: 'Failed to load suppliers' });
  }
});

financeRouter.post('/suppliers', requirePermission('materials.edit'), async (req: AuthRequest, res) => {
  try {
    const u = req.authUser!;
    const name = String(req.body.name || '').trim();
    if (!name) return res.status(400).json({ error: 'Supplier name is required' });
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
  } catch {
    res.status(500).json({ error: 'Failed to add supplier' });
  }
});

financeRouter.get('/contractors', requirePermission('projects.view'), async (req: AuthRequest, res) => {
  try {
    const u = req.authUser!;
    const [conRaw, expRaw] = await Promise.all([
      ContractorModel.find({ companyId: u.companyId }).sort({ code: 1 }).lean(),
      ExpenseModel.find({ companyId: u.companyId }).lean(),
    ]);
    const conRows = normalizeDocs<any>(conRaw);
    const expRows = normalizeDocs<any>(expRaw);
    const enriched = conRows.map((c) => {
      const cExps = expRows.filter((e) => e.contractorId === c.id && isExpensePosted(e));
      const billed = cExps.reduce((sum, e) => sum + Number(e.totalAmount), 0);
      const paid = cExps.reduce((sum, e) => sum + Number(e.paidAmount), 0);
      return { ...c, totalBilled: billed, totalPaid: paid, balanceDue: Math.max(0, Number(c.openingBalance) + billed - paid) };
    });
    res.json(enriched);
  } catch {
    res.status(500).json({ error: 'Failed to load contractors' });
  }
});

financeRouter.post('/contractors', requirePermission('projects.edit'), async (req: AuthRequest, res) => {
  try {
    const u = req.authUser!;
    const name = String(req.body.name || '').trim();
    if (!name) return res.status(400).json({ error: 'Contractor name is required' });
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
  } catch {
    res.status(500).json({ error: 'Failed to add contractor' });
  }
});

// Work Categories & Materials & Rates
financeRouter.get('/categories', requirePermission('materials.view'), async (req: AuthRequest, res) => {
  try {
    const rows = await MaterialCategoryModel.find({ companyId: req.authUser!.companyId })
      .sort({ groupName: 1, name: 1 })
      .lean();
    res.json(normalizeDocs(rows));
  } catch {
    res.status(500).json({ error: 'Failed to load work categories' });
  }
});

financeRouter.post('/categories', requirePermission('materials.edit'), async (req: AuthRequest, res) => {
  try {
    const u = req.authUser!;
    const created = await createDoc(MaterialCategoryModel, {
      companyId: u.companyId,
      code: String(req.body.code || `CAT-${Date.now().toString().slice(-4)}`),
      name: String(req.body.name || '').trim(),
      groupName: String(req.body.groupName || 'Furniture and Joinery'),
      defaultCalcMethod: String(req.body.defaultCalcMethod || 'face_area'),
      defaultUnit: String(req.body.defaultUnit || 'SFT'),
      description: String(req.body.description || ''),
    });
    res.status(201).json(created);
  } catch {
    res.status(500).json({ error: 'Failed to add category' });
  }
});

financeRouter.get('/materials', requirePermission('materials.view'), async (req: AuthRequest, res) => {
  try {
    const u = req.authUser!;
    const [matRaw, rateRaw, histRaw, supRaw] = await Promise.all([
      MaterialModel.find({ companyId: u.companyId }).sort({ code: 1 }).lean(),
      MaterialRateModel.find({ companyId: u.companyId }).lean(),
      RateHistoryModel.find({ companyId: u.companyId }).sort({ changedAt: -1 }).lean(),
      SupplierModel.find({ companyId: u.companyId }).lean(),
    ]);

    const matRows = normalizeDocs<any>(matRaw);
    const rateRows = normalizeDocs<any>(rateRaw);
    const histRows = normalizeDocs<any>(histRaw);
    const supRows = normalizeDocs<any>(supRaw);

    const supMap = new Map(supRows.map((s) => [s.id, s.name]));
    const enriched = matRows.map((m) => {
      const mRates = rateRows
        .filter((r) => r.materialId === m.id)
        .map((r) => ({ ...r, supplierName: r.supplierId ? supMap.get(r.supplierId) || 'Primary' : 'Standard' }));
      const preferred = mRates.find((r) => r.isPreferred) || mRates[0];
      const history = histRows.filter((h) => h.materialId === m.id);
      return { ...m, preferredRate: preferred || null, rates: mRates, history };
    });

    res.json(enriched);
  } catch {
    res.status(500).json({ error: 'Failed to load material library' });
  }
});

financeRouter.post('/materials', requirePermission('materials.edit'), async (req: AuthRequest, res) => {
  try {
    const u = req.authUser!;
    const count = await MaterialModel.countDocuments({ companyId: u.companyId });
    const code = req.body.code || `MAT-${String(count + 1).padStart(3, '0')}`;

    const created = await createDoc<any>(MaterialModel, {
      companyId: u.companyId,
      code,
      name: String(req.body.name || '').trim(),
      categoryName: String(req.body.categoryName || 'Plywood & Boards'),
      brand: String(req.body.brand || ''),
      origin: String(req.body.origin || 'Bangladesh'),
      grade: String(req.body.grade || 'Standard'),
      thickness: String(req.body.thickness || ''),
      specification: String(req.body.specification || ''),
      unit: String(req.body.unit || 'SFT'),
    });

    if (req.body.purchaseRate !== undefined) {
      await createDoc(MaterialRateModel, {
        companyId: u.companyId,
        materialId: created.id,
        supplierId: req.body.supplierId || null,
        purchaseRate: String(req.body.purchaseRate || 0),
        labourRate: String(req.body.labourRate || 0),
        installationRate: String(req.body.installationRate || 0),
        transportCost: String(req.body.transportCost || 0),
        recommendedSellingRate: String(req.body.recommendedSellingRate || 0),
        minSellingRate: String(req.body.minSellingRate || 0),
        markupPct: String(req.body.markupPct || 25),
        effectiveDate: new Date().toISOString().slice(0, 10),
        isPreferred: true,
      });
    }

    res.status(201).json(created);
  } catch {
    res.status(500).json({ error: 'Failed to create material' });
  }
});

financeRouter.post('/materials/:id/rate', requirePermission('materials.edit'), async (req: AuthRequest, res) => {
  try {
    const u = req.authUser!;
    const materialId = req.params.id;
    const existingRate = normalizeDoc<any>(
      await MaterialRateModel.findOne({ materialId, companyId: u.companyId }).lean()
    );

    const prevPurchase = existingRate?.purchaseRate || '0';
    const prevSelling = existingRate?.recommendedSellingRate || '0';

    if (existingRate) {
      await MaterialRateModel.updateOne(
        { _id: existingRate.id },
        {
          $set: {
            purchaseRate: String(req.body.purchaseRate ?? existingRate.purchaseRate),
            labourRate: String(req.body.labourRate ?? existingRate.labourRate),
            installationRate: String(req.body.installationRate ?? existingRate.installationRate ?? 0),
            transportCost: String(req.body.transportCost ?? existingRate.transportCost ?? 0),
            recommendedSellingRate: String(req.body.recommendedSellingRate ?? existingRate.recommendedSellingRate),
            minSellingRate: String(req.body.minSellingRate ?? existingRate.minSellingRate),
            markupPct: String(req.body.markupPct ?? existingRate.markupPct ?? 25),
            effectiveDate: new Date().toISOString().slice(0, 10),
            updatedAt: new Date(),
          },
        }
      );
    } else {
      await createDoc(MaterialRateModel, {
        companyId: u.companyId,
        materialId,
        supplierId: req.body.supplierId || null,
        purchaseRate: String(req.body.purchaseRate || 0),
        labourRate: String(req.body.labourRate || 0),
        installationRate: String(req.body.installationRate || 0),
        transportCost: String(req.body.transportCost || 0),
        recommendedSellingRate: String(req.body.recommendedSellingRate || 0),
        minSellingRate: String(req.body.minSellingRate || 0),
        markupPct: String(req.body.markupPct || 25),
        effectiveDate: new Date().toISOString().slice(0, 10),
        isPreferred: true,
      });
    }

    await createDoc(RateHistoryModel, {
      companyId: u.companyId,
      materialId,
      previousPurchaseRate: prevPurchase,
      newPurchaseRate: String(req.body.purchaseRate ?? prevPurchase),
      previousSellingRate: prevSelling,
      newSellingRate: String(req.body.recommendedSellingRate ?? prevSelling),
      changedBy: u.fullName,
      reason: String(req.body.reason || 'Supplier market rate update'),
    });

    res.json({ ok: true });
  } catch {
    res.status(500).json({ error: 'Failed to update material rate' });
  }
});

// Quotations
financeRouter.get('/quotations', requirePermission('quotations.view'), async (req: AuthRequest, res) => {
  try {
    const u = req.authUser!;
    const [qtnRaw, projRaw, cliRaw, itemRaw] = await Promise.all([
      QuotationModel.find({ companyId: u.companyId }).sort({ createdAt: -1 }).lean(),
      ProjectModel.find({ companyId: u.companyId }).lean(),
      ClientModel.find({ companyId: u.companyId }).lean(),
      QuotationItemModel.find({ companyId: u.companyId }).sort({ sortOrder: 1 }).lean(),
    ]);

    const projMap = new Map(normalizeDocs<any>(projRaw).map((p) => [p.id, p]));
    const cliMap = new Map(normalizeDocs<any>(cliRaw).map((c) => [c.id, c]));
    const allItems = normalizeDocs<any>(itemRaw);
    const canExposeCost = hasPermission(u.permissions, 'quotations.expose_cost');

    const enriched = normalizeDocs<any>(qtnRaw)
      .map((q) => {
        const proj = projMap.get(q.projectId);
        if (!proj) return null;
        const cli = q.clientId ? cliMap.get(q.clientId) : null;
        return {
          id: q.id,
          projectId: q.projectId,
          projectName: proj.name,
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
  } catch (error) {
    console.error('List quotations error:', error);
    res.status(500).json({ error: 'Failed to load quotations' });
  }
});

financeRouter.post('/quotations', requirePermission('quotations.edit'), async (req: AuthRequest, res) => {
  try {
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
      return res.status(400).json({ error: 'Project and BOQ version are required to generate a quotation' });
    }

    const proj = normalizeDoc<any>(await ProjectModel.findOne({ _id: projectId, companyId: u.companyId }).lean());
    if (!proj) return res.status(404).json({ error: 'Project not found' });

    const bItems = normalizeDocs<any>(
      await BoqItemModel.find({ boqVersionId, companyId: u.companyId }).sort({ sortOrder: 1 }).lean()
    );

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

    const existingCount = await QuotationModel.countDocuments({ companyId: u.companyId });
    const qNumber = `QTN-2026-${String(existingCount + 1).padStart(3, '0')}`;
    const today = new Date().toISOString().slice(0, 10);
    const validUntil = new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10);

    const canExpose = hasPermission(u.permissions, 'quotations.expose_cost') && Boolean(exposeInternalCost);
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
  } catch (error) {
    console.error('Create quotation error:', error);
    res.status(500).json({ error: 'Failed to generate quotation' });
  }
});

const QUOTATION_TRANSITIONS: Record<string, string[]> = {
  Draft: ['Issued'],
  Issued: ['Accepted', 'Rejected', 'Expired'],
  Submitted: ['Accepted', 'Rejected', 'Expired'],
  Rejected: ['Draft'],
};

financeRouter.patch('/quotations/:id/status', requirePermission('quotations.edit'), async (req: AuthRequest, res) => {
  try {
    const u = req.authUser!;
    const nextStatus = String(req.body.status || '').trim();
    const qtn = normalizeDoc<any>(await QuotationModel.findOne({ _id: req.params.id, companyId: u.companyId }).lean());
    if (!qtn) return res.status(404).json({ error: 'Quotation not found' });

    if (qtn.status === 'Accepted' || qtn.status === 'Superseded') {
      return res.status(409).json({
        error: `Quotation ${qtn.quotationNumber} is ${qtn.status} and cannot change status.`,
      });
    }

    const allowed = QUOTATION_TRANSITIONS[qtn.status] || [];
    if (!allowed.includes(nextStatus)) {
      return res.status(400).json({
        error: `Invalid quotation status transition from "${qtn.status}" to "${nextStatus}".`,
      });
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
  } catch (error) {
    console.error('Quotation status error:', error);
    res.status(500).json({ error: 'Failed to update quotation status' });
  }
});

financeRouter.post('/quotations/:id/revise', requirePermission('quotations.edit'), async (req: AuthRequest, res) => {
  try {
    const u = req.authUser!;
    const orig = normalizeDoc<any>(await QuotationModel.findOne({ _id: req.params.id, companyId: u.companyId }).lean());
    if (!orig) return res.status(404).json({ error: 'Quotation not found' });
    if (orig.status === 'Accepted') {
      return res.status(409).json({
        error: 'Accepted quotations are contractually locked. Create a Variation Order instead.',
      });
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
  } catch (error) {
    console.error('Revise quotation error:', error);
    res.status(500).json({ error: 'Failed to revise quotation' });
  }
});

// Expenses & Workflow + Atomic Journal Posting
financeRouter.get('/expenses', requirePermission('expenses.view'), async (req: AuthRequest, res) => {
  try {
    const u = req.authUser!;
    const [expRaw, projRaw, supRaw, conRaw] = await Promise.all([
      ExpenseModel.find({ companyId: u.companyId }).sort({ expenseDate: -1, createdAt: -1 }).lean(),
      ProjectModel.find({ companyId: u.companyId }).lean(),
      SupplierModel.find({ companyId: u.companyId }).lean(),
      ContractorModel.find({ companyId: u.companyId }).lean(),
    ]);

    const projMap = new Map(normalizeDocs<any>(projRaw).map((p) => [p.id, p]));
    const supMap = new Map(normalizeDocs<any>(supRaw).map((s) => [s.id, s]));
    const conMap = new Map(normalizeDocs<any>(conRaw).map((c) => [c.id, c]));

    const rows = normalizeDocs<any>(expRaw).map((e) => ({
      id: e.id,
      projectId: e.projectId,
      projectName: e.projectId ? projMap.get(e.projectId)?.name ?? null : null,
      categoryName: e.categoryName,
      supplierId: e.supplierId,
      supplierName: e.supplierId ? supMap.get(e.supplierId)?.name ?? null : null,
      contractorId: e.contractorId,
      contractorName: e.contractorId ? conMap.get(e.contractorId)?.name ?? null : null,
      expenseCode: e.expenseCode,
      voucherNumber: e.voucherNumber,
      invoiceNumber: e.invoiceNumber,
      expenseDate: e.expenseDate,
      description: e.description,
      amount: e.amount,
      vatAmount: e.vatAmount,
      totalAmount: e.totalAmount,
      paidAmount: e.paidAmount,
      paymentMethod: e.paymentMethod,
      paymentStatus: e.paymentStatus,
      approvalStatus: e.approvalStatus,
      postingStatus: e.postingStatus,
      isCreditPurchase: e.isCreditPurchase,
      remarks: e.remarks,
      createdAt: e.createdAt,
    }));

    res.json(rows);
  } catch {
    res.status(500).json({ error: 'Failed to load expenses' });
  }
});

financeRouter.post('/expenses', requirePermission('expenses.create'), async (req: AuthRequest, res) => {
  try {
    const u = req.authUser!;
    const {
      projectId,
      categoryName = 'Material Purchase',
      supplierId,
      contractorId,
      invoiceNumber = '',
      expenseDate,
      description,
      amount,
      vatAmount = 0,
      paymentMethod = 'Bank Transfer',
      isCreditPurchase = false,
      remarks = '',
    } = req.body;

    if (!description || !amount || Number(amount) <= 0) {
      return res.status(400).json({ error: 'Description and positive amount are required' });
    }

    if (invoiceNumber && supplierId) {
      const dup = await ExpenseModel.findOne({
        companyId: u.companyId,
        supplierId,
        invoiceNumber: invoiceNumber.trim(),
      }).lean();
      if (dup) {
        return res.status(409).json({
          error: `Duplicate invoice "${invoiceNumber}" detected for this supplier. Financial double-posting blocked.`,
        });
      }
    }

    let budgetWarning: string | null = null;
    if (projectId) {
      const proj = normalizeDoc<any>(await ProjectModel.findOne({ _id: projectId, companyId: u.companyId }).lean());
      if (!proj) return res.status(404).json({ error: 'Project not found' });
      const projExps = normalizeDocs<any>(await ExpenseModel.find({ projectId, companyId: u.companyId }).lean());
      const currentTotal = projExps.reduce((s, e) => s + Number(e.totalAmount), 0);
      const newTotal = currentTotal + Number(amount) + Number(vatAmount);
      if (Number(proj.estimatedBudget) > 0 && newTotal > Number(proj.estimatedBudget)) {
        budgetWarning = `Budget Alert: Project cumulative expenses (${newTotal.toFixed(2)}) exceed estimated budget (${Number(proj.estimatedBudget).toFixed(2)}).`;
      }
    }

    const existingCount = await ExpenseModel.countDocuments({ companyId: u.companyId });
    const expenseCode = `EXP-2026-${String(existingCount + 101).padStart(3, '0')}`;
    const totalAmt = new Decimal(amount).plus(vatAmount || 0);

    const created = await createDoc<any>(ExpenseModel, {
      companyId: u.companyId,
      projectId: projectId || null,
      categoryName,
      supplierId: supplierId || null,
      contractorId: contractorId || null,
      expenseCode,
      invoiceNumber: String(invoiceNumber).trim(),
      expenseDate: expenseDate || new Date().toISOString().slice(0, 10),
      description: String(description).trim(),
      amount: new Decimal(amount).toFixed(4),
      vatAmount: new Decimal(vatAmount || 0).toFixed(4),
      totalAmount: totalAmt.toFixed(4),
      paidAmount: '0',
      paymentMethod: isCreditPurchase ? 'Supplier Credit' : paymentMethod,
      paymentStatus: 'Unpaid',
      approvalStatus: 'Submitted',
      isCreditPurchase: Boolean(isCreditPurchase),
      remarks,
      enteredBy: u.userId,
    });

    await createDoc(ExpenseApprovalModel, {
      companyId: u.companyId,
      expenseId: created.id,
      action: 'Submitted',
      actorId: u.userId,
      actorName: u.fullName,
      comments: budgetWarning || 'Submitted for approval',
    });

    res.status(201).json({ expense: created, budgetWarning });
  } catch (error) {
    console.error('Create expense error:', error);
    res.status(500).json({ error: 'Failed to record expense' });
  }
});

// Transition expense workflow & post double-entry journal
financeRouter.patch('/expenses/:id/workflow', requirePermission('expenses.approve'), async (req: AuthRequest, res) => {
  try {
    const u = req.authUser!;
    const { action, comments = '' } = req.body;
    return await runWithIdempotency(req, res, u.companyId, `PATCH /expenses/${req.params.id}/workflow:${action}`, async () => {
      const exp = normalizeDoc<any>(await ExpenseModel.findOne({ _id: req.params.id, companyId: u.companyId }).lean());
      if (!exp) return { status: 404, body: { error: 'Expense not found' } };

      const alreadyPosted = isExpensePosted(exp);
      if (action === 'Post' && alreadyPosted) {
        return { status: 409, body: { error: 'Expense has already been posted to the general ledger.' } };
      }
      if ((action === 'Post' || action === 'Pay') && exp.approvalStatus === 'Rejected') {
        return { status: 409, body: { error: 'Rejected expenses cannot be posted or paid.' } };
      }
      if (action === 'Pay' && exp.paymentStatus === 'Paid') {
        return { status: 409, body: { error: 'Expense has already been marked paid.' } };
      }
      if (action === 'Post' || action === 'Pay') {
        await assertOpenFiscalPeriod(u.companyId, exp.expenseDate);
      }

      const updated = await runInTransaction(async (session) => {
        const opt = sessionOpt(session);

        if (action === 'Approve') {
          const resExp = normalizeDoc<any>(
            await ExpenseModel.findOneAndUpdate(
              { _id: exp.id, companyId: u.companyId },
              { $set: { approvalStatus: 'Approved', approvedBy: u.userId, updatedAt: new Date() } },
              { new: true, ...opt }
            ).lean()
          );
          await createDoc(
            ExpenseApprovalModel,
            {
              companyId: u.companyId,
              expenseId: exp.id,
              action: 'Approved',
              actorId: u.userId,
              actorName: u.fullName,
              comments: String(comments || ''),
            },
            session
          );
          return resExp;
        }

        if (action === 'Reject') {
          if (alreadyPosted) {
            throw new HttpError(409, 'Posted expenses cannot be rejected; issue a journal reversal instead.');
          }
          const resExp = normalizeDoc<any>(
            await ExpenseModel.findOneAndUpdate(
              { _id: exp.id, companyId: u.companyId },
              { $set: { approvalStatus: 'Rejected', updatedAt: new Date() } },
              { new: true, ...opt }
            ).lean()
          );
          await createDoc(
            ExpenseApprovalModel,
            {
              companyId: u.companyId,
              expenseId: exp.id,
              action: 'Rejected',
              actorId: u.userId,
              actorName: u.fullName,
              comments: String(comments || 'Rejected during review'),
            },
            session
          );
          return resExp;
        }

        if (action === 'Post' || action === 'Pay') {
          const coaRows = normalizeDocs<any>(await ChartOfAccountModel.find({ companyId: u.companyId }, null, opt).lean());
          const byCode = Object.fromEntries(coaRows.map((c) => [c.code, c]));

          let debitCode = '5010';
          if (exp.categoryName.includes('Labour') || exp.categoryName.includes('Carpenter')) debitCode = '5020';
          else if (exp.categoryName.includes('Electrical') || exp.categoryName.includes('Plumbing') || exp.categoryName.includes('Civil'))
            debitCode = '5030';
          else if (exp.categoryName.includes('Overhead')) debitCode = '6010';

          let payChannelCode = '1020';
          if (exp.paymentMethod === 'Cash') payChannelCode = '1010';
          else if (exp.paymentMethod === 'bKash') payChannelCode = '1030';
          else if (exp.paymentMethod === 'Nagad') payChannelCode = '1035';

          const payableCode = exp.contractorId ? '2020' : '2010';
          const totalAmt = Number(exp.totalAmount);
          const remainingAmt = Math.max(0, totalAmt - Number(exp.paidAmount || 0));

          if (action === 'Pay' && alreadyPosted) {
            const apAcc = byCode[payableCode] || coaRows[0];
            const bankAcc = byCode[payChannelCode] || coaRows[1];
            const voucherNum = `PV-${Date.now().toString().slice(-6)}`;

            const je = await createDoc<any>(
              JournalEntryModel,
              {
                companyId: u.companyId,
                projectId: exp.projectId,
                voucherNumber: voucherNum,
                voucherType: 'Payment',
                entryDate: new Date().toISOString().slice(0, 10),
                description: `Bill settlement ${exp.expenseCode}: ${exp.description}`,
                referenceType: 'ExpenseSettlement',
                referenceId: exp.id,
                totalDebit: remainingAmt.toFixed(4),
                totalCredit: remainingAmt.toFixed(4),
                status: 'Posted',
                postedBy: u.userId,
              },
              session
            );

            await insertManyDocs(
              JournalEntryLineModel,
              [
                {
                  companyId: u.companyId,
                  journalEntryId: je.id,
                  accountId: apAcc.id,
                  projectId: exp.projectId,
                  description: `Clear payable ${exp.expenseCode}`,
                  debit: remainingAmt.toFixed(4),
                  credit: '0',
                },
                {
                  companyId: u.companyId,
                  journalEntryId: je.id,
                  accountId: bankAcc.id,
                  projectId: exp.projectId,
                  description: `Settled via ${exp.paymentMethod}`,
                  debit: '0',
                  credit: remainingAmt.toFixed(4),
                },
              ],
              session
            );

            const bank = normalizeDoc<any>(
              await BankAccountModel.findOne({ companyId: u.companyId, accountCode: payChannelCode }, null, opt).lean()
            );
            if (bank) {
              await BankAccountModel.updateOne(
                { _id: bank.id },
                { $set: { currentBalance: (Number(bank.currentBalance) - remainingAmt).toFixed(4) } },
                opt
              );
            }

            const resExp = normalizeDoc<any>(
              await ExpenseModel.findOneAndUpdate(
                { _id: exp.id, companyId: u.companyId },
                {
                  $set: {
                    paymentStatus: 'Paid',
                    paidAmount: totalAmt.toFixed(4),
                    updatedAt: new Date(),
                  },
                },
                { new: true, ...opt }
              ).lean()
            );
            return resExp;
          }

          const creditCode = exp.isCreditPurchase && action === 'Post' ? payableCode : payChannelCode;
          const debitAcc = byCode[debitCode] || coaRows[0];
          const creditAcc = byCode[creditCode] || coaRows[1];
          const voucherNum = `PV-${Date.now().toString().slice(-6)}`;

          const je = await createDoc<any>(
            JournalEntryModel,
            {
              companyId: u.companyId,
              projectId: exp.projectId,
              voucherNumber: voucherNum,
              voucherType: 'Payment',
              entryDate: exp.expenseDate,
              description: `${exp.expenseCode}: ${exp.description}`,
              referenceType: 'Expense',
              referenceId: exp.id,
              totalDebit: totalAmt.toFixed(4),
              totalCredit: totalAmt.toFixed(4),
              status: 'Posted',
              postedBy: u.userId,
            },
            session
          );

          await insertManyDocs(
            JournalEntryLineModel,
            [
              {
                companyId: u.companyId,
                journalEntryId: je.id,
                accountId: debitAcc.id,
                projectId: exp.projectId,
                description: exp.description,
                debit: totalAmt.toFixed(4),
                credit: '0',
              },
              {
                companyId: u.companyId,
                journalEntryId: je.id,
                accountId: creditAcc.id,
                projectId: exp.projectId,
                description: exp.isCreditPurchase && action === 'Post' ? 'Credited to Payable' : `Paid via ${exp.paymentMethod}`,
                debit: '0',
                credit: totalAmt.toFixed(4),
              },
            ],
            session
          );

          const isPaidNow = !exp.isCreditPurchase || action === 'Pay';
          if (isPaidNow) {
            const bank = normalizeDoc<any>(
              await BankAccountModel.findOne({ companyId: u.companyId, accountCode: creditCode }, null, opt).lean()
            );
            if (bank) {
              await BankAccountModel.updateOne(
                { _id: bank.id },
                { $set: { currentBalance: (Number(bank.currentBalance) - totalAmt).toFixed(4) } },
                opt
              );
            }
          }

          const resExp = normalizeDoc<any>(
            await ExpenseModel.findOneAndUpdate(
              { _id: exp.id, companyId: u.companyId },
              {
                $set: {
                  voucherNumber: voucherNum,
                  approvalStatus: 'Approved',
                  postingStatus: 'Posted',
                  paymentStatus: isPaidNow ? 'Paid' : 'Unpaid',
                  paidAmount: isPaidNow ? totalAmt.toFixed(4) : '0',
                  approvedBy: u.userId,
                  postedAt: new Date(),
                  updatedAt: new Date(),
                },
              },
              { new: true, ...opt }
            ).lean()
          );

          await createDoc(
            ExpenseApprovalModel,
            {
              companyId: u.companyId,
              expenseId: exp.id,
              action: 'Posted',
              actorId: u.userId,
              actorName: u.fullName,
              comments: `Posted to GL (${voucherNum})`,
            },
            session
          );

          await createDoc(
            ActivityHistoryModel,
            {
              companyId: u.companyId,
              projectId: exp.projectId,
              userId: u.userId,
              userName: u.fullName,
              actionType: 'EXPENSE_POSTED',
              title: `Posted ${exp.expenseCode} (${voucherNum})`,
              details: `BDT ${totalAmt.toLocaleString()} — ${exp.description}`,
            },
            session
          );

          return resExp;
        }

        return exp;
      });

      return { status: 200, body: updated };
    });
  } catch (error: any) {
    if (error instanceof HttpError) return res.status(error.status).json({ error: error.message });
    console.error('Expense workflow error:', error);
    res.status(500).json({ error: 'Failed to update expense status' });
  }
});

// Invoices & Payments
financeRouter.get('/invoices', requirePermission('invoices.view'), async (req: AuthRequest, res) => {
  try {
    const u = req.authUser!;
    const [invRaw, projRaw, cliRaw] = await Promise.all([
      InvoiceModel.find({ companyId: u.companyId }).sort({ invoiceDate: -1 }).lean(),
      ProjectModel.find({ companyId: u.companyId }).lean(),
      ClientModel.find({ companyId: u.companyId }).lean(),
    ]);
    const projMap = new Map(normalizeDocs<any>(projRaw).map((p) => [p.id, p]));
    const cliMap = new Map(normalizeDocs<any>(cliRaw).map((c) => [c.id, c]));

    const rows = normalizeDocs<any>(invRaw)
      .map((i) => {
        const proj = projMap.get(i.projectId);
        if (!proj) return null;
        return {
          id: i.id,
          projectId: i.projectId,
          projectName: proj.name,
          clientId: i.clientId,
          clientName: i.clientId ? cliMap.get(i.clientId)?.name ?? null : null,
          invoiceNumber: i.invoiceNumber,
          invoiceType: i.invoiceType,
          invoiceDate: i.invoiceDate,
          dueDate: i.dueDate,
          subtotal: i.subtotal,
          taxAmount: i.taxAmount,
          retentionAmount: i.retentionAmount,
          totalAmount: i.totalAmount,
          paidAmount: i.paidAmount,
          status: i.status,
          notes: i.notes,
        };
      })
      .filter(Boolean);

    res.json(rows);
  } catch {
    res.status(500).json({ error: 'Failed to load invoices' });
  }
});

financeRouter.post('/invoices', requirePermission('invoices.manage'), async (req: AuthRequest, res) => {
  try {
    const u = req.authUser!;
    const { projectId, invoiceType = 'Progress Payment', invoiceDate, dueDate, subtotal, taxRate = 7.5, retentionAmount = 0, notes = '' } = req.body;
    if (!projectId || !subtotal || Number(subtotal) <= 0) {
      return res.status(400).json({ error: 'Project and positive subtotal are required' });
    }
    const resolvedDate = invoiceDate || new Date().toISOString().slice(0, 10);
    await assertOpenFiscalPeriod(u.companyId, resolvedDate);

    return await runWithIdempotency(req, res, u.companyId, 'POST /invoices', async () => {
      const proj = normalizeDoc<any>(await ProjectModel.findOne({ _id: projectId, companyId: u.companyId }).lean());
      if (!proj) return { status: 404, body: { error: 'Project not found' } };

      const sub = new Decimal(subtotal);
      const tax = sub.times(new Decimal(taxRate || 0)).div(100).toDecimalPlaces(2);
      const ret = new Decimal(retentionAmount || 0);
      const total = sub.plus(tax).minus(ret).toDecimalPlaces(2);

      const existingCount = await InvoiceModel.countDocuments({ companyId: u.companyId });
      const invNum = `INV-2026-${String(existingCount + 11).padStart(3, '0')}`;

      const created = await runInTransaction(async (session) => {
        const opt = sessionOpt(session);
        const inv = await createDoc<any>(
          InvoiceModel,
          {
            companyId: u.companyId,
            projectId,
            clientId: proj.clientId,
            invoiceNumber: invNum,
            invoiceType,
            invoiceDate: resolvedDate,
            dueDate: dueDate || new Date(Date.now() + 14 * 86400000).toISOString().slice(0, 10),
            subtotal: sub.toFixed(4),
            taxAmount: tax.toFixed(4),
            retentionAmount: ret.toFixed(4),
            totalAmount: total.toFixed(4),
            paidAmount: '0',
            status: 'Issued',
            notes,
            createdBy: u.userId,
          },
          session
        );

        await createDoc(
          InvoiceItemModel,
          {
            companyId: u.companyId,
            invoiceId: inv.id,
            description: `${proj.name} — ${invoiceType}`,
            quantity: '1',
            unitRate: sub.toFixed(4),
            amount: sub.toFixed(4),
          },
          session
        );

        const coaRows = normalizeDocs<any>(await ChartOfAccountModel.find({ companyId: u.companyId }, null, opt).lean());
        const byCode = Object.fromEntries(coaRows.map((c) => [c.code, c]));
        const arAcc = byCode['1100'];
        const revAcc = byCode['4010'];
        const vatAcc = byCode['2200'];

        if (arAcc && revAcc) {
          const je = await createDoc<any>(
            JournalEntryModel,
            {
              companyId: u.companyId,
              projectId,
              voucherNumber: `JV-${invNum}`,
              voucherType: 'Journal',
              entryDate: inv.invoiceDate,
              description: `Issued ${invNum} (${invoiceType})`,
              referenceType: 'Invoice',
              referenceId: inv.id,
              totalDebit: total.toFixed(4),
              totalCredit: total.toFixed(4),
              status: 'Posted',
              postedBy: u.userId,
            },
            session
          );

          const lines: Array<Record<string, any>> = [
            {
              companyId: u.companyId,
              journalEntryId: je.id,
              accountId: arAcc.id,
              projectId,
              description: `Client receivable — ${invNum}`,
              debit: total.toFixed(4),
              credit: '0',
            },
            {
              companyId: u.companyId,
              journalEntryId: je.id,
              accountId: revAcc.id,
              projectId,
              description: `Recognized revenue — ${invNum}`,
              debit: '0',
              credit: sub.minus(ret).toFixed(4),
            },
          ];
          if (tax.gt(0) && vatAcc) {
            lines.push({
              companyId: u.companyId,
              journalEntryId: je.id,
              accountId: vatAcc.id,
              projectId,
              description: `Output VAT — ${invNum}`,
              debit: '0',
              credit: tax.toFixed(4),
            });
          }
          await insertManyDocs(JournalEntryLineModel, lines, session);
        }

        return inv;
      });

      return { status: 201, body: created };
    });
  } catch (error: any) {
    if (error instanceof HttpError) return res.status(error.status).json({ error: error.message });
    console.error('Create invoice error:', error);
    res.status(500).json({ error: 'Failed to create invoice' });
  }
});

// Credit Notes
financeRouter.get('/credit-notes', requirePermission('invoices.view'), async (req: AuthRequest, res) => {
  try {
    const u = req.authUser!;
    const [cnRaw, projRaw, cliRaw, invRaw] = await Promise.all([
      CreditNoteModel.find({ companyId: u.companyId }).sort({ creditDate: -1, createdAt: -1 }).lean(),
      ProjectModel.find({ companyId: u.companyId }).lean(),
      ClientModel.find({ companyId: u.companyId }).lean(),
      InvoiceModel.find({ companyId: u.companyId }).lean(),
    ]);
    const projMap = new Map(normalizeDocs<any>(projRaw).map((p) => [p.id, p]));
    const cliMap = new Map(normalizeDocs<any>(cliRaw).map((c) => [c.id, c]));
    const invMap = new Map(normalizeDocs<any>(invRaw).map((i) => [i.id, i]));

    const rows = normalizeDocs<any>(cnRaw).map((cn) => ({
      id: cn.id,
      projectId: cn.projectId,
      projectName: cn.projectId ? projMap.get(cn.projectId)?.name ?? null : null,
      clientId: cn.clientId,
      clientName: cn.clientId ? cliMap.get(cn.clientId)?.name ?? null : null,
      invoiceId: cn.invoiceId,
      invoiceNumber: cn.invoiceId ? invMap.get(cn.invoiceId)?.invoiceNumber ?? null : null,
      creditNoteNumber: cn.creditNoteNumber,
      creditDate: cn.creditDate,
      amount: cn.amount,
      reason: cn.reason,
      status: cn.status,
    }));
    res.json(rows);
  } catch {
    res.status(500).json({ error: 'Failed to load credit notes' });
  }
});

financeRouter.post('/credit-notes', requirePermission('invoices.manage'), async (req: AuthRequest, res) => {
  try {
    const u = req.authUser!;
    const { invoiceId, projectId, creditDate, amount, reason = 'Scope reduction / client credit' } = req.body;
    const amt = Number(amount);
    if (!amt || amt <= 0) return res.status(400).json({ error: 'Positive credit note amount is required' });
    const resolvedDate = creditDate || new Date().toISOString().slice(0, 10);
    await assertOpenFiscalPeriod(u.companyId, resolvedDate);

    return await runWithIdempotency(req, res, u.companyId, 'POST /credit-notes', async () => {
      let targetProjectId = projectId || null;
      let targetClientId: string | null = null;
      let targetInvoice: any = null;

      if (invoiceId) {
        const inv = normalizeDoc<any>(await InvoiceModel.findOne({ _id: invoiceId, companyId: u.companyId }).lean());
        if (!inv) return { status: 404, body: { error: 'Referenced invoice not found' } };
        targetInvoice = inv;
        targetProjectId = inv.projectId;
        targetClientId = inv.clientId;
        if (amt > Number(inv.totalAmount) + 0.01) {
          return { status: 400, body: { error: 'Credit note amount exceeds invoice total.' } };
        }
      } else if (targetProjectId) {
        const proj = normalizeDoc<any>(
          await ProjectModel.findOne({ _id: targetProjectId, companyId: u.companyId }).lean()
        );
        if (!proj) return { status: 404, body: { error: 'Project not found' } };
        targetClientId = proj.clientId;
      }

      const existingCount = await CreditNoteModel.countDocuments({ companyId: u.companyId });
      const cnNumber = `CN-2026-${String(existingCount + 1).padStart(3, '0')}`;

      const created = await runInTransaction(async (session) => {
        const opt = sessionOpt(session);
        const cn = await createDoc<any>(
          CreditNoteModel,
          {
            companyId: u.companyId,
            projectId: targetProjectId,
            clientId: targetClientId,
            invoiceId: targetInvoice?.id || null,
            creditNoteNumber: cnNumber,
            creditDate: resolvedDate,
            amount: new Decimal(amt).toFixed(4),
            reason: String(reason).trim(),
            status: 'Applied',
            createdBy: u.userId,
          },
          session
        );

        const coaRows = normalizeDocs<any>(await ChartOfAccountModel.find({ companyId: u.companyId }, null, opt).lean());
        const byCode = Object.fromEntries(coaRows.map((c) => [c.code, c]));
        const revAcc = byCode['4010'] || coaRows[0];
        const arAcc = byCode['1100'] || coaRows[1];

        if (revAcc && arAcc) {
          const je = await createDoc<any>(
            JournalEntryModel,
            {
              companyId: u.companyId,
              projectId: targetProjectId,
              voucherNumber: `JV-${cnNumber}`,
              voucherType: 'Journal',
              entryDate: resolvedDate,
              description: `Credit Note ${cnNumber}: ${reason}`,
              referenceType: 'CreditNote',
              referenceId: cn.id,
              totalDebit: new Decimal(amt).toFixed(4),
              totalCredit: new Decimal(amt).toFixed(4),
              status: 'Posted',
              postedBy: u.userId,
            },
            session
          );

          await insertManyDocs(
            JournalEntryLineModel,
            [
              {
                companyId: u.companyId,
                journalEntryId: je.id,
                accountId: revAcc.id,
                projectId: targetProjectId,
                description: `Revenue reversal — ${cnNumber}`,
                debit: new Decimal(amt).toFixed(4),
                credit: '0',
              },
              {
                companyId: u.companyId,
                journalEntryId: je.id,
                accountId: arAcc.id,
                projectId: targetProjectId,
                description: `AR credit — ${cnNumber}`,
                debit: '0',
                credit: new Decimal(amt).toFixed(4),
              },
            ],
            session
          );
        }

        await createDoc(
          ActivityHistoryModel,
          {
            companyId: u.companyId,
            projectId: targetProjectId,
            userId: u.userId,
            userName: u.fullName,
            actionType: 'CREDIT_NOTE_ISSUED',
            title: `Issued Credit Note ${cnNumber}`,
            details: `BDT ${amt.toLocaleString()} — ${reason}`,
          },
          session
        );

        return cn;
      });

      return { status: 201, body: created };
    });
  } catch (error: any) {
    if (error instanceof HttpError) return res.status(error.status).json({ error: error.message });
    console.error('Credit note error:', error);
    res.status(500).json({ error: 'Failed to issue credit note' });
  }
});

financeRouter.get('/payments', requirePermission('invoices.view'), async (req: AuthRequest, res) => {
  try {
    const u = req.authUser!;
    const [payRaw, allocRaw, projRaw, cliRaw, supRaw] = await Promise.all([
      PaymentModel.find({ companyId: u.companyId }).sort({ paymentDate: -1 }).lean(),
      PaymentAllocationModel.find({ companyId: u.companyId }).lean(),
      ProjectModel.find({ companyId: u.companyId }).lean(),
      ClientModel.find({ companyId: u.companyId }).lean(),
      SupplierModel.find({ companyId: u.companyId }).lean(),
    ]);

    const projMap = new Map(normalizeDocs<any>(projRaw).map((p) => [p.id, p]));
    const cliMap = new Map(normalizeDocs<any>(cliRaw).map((c) => [c.id, c]));
    const supMap = new Map(normalizeDocs<any>(supRaw).map((s) => [s.id, s]));
    const allocs = normalizeDocs<any>(allocRaw);

    const allocMap = new Map<string, number>();
    for (const a of allocs) {
      allocMap.set(a.paymentId, (allocMap.get(a.paymentId) || 0) + Number(a.allocatedAmount));
    }

    const enriched = normalizeDocs<any>(payRaw).map((r) => {
      const allocatedAmount = Number((allocMap.get(r.id) || 0).toFixed(2));
      const unallocatedAmount = Math.max(0, Number((Number(r.amount) - allocatedAmount).toFixed(2)));
      return {
        id: r.id,
        projectId: r.projectId,
        projectName: r.projectId ? projMap.get(r.projectId)?.name ?? null : null,
        clientId: r.clientId,
        clientName: r.clientId ? cliMap.get(r.clientId)?.name ?? null : null,
        supplierName: r.supplierId ? supMap.get(r.supplierId)?.name ?? null : null,
        paymentDirection: r.paymentDirection,
        paymentNumber: r.paymentNumber,
        paymentType: r.paymentType,
        paymentDate: r.paymentDate,
        amount: r.amount,
        paymentMethod: r.paymentMethod,
        referenceNumber: r.referenceNumber,
        isAdvance: r.isAdvance,
        notes: r.notes,
        allocatedAmount,
        unallocatedAmount,
      };
    });

    res.json(enriched);
  } catch {
    res.status(500).json({ error: 'Failed to load payments' });
  }
});

financeRouter.post('/payments', requirePermission('payments.manage'), async (req: AuthRequest, res) => {
  try {
    const u = req.authUser!;
    const {
      projectId,
      invoiceId,
      expenseId,
      paymentDirection = 'Inbound',
      paymentType = 'Progress Payment',
      paymentDate,
      amount,
      paymentMethod = 'Bank Transfer',
      referenceNumber = '',
      bankAccountId,
      isAdvance = false,
      notes = '',
    } = req.body;

    const amt = Number(amount);
    if (!amt || amt <= 0) return res.status(400).json({ error: 'Positive payment amount is required' });
    const resolvedDate = paymentDate || new Date().toISOString().slice(0, 10);
    await assertOpenFiscalPeriod(u.companyId, resolvedDate);

    return await runWithIdempotency(req, res, u.companyId, 'POST /payments', async () => {
      if (projectId) {
        const proj = await ProjectModel.findOne({ _id: projectId, companyId: u.companyId }).lean();
        if (!proj) return { status: 404, body: { error: 'Project not found' } };
      }

      const existingCount = await PaymentModel.countDocuments({ companyId: u.companyId });
      const prefix = paymentDirection === 'Inbound' ? 'RCP' : 'PAY';
      const payNum = `${prefix}-2026-${String(existingCount + 30).padStart(3, '0')}`;

      const created = await runInTransaction(async (session) => {
        const opt = sessionOpt(session);
        let resolvedProjectId = projectId || null;
        let resolvedClientId: string | null = null;
        let resolvedSupplierId: string | null = null;

        if (invoiceId) {
          const inv = normalizeDoc<any>(
            await InvoiceModel.findOne({ _id: invoiceId, companyId: u.companyId }, null, opt).lean()
          );
          if (!inv) throw new HttpError(404, 'Invoice not found');
          const remaining = Math.max(0, Number(inv.totalAmount) - Number(inv.paidAmount));
          if (amt > remaining + 0.01) {
            throw new HttpError(400, `Payment (${amt.toFixed(2)}) exceeds invoice due balance (${remaining.toFixed(2)}).`);
          }
          resolvedProjectId = inv.projectId;
          resolvedClientId = inv.clientId;
          const newPaid = Number(inv.paidAmount) + amt;
          const newStatus = newPaid >= Number(inv.totalAmount) - 0.01 ? 'Paid' : 'Partially Paid';
          await InvoiceModel.updateOne(
            { _id: inv.id, companyId: u.companyId },
            { $set: { paidAmount: newPaid.toFixed(4), status: newStatus } },
            opt
          );
        }

        if (expenseId) {
          const exp = normalizeDoc<any>(
            await ExpenseModel.findOne({ _id: expenseId, companyId: u.companyId }, null, opt).lean()
          );
          if (!exp) throw new HttpError(404, 'Expense bill not found');
          const remaining = Math.max(0, Number(exp.totalAmount) - Number(exp.paidAmount));
          if (amt > remaining + 0.01) {
            throw new HttpError(400, `Settlement (${amt.toFixed(2)}) exceeds bill balance (${remaining.toFixed(2)}).`);
          }
          resolvedProjectId = exp.projectId;
          resolvedSupplierId = exp.supplierId;
          const newPaid = Number(exp.paidAmount) + amt;
          const newStatus = newPaid >= Number(exp.totalAmount) - 0.01 ? 'Paid' : 'Partially Paid';
          await ExpenseModel.updateOne(
            { _id: exp.id, companyId: u.companyId },
            { $set: { paidAmount: newPaid.toFixed(4), paymentStatus: newStatus } },
            opt
          );
        }

        const banks = normalizeDocs<any>(await BankAccountModel.find({ companyId: u.companyId }, null, opt).lean());
        const targetBank = banks.find((b) => b.id === bankAccountId) || banks.find((b) => b.accountCode === '1020') || banks[0];

        const pay = await createDoc<any>(
          PaymentModel,
          {
            companyId: u.companyId,
            projectId: resolvedProjectId,
            clientId: resolvedClientId,
            supplierId: resolvedSupplierId,
            paymentDirection,
            paymentNumber: payNum,
            paymentType,
            paymentDate: resolvedDate,
            amount: amt.toFixed(4),
            paymentMethod,
            referenceNumber,
            bankAccountId: targetBank?.id || null,
            isAdvance: Boolean(isAdvance),
            notes,
            createdBy: u.userId,
          },
          session
        );

        if (invoiceId || expenseId) {
          await createDoc(
            PaymentAllocationModel,
            {
              companyId: u.companyId,
              paymentId: pay.id,
              invoiceId: invoiceId || null,
              expenseId: expenseId || null,
              allocatedAmount: amt.toFixed(4),
            },
            session
          );
        }

        if (targetBank) {
          const delta = paymentDirection === 'Inbound' ? amt : -amt;
          await BankAccountModel.updateOne(
            { _id: targetBank.id },
            { $set: { currentBalance: (Number(targetBank.currentBalance) + delta).toFixed(4) } },
            opt
          );
        }

        const coaRows = normalizeDocs<any>(await ChartOfAccountModel.find({ companyId: u.companyId }, null, opt).lean());
        const byCode = Object.fromEntries(coaRows.map((c) => [c.code, c]));
        const cashCode = targetBank?.accountCode || '1020';
        const cashAcc = byCode[cashCode] || coaRows[0];
        const offsetCode = paymentDirection === 'Inbound' ? (isAdvance ? '2100' : '1100') : '2010';
        const offsetAcc = byCode[offsetCode] || coaRows[1];

        if (cashAcc && offsetAcc) {
          const je = await createDoc<any>(
            JournalEntryModel,
            {
              companyId: u.companyId,
              projectId: resolvedProjectId,
              voucherNumber: payNum,
              voucherType: paymentDirection === 'Inbound' ? 'Receipt' : 'Payment',
              entryDate: pay.paymentDate,
              description: `${paymentType} (${paymentMethod}) — ${notes || payNum}`,
              referenceType: 'Payment',
              referenceId: pay.id,
              totalDebit: amt.toFixed(4),
              totalCredit: amt.toFixed(4),
              status: 'Posted',
              postedBy: u.userId,
            },
            session
          );

          await insertManyDocs(
            JournalEntryLineModel,
            [
              {
                companyId: u.companyId,
                journalEntryId: je.id,
                accountId: paymentDirection === 'Inbound' ? cashAcc.id : offsetAcc.id,
                projectId: resolvedProjectId,
                description: payNum,
                debit: amt.toFixed(4),
                credit: '0',
              },
              {
                companyId: u.companyId,
                journalEntryId: je.id,
                accountId: paymentDirection === 'Inbound' ? offsetAcc.id : cashAcc.id,
                projectId: resolvedProjectId,
                description: payNum,
                debit: '0',
                credit: amt.toFixed(4),
              },
            ],
            session
          );
        }

        return pay;
      });

      return { status: 201, body: created };
    });
  } catch (error: any) {
    if (error instanceof HttpError) return res.status(error.status).json({ error: error.message });
    console.error('Record payment error:', error);
    res.status(500).json({ error: 'Failed to record payment' });
  }
});

// Allocate unallocated payment / client advance across invoices or expenses
financeRouter.post('/payments/:id/allocate', requirePermission('payments.manage'), async (req: AuthRequest, res) => {
  try {
    const u = req.authUser!;
    const rawAllocs: Array<{ invoiceId?: string; expenseId?: string; amount: number }> = req.body.allocations || [];
    const pay = normalizeDoc<any>(await PaymentModel.findOne({ _id: req.params.id, companyId: u.companyId }).lean());
    if (!pay) return res.status(404).json({ error: 'Payment record not found' });

    const existingAllocs = normalizeDocs<any>(
      await PaymentAllocationModel.find({ paymentId: pay.id, companyId: u.companyId }).lean()
    );
    const alreadyAllocated = existingAllocs.reduce((s, a) => s.plus(new Decimal(a.allocatedAmount)), new Decimal(0));

    const [invRaw, expRaw] = await Promise.all([
      InvoiceModel.find({ companyId: u.companyId }).lean(),
      ExpenseModel.find({ companyId: u.companyId }).lean(),
    ]);
    const invMap = new Map(normalizeDocs<any>(invRaw).map((i) => [i.id, i]));
    const expMap = new Map(normalizeDocs<any>(expRaw).map((e) => [e.id, e]));

    const targets = [];
    for (const a of rawAllocs) {
      if (a.invoiceId) {
        const inv = invMap.get(a.invoiceId);
        if (!inv) return res.status(404).json({ error: 'Target invoice not found' });
        targets.push({
          targetId: inv.id,
          remainingBalance: Math.max(0, Number(inv.totalAmount) - Number(inv.paidAmount)),
          requestedAmount: a.amount,
        });
      } else if (a.expenseId) {
        const exp = expMap.get(a.expenseId);
        if (!exp) return res.status(404).json({ error: 'Target expense not found' });
        targets.push({
          targetId: exp.id,
          remainingBalance: Math.max(0, Number(exp.totalAmount) - Number(exp.paidAmount)),
          requestedAmount: a.amount,
        });
      }
    }

    const check = validatePaymentAllocation(pay.amount, alreadyAllocated, targets);
    if (!check.valid) return res.status(400).json({ error: check.error });

    const today = new Date().toISOString().slice(0, 10);
    await assertOpenFiscalPeriod(u.companyId, today);

    await runInTransaction(async (session) => {
      const opt = sessionOpt(session);
      let totalAdvanceCleared = 0;

      for (const a of rawAllocs) {
        const amtDec = new Decimal(a.amount);
        await createDoc(
          PaymentAllocationModel,
          {
            companyId: u.companyId,
            paymentId: pay.id,
            invoiceId: a.invoiceId || null,
            expenseId: a.expenseId || null,
            allocatedAmount: amtDec.toFixed(4),
          },
          session
        );

        if (a.invoiceId) {
          const inv = invMap.get(a.invoiceId)!;
          const nextPaid = Number(inv.paidAmount) + amtDec.toNumber();
          const nextStatus = nextPaid >= Number(inv.totalAmount) - 0.01 ? 'Paid' : 'Partially Paid';
          await InvoiceModel.updateOne(
            { _id: inv.id, companyId: u.companyId },
            { $set: { paidAmount: nextPaid.toFixed(4), status: nextStatus } },
            opt
          );
          if (pay.isAdvance) totalAdvanceCleared += amtDec.toNumber();
        } else if (a.expenseId) {
          const exp = expMap.get(a.expenseId)!;
          const nextPaid = Number(exp.paidAmount) + amtDec.toNumber();
          const nextStatus = nextPaid >= Number(exp.totalAmount) - 0.01 ? 'Paid' : 'Partially Paid';
          await ExpenseModel.updateOne(
            { _id: exp.id, companyId: u.companyId },
            { $set: { paidAmount: nextPaid.toFixed(4), paymentStatus: nextStatus } },
            opt
          );
        }
      }

      if (totalAdvanceCleared > 0) {
        const coaRows = normalizeDocs<any>(await ChartOfAccountModel.find({ companyId: u.companyId }, null, opt).lean());
        const byCode = Object.fromEntries(coaRows.map((c) => [c.code, c]));
        const advAcc = byCode['2100'];
        const arAcc = byCode['1100'];
        if (advAcc && arAcc) {
          const amtStr = new Decimal(totalAdvanceCleared).toFixed(4);
          const je = await createDoc<any>(
            JournalEntryModel,
            {
              companyId: u.companyId,
              projectId: pay.projectId,
              voucherNumber: `JV-ADV-${Date.now().toString().slice(-5)}`,
              voucherType: 'Journal',
              entryDate: today,
              description: `Allocate client advance ${pay.paymentNumber} against invoice(s)`,
              referenceType: 'PaymentAllocation',
              referenceId: pay.id,
              totalDebit: amtStr,
              totalCredit: amtStr,
              status: 'Posted',
              postedBy: u.userId,
            },
            session
          );

          await insertManyDocs(
            JournalEntryLineModel,
            [
              {
                companyId: u.companyId,
                journalEntryId: je.id,
                accountId: advAcc.id,
                projectId: pay.projectId,
                description: `Clear advance liability ${pay.paymentNumber}`,
                debit: amtStr,
                credit: '0',
              },
              {
                companyId: u.companyId,
                journalEntryId: je.id,
                accountId: arAcc.id,
                projectId: pay.projectId,
                description: `Apply to AR ${pay.paymentNumber}`,
                debit: '0',
                credit: amtStr,
              },
            ],
            session
          );
        }
      }
    });

    res.json({ ok: true, allocated: check.totalRequested.toNumber() });
  } catch (error: any) {
    if (error instanceof HttpError) return res.status(error.status).json({ error: error.message });
    console.error('Payment allocation error:', error);
    res.status(500).json({ error: 'Failed to allocate payment' });
  }
});

// Double-Entry Ledger, Trial Balance, Bank Accounts, Reversal
financeRouter.get('/ledger', requirePermission('ledger.view'), async (req: AuthRequest, res) => {
  try {
    const u = req.authUser!;
    const [accRaw, entryRaw, lineRaw, bankRaw, recRaw] = await Promise.all([
      ChartOfAccountModel.find({ companyId: u.companyId }).sort({ code: 1 }).lean(),
      JournalEntryModel.find({ companyId: u.companyId }).sort({ entryDate: -1, createdAt: -1 }).lean(),
      JournalEntryLineModel.find({ companyId: u.companyId }).lean(),
      BankAccountModel.find({ companyId: u.companyId }).lean(),
      BankReconciliationModel.find({ companyId: u.companyId }).sort({ createdAt: -1 }).lean(),
    ]);

    const accounts = normalizeDocs<any>(accRaw);
    const entries = normalizeDocs<any>(entryRaw);
    const lines = normalizeDocs<any>(lineRaw);
    const banks = normalizeDocs<any>(bankRaw);
    const reconciliations = normalizeDocs<any>(recRaw);

    const accMap = new Map(accounts.map((a) => [a.id, a]));

    const totalsByAcc = new Map<string, { debit: number; credit: number }>();
    for (const l of lines) {
      const curr = totalsByAcc.get(l.accountId) || { debit: 0, credit: 0 };
      curr.debit += Number(l.debit);
      curr.credit += Number(l.credit);
      totalsByAcc.set(l.accountId, curr);
    }

    const trialBalance = accounts.map((a) => {
      const t = totalsByAcc.get(a.id) || { debit: 0, credit: 0 };
      const net = a.normalBalance === 'Debit' ? t.debit - t.credit : t.credit - t.debit;
      return {
        ...a,
        totalDebit: Number(t.debit.toFixed(2)),
        totalCredit: Number(t.credit.toFixed(2)),
        netBalance: Number(net.toFixed(2)),
      };
    });

    const enrichedEntries = entries.map((e) => ({
      ...e,
      lines: lines
        .filter((l) => l.journalEntryId === e.id)
        .map((l) => {
          const acc = accMap.get(l.accountId);
          return {
            ...l,
            accountCode: acc?.code || '',
            accountName: acc?.name || '',
          };
        }),
    }));

    res.json({ accounts: trialBalance, entries: enrichedEntries, banks, reconciliations });
  } catch (error) {
    console.error('Ledger fetch error:', error);
    res.status(500).json({ error: 'Failed to load financial ledger' });
  }
});

financeRouter.post('/ledger/journal', requirePermission('ledger.post'), async (req: AuthRequest, res) => {
  try {
    const u = req.authUser!;
    const { voucherType = 'Journal', entryDate, description, projectId = null, lines = [] } = req.body;
    const resolvedDate = entryDate || new Date().toISOString().slice(0, 10);
    await assertOpenFiscalPeriod(u.companyId, resolvedDate);

    const validation = validateBalancedJournal(lines);
    if (!validation.valid) {
      return res.status(400).json({ error: validation.error });
    }

    const existingCount = await JournalEntryModel.countDocuments({ companyId: u.companyId });
    const vPrefix = voucherType === 'Payment' ? 'PV' : voucherType === 'Receipt' ? 'RV' : voucherType === 'Contra' ? 'CV' : 'JV';
    const voucherNumber = `${vPrefix}-2026-${String(existingCount + 50).padStart(3, '0')}`;

    const created = await runInTransaction(async (session) => {
      const je = await createDoc<any>(
        JournalEntryModel,
        {
          companyId: u.companyId,
          projectId: projectId || null,
          voucherNumber,
          voucherType,
          entryDate: resolvedDate,
          description: String(description || 'Manual Voucher'),
          referenceType: 'Manual',
          totalDebit: validation.totalDebit.toFixed(4),
          totalCredit: validation.totalCredit.toFixed(4),
          status: 'Posted',
          postedBy: u.userId,
        },
        session
      );

      await insertManyDocs(
        JournalEntryLineModel,
        lines.map((l: any) => ({
          companyId: u.companyId,
          journalEntryId: je.id,
          accountId: l.accountId,
          projectId: projectId || null,
          description: String(l.description || ''),
          debit: new Decimal(l.debit || 0).toFixed(4),
          credit: new Decimal(l.credit || 0).toFixed(4),
        })),
        session
      );

      return je;
    });

    res.status(201).json(created);
  } catch (error: any) {
    if (error instanceof HttpError) return res.status(error.status).json({ error: error.message });
    console.error('Post journal error:', error);
    res.status(500).json({ error: 'Failed to post journal voucher' });
  }
});

financeRouter.post('/ledger/journal/:id/reverse', requirePermission('ledger.post'), async (req: AuthRequest, res) => {
  try {
    const u = req.authUser!;
    const orig = normalizeDoc<any>(
      await JournalEntryModel.findOne({ _id: req.params.id, companyId: u.companyId }).lean()
    );
    if (!orig) return res.status(404).json({ error: 'Journal entry not found' });
    if (orig.status === 'Reversed') return res.status(409).json({ error: 'Journal entry already reversed' });

    const today = new Date().toISOString().slice(0, 10);
    await assertOpenFiscalPeriod(u.companyId, today);

    const origLines = normalizeDocs<any>(
      await JournalEntryLineModel.find({ journalEntryId: orig.id, companyId: u.companyId }).lean()
    );

    const reversal = await runInTransaction(async (session) => {
      const opt = sessionOpt(session);
      await JournalEntryModel.updateOne(
        { _id: orig.id, companyId: u.companyId },
        { $set: { status: 'Reversed' } },
        opt
      );
      const revJe = await createDoc<any>(
        JournalEntryModel,
        {
          companyId: u.companyId,
          projectId: orig.projectId,
          voucherNumber: `REV-${orig.voucherNumber}`,
          voucherType: 'Journal',
          entryDate: today,
          description: `Reversal of ${orig.voucherNumber}: ${orig.description}`,
          referenceType: 'Reversal',
          referenceId: orig.id,
          totalDebit: orig.totalDebit,
          totalCredit: orig.totalCredit,
          status: 'Posted',
          isReversal: true,
          reversedEntryId: orig.id,
          postedBy: u.userId,
        },
        session
      );

      await insertManyDocs(
        JournalEntryLineModel,
        origLines.map((l) => ({
          companyId: u.companyId,
          journalEntryId: revJe.id,
          accountId: l.accountId,
          projectId: l.projectId,
          description: `Reversal: ${l.description}`,
          debit: l.credit,
          credit: l.debit,
        })),
        session
      );

      return revJe;
    });

    res.status(201).json(reversal);
  } catch (error: any) {
    if (error instanceof HttpError) return res.status(error.status).json({ error: error.message });
    res.status(500).json({ error: 'Failed to reverse journal entry' });
  }
});

// Purchase Orders
financeRouter.get('/purchase-orders', requirePermission('projects.view'), async (req: AuthRequest, res) => {
  try {
    const u = req.authUser!;
    const [poRaw, projRaw, supRaw] = await Promise.all([
      PurchaseOrderModel.find({ companyId: u.companyId }).sort({ poDate: -1 }).lean(),
      ProjectModel.find({ companyId: u.companyId }).lean(),
      SupplierModel.find({ companyId: u.companyId }).lean(),
    ]);
    const projMap = new Map(normalizeDocs<any>(projRaw).map((p) => [p.id, p]));
    const supMap = new Map(normalizeDocs<any>(supRaw).map((s) => [s.id, s]));

    const rows = normalizeDocs<any>(poRaw)
      .map((po) => {
        const proj = projMap.get(po.projectId);
        if (!proj) return null;
        return {
          id: po.id,
          projectId: po.projectId,
          projectName: proj.name,
          supplierId: po.supplierId,
          supplierName: po.supplierId ? supMap.get(po.supplierId)?.name ?? null : null,
          poNumber: po.poNumber,
          poDate: po.poDate,
          expectedDate: po.expectedDate,
          status: po.status,
          totalAmount: po.totalAmount,
          notes: po.notes,
        };
      })
      .filter(Boolean);

    res.json(rows);
  } catch {
    res.status(500).json({ error: 'Failed to load purchase orders' });
  }
});

financeRouter.post('/purchase-orders', requirePermission('projects.edit'), async (req: AuthRequest, res) => {
  try {
    const u = req.authUser!;
    const { projectId, supplierId, expectedDate = '', items = [], notes = '' } = req.body;
    if (!projectId) return res.status(400).json({ error: 'Project is required' });
    const proj = await ProjectModel.findOne({ _id: projectId, companyId: u.companyId }).lean();
    if (!proj) return res.status(404).json({ error: 'Project not found' });

    const existingCount = await PurchaseOrderModel.countDocuments({ companyId: u.companyId });
    const poNumber = `PO-2026-${String(existingCount + 45).padStart(3, '0')}`;
    const total = items.reduce((s: number, it: any) => s + Number(it.quantity || 1) * Number(it.unitRate || 0), 0);

    const created = await runInTransaction(async (session) => {
      const po = await createDoc<any>(
        PurchaseOrderModel,
        {
          companyId: u.companyId,
          projectId,
          supplierId: supplierId || null,
          poNumber,
          poDate: new Date().toISOString().slice(0, 10),
          expectedDate,
          status: 'Issued',
          totalAmount: total.toFixed(4),
          notes,
          createdBy: u.userId,
        },
        session
      );

      if (items.length > 0) {
        await insertManyDocs(
          PurchaseOrderItemModel,
          items.map((it: any) => ({
            companyId: u.companyId,
            purchaseOrderId: po.id,
            description: String(it.description || 'Material Item'),
            unit: String(it.unit || 'SFT'),
            quantity: String(it.quantity || 1),
            unitRate: String(it.unitRate || 0),
            totalAmount: (Number(it.quantity || 1) * Number(it.unitRate || 0)).toFixed(4),
          })),
          session
        );
      }
      return po;
    });

    res.status(201).json(created);
  } catch {
    res.status(500).json({ error: 'Failed to create purchase order' });
  }
});

// Profitability Summary
financeRouter.get('/profitability', requirePermission('profitability.view'), async (req: AuthRequest, res) => {
  try {
    const u = req.authUser!;
    const [projRaw, expRaw, invRaw, payRaw, poRaw, ovhRaw, voRaw, creditRaw] = await Promise.all([
      ProjectModel.find({ companyId: u.companyId }).lean(),
      ExpenseModel.find({ companyId: u.companyId }).lean(),
      InvoiceModel.find({ companyId: u.companyId }).lean(),
      PaymentModel.find({ companyId: u.companyId }).lean(),
      PurchaseOrderModel.find({ companyId: u.companyId }).lean(),
      OverheadAllocationModel.find({ companyId: u.companyId }).lean(),
      VariationOrderModel.find({ companyId: u.companyId }).lean(),
      CreditNoteModel.find({ companyId: u.companyId }).lean(),
    ]);

    const projRows = normalizeDocs<any>(projRaw);
    const expRows = normalizeDocs<any>(expRaw);
    const invRows = normalizeDocs<any>(invRaw);
    const payRows = normalizeDocs<any>(payRaw);
    const poRows = normalizeDocs<any>(poRaw);
    const ovhRows = normalizeDocs<any>(ovhRaw);
    const voRows = normalizeDocs<any>(voRaw);
    const creditRows = normalizeDocs<any>(creditRaw);

    const items = projRows.map((p) => {
      const pExps = expRows.filter((e) => e.projectId === p.id && isExpensePosted(e));
      const pInvs = invRows.filter((i) => i.projectId === p.id);
      const pPays = payRows.filter((pay) => pay.projectId === p.id && pay.paymentDirection === 'Inbound');
      const pPos = poRows.filter((po) => po.projectId === p.id && po.status !== 'Closed');
      const pOvhs = ovhRows.filter((o) => o.projectId === p.id);
      const pVos = voRows.filter((v) => v.projectId === p.id && v.status === 'Approved');
      const pCredits = creditRows.filter((c) => c.projectId === p.id);

      const varSelling = pVos.reduce(
        (s, v) => s + (v.variationType === 'Deduction' ? -1 : 1) * Number(v.additionalSelling),
        0
      );
      const varCost = pVos.reduce(
        (s, v) => s + (v.variationType === 'Deduction' ? -1 : 1) * Number(v.additionalCost),
        0
      );
      const creditAmt = pCredits.reduce((s, c) => s + Number(c.amount), 0);

      const metrics = computeProjectProfitability({
        approvedContractValue: p.approvedContractValue,
        approvedVariationsSelling: varSelling,
        boqEstimatedCost: p.estimatedBudget,
        approvedVariationsCost: varCost,
        recognizedRevenue: Math.max(0, pInvs.reduce((s, i) => s + Number(i.subtotal), 0) - creditAmt),
        issuedInvoices: pInvs.reduce((s, i) => s + Number(i.totalAmount), 0),
        appliedClientPayments: pInvs.reduce((s, i) => s + Number(i.paidAmount), 0),
        totalClientCashCollected: pPays.reduce((s, pay) => s + Number(pay.amount), 0),
        creditNotesAmount: creditAmt,
        actualDirectCost: pExps.reduce((s, e) => s + Number(e.totalAmount), 0),
        actualCashPaidOut: pExps.reduce((s, e) => s + Number(e.paidAmount), 0),
        committedPoRemaining: pPos.reduce((s, po) => s + Number(po.totalAmount) * 0.4, 0),
        allocatedOverheads: pOvhs.reduce((s, o) => s + Number(o.amount), 0),
      });

      return { project: p, metrics };
    });

    res.json(items);
  } catch {
    res.status(500).json({ error: 'Failed to compute profitability analysis' });
  }
});

// Fiscal Periods
financeRouter.get('/fiscal-periods', requirePermission('ledger.view'), async (req: AuthRequest, res) => {
  try {
    const rows = await FiscalPeriodModel.find({ companyId: req.authUser!.companyId }).sort({ startDate: -1 }).lean();
    res.json(normalizeDocs(rows));
  } catch {
    res.status(500).json({ error: 'Failed to load fiscal periods' });
  }
});

financeRouter.post('/fiscal-periods', requirePermission('ledger.post'), async (req: AuthRequest, res) => {
  try {
    const u = req.authUser!;
    const { name, startDate, endDate } = req.body;
    if (!name || !startDate || !endDate) {
      return res.status(400).json({ error: 'Period name, startDate, and endDate are required' });
    }
    const created = await createDoc(FiscalPeriodModel, {
      companyId: u.companyId,
      name: String(name).trim(),
      startDate,
      endDate,
      isClosed: false,
    });
    res.status(201).json(created);
  } catch {
    res.status(500).json({ error: 'Failed to create fiscal period' });
  }
});

financeRouter.patch('/fiscal-periods/:id/toggle', requirePermission('ledger.post'), async (req: AuthRequest, res) => {
  try {
    const u = req.authUser!;
    const period = normalizeDoc<any>(
      await FiscalPeriodModel.findOne({ _id: req.params.id, companyId: u.companyId }).lean()
    );
    if (!period) return res.status(404).json({ error: 'Fiscal period not found' });

    const nextClosed = !period.isClosed;
    const updated = normalizeDoc<any>(
      await FiscalPeriodModel.findOneAndUpdate(
        { _id: period.id, companyId: u.companyId },
        {
          $set: {
            isClosed: nextClosed,
            closedBy: nextClosed ? u.userId : null,
            closedAt: nextClosed ? new Date() : null,
          },
        },
        { new: true }
      ).lean()
    );

    await createDoc(AuditLogModel, {
      companyId: u.companyId,
      userId: u.userId,
      userEmail: u.email,
      action: nextClosed ? 'FISCAL_PERIOD_CLOSED' : 'FISCAL_PERIOD_REOPENED',
      entityType: 'fiscal_period',
      entityId: period.id,
      oldValueJson: { isClosed: period.isClosed },
      newValueJson: { isClosed: nextClosed },
    });

    res.json(updated);
  } catch {
    res.status(500).json({ error: 'Failed to toggle fiscal period' });
  }
});

// Financial Statements
financeRouter.get('/financial-statements', requirePermission('ledger.view'), async (req: AuthRequest, res) => {
  try {
    const u = req.authUser!;
    const fromDate = String(req.query.from || '');
    const toDate = String(req.query.to || '');
    const projectFilter = String(req.query.projectId || 'all');

    const [accRaw, entryRaw, lineRaw, bankRaw] = await Promise.all([
      ChartOfAccountModel.find({ companyId: u.companyId }).sort({ code: 1 }).lean(),
      JournalEntryModel.find({ companyId: u.companyId }).lean(),
      JournalEntryLineModel.find({ companyId: u.companyId }).lean(),
      BankAccountModel.find({ companyId: u.companyId }).lean(),
    ]);

    const accounts = normalizeDocs<any>(accRaw);
    const entries = normalizeDocs<any>(entryRaw);
    const lines = normalizeDocs<any>(lineRaw);
    const banks = normalizeDocs<any>(bankRaw);

    const entryMap = new Map(entries.map((e) => [e.id, e]));
    const filteredLines = lines.filter((l) => {
      const je = entryMap.get(l.journalEntryId);
      if (!je) return false;
      if (projectFilter !== 'all' && l.projectId !== projectFilter && je.projectId !== projectFilter) return false;
      if (fromDate && je.entryDate < fromDate) return false;
      if (toDate && je.entryDate > toDate) return false;
      return true;
    });

    const movMap = new Map<string, { debit: number; credit: number }>();
    for (const l of filteredLines) {
      const curr = movMap.get(l.accountId) || { debit: 0, credit: 0 };
      curr.debit += Number(l.debit);
      curr.credit += Number(l.credit);
      movMap.set(l.accountId, curr);
    }

    const includeOpening = projectFilter === 'all' && !fromDate;
    const trialBalance = accounts.map((a) => {
      const open = includeOpening ? Number(a.openingBalance) : 0;
      const openDr = a.normalBalance === 'Debit' ? open : 0;
      const openCr = a.normalBalance === 'Credit' ? open : 0;
      const mv = movMap.get(a.id) || { debit: 0, credit: 0 };
      const totalDr = Number((openDr + mv.debit).toFixed(2));
      const totalCr = Number((openCr + mv.credit).toFixed(2));
      const net = a.normalBalance === 'Debit' ? Number((totalDr - totalCr).toFixed(2)) : Number((totalCr - totalDr).toFixed(2));
      return {
        id: a.id,
        code: a.code,
        name: a.name,
        accountType: a.accountType,
        subType: a.subType,
        normalBalance: a.normalBalance,
        openingBalance: Number(open.toFixed(2)),
        periodDebit: Number(mv.debit.toFixed(2)),
        periodCredit: Number(mv.credit.toFixed(2)),
        totalDebit: totalDr,
        totalCredit: totalCr,
        netBalance: net,
      };
    });

    const tbTotalDebit = Number(trialBalance.reduce((s, r) => s + r.totalDebit, 0).toFixed(2));
    const tbTotalCredit = Number(trialBalance.reduce((s, r) => s + r.totalCredit, 0).toFixed(2));

    const revenueAccounts = trialBalance.filter((a) => a.accountType === 'Revenue');
    const cogsAccounts = trialBalance.filter((a) => a.accountType === 'Cost of Sales');
    const opexAccounts = trialBalance.filter((a) => a.accountType === 'Operating Expense');

    const totalRevenue = Number(revenueAccounts.reduce((s, a) => s + a.netBalance, 0).toFixed(2));
    const totalCogs = Number(cogsAccounts.reduce((s, a) => s + a.netBalance, 0).toFixed(2));
    const grossProfit = Number((totalRevenue - totalCogs).toFixed(2));
    const totalOpex = Number(opexAccounts.reduce((s, a) => s + a.netBalance, 0).toFixed(2));
    const netProfit = Number((grossProfit - totalOpex).toFixed(2));

    const assetAccounts = trialBalance.filter((a) => a.accountType === 'Asset');
    const liabilityAccounts = trialBalance.filter((a) => a.accountType === 'Liability');
    const equityAccounts = trialBalance.filter((a) => a.accountType === 'Equity');

    const totalAssets = Number(assetAccounts.reduce((s, a) => s + a.netBalance, 0).toFixed(2));
    const totalLiabilities = Number(liabilityAccounts.reduce((s, a) => s + a.netBalance, 0).toFixed(2));
    const baseEquity = Number(equityAccounts.reduce((s, a) => s + a.netBalance, 0).toFixed(2));
    const totalEquityWithEarnings = Number((baseEquity + netProfit).toFixed(2));

    const cashAccounts = trialBalance.filter((a) => ['Cash', 'Bank', 'Mobile Banking'].includes(a.subType || ''));
    const totalOpeningCash = Number(cashAccounts.reduce((s, a) => s + a.openingBalance, 0).toFixed(2));
    const totalInflows = Number(cashAccounts.reduce((s, a) => s + a.periodDebit, 0).toFixed(2));
    const totalOutflows = Number(cashAccounts.reduce((s, a) => s + a.periodCredit, 0).toFixed(2));
    const netCashChange = Number((totalInflows - totalOutflows).toFixed(2));
    const totalClosingCash = Number((totalOpeningCash + netCashChange).toFixed(2));

    res.json({
      filters: { fromDate, toDate, projectId: projectFilter },
      trialBalance: {
        rows: trialBalance,
        totalDebit: tbTotalDebit,
        totalCredit: tbTotalCredit,
        isBalanced: Math.abs(tbTotalDebit - tbTotalCredit) < 1,
      },
      incomeStatement: {
        revenueAccounts,
        cogsAccounts,
        opexAccounts,
        totalRevenue,
        totalCogs,
        grossProfit,
        totalOpex,
        netProfit,
      },
      balanceSheet: {
        assetAccounts,
        liabilityAccounts,
        equityAccounts,
        totalAssets,
        totalLiabilities,
        baseEquity,
        currentYearEarnings: netProfit,
        totalEquityWithEarnings,
        isBalanced: Math.abs(totalAssets - (totalLiabilities + totalEquityWithEarnings)) < 1,
      },
      cashFlow: {
        accounts: cashAccounts,
        bankWallets: banks,
        totalOpeningCash,
        totalInflows,
        totalOutflows,
        netCashChange,
        totalClosingCash,
      },
    });
  } catch (error) {
    console.error('Financial statements error:', error);
    res.status(500).json({ error: 'Failed to generate financial statements' });
  }
});

// System Lookups & RBAC Metadata (loaded from MongoDB)
financeRouter.get('/roles', async (_req, res) => {
  try {
    const roleDocs = normalizeDocs<any>(await RoleModel.find({}).lean());
    res.json(
      roleDocs.map((r) => ({
        code: r.code,
        name: r.name,
        description: r.description || '',
        permissions: parseRolePermissions(r.permissionsJson),
      }))
    );
  } catch {
    res.status(500).json({ error: 'Failed to load roles' });
  }
});

financeRouter.get('/expense-categories', async (req: AuthRequest, res) => {
  try {
    const u = req.authUser!;
    const rows = normalizeDocs<any>(
      await ExpenseCategoryModel.find({ companyId: u.companyId, isActive: { $ne: false } })
        .sort({ code: 1 })
        .lean()
    );
    res.json(rows);
  } catch {
    res.status(500).json({ error: 'Failed to load expense categories' });
  }
});

financeRouter.get('/lookups', async (_req, res) => {
  try {
    const catalog = (await SystemDefaultModel.findOne({ key: 'project_catalog' }).lean()) as any;
    const data = catalog?.data || {};
    res.json({
      projectTypes: Array.isArray(data.projectTypes) ? data.projectTypes : [],
      projectStatuses: Array.isArray(data.projectStatuses) ? data.projectStatuses : [],
    });
  } catch {
    res.status(500).json({ error: 'Failed to load system lookups' });
  }
});

// Users & RBAC Management
financeRouter.get('/users', requirePermission('users.manage'), async (req: AuthRequest, res) => {
  try {
    const u = req.authUser!;
    const memRows = normalizeDocs<any>(await CompanyMembershipModel.find({ companyId: u.companyId }).lean());
    const userDocs = normalizeDocs<any>(
      await UserModel.find({ _id: { $in: memRows.map((m) => m.userId) } }).lean()
    );
    const userMap = new Map(userDocs.map((usr) => [usr.id, usr]));

    const rows = memRows
      .map((m) => {
        const usr = userMap.get(m.userId);
        if (!usr) return null;
        return {
          membershipId: m.id,
          userId: usr.id,
          email: usr.email,
          fullName: usr.fullName,
          phone: usr.phone,
          roleCode: m.roleCode,
          department: m.department,
          status: m.status,
          lastLoginAt: usr.lastLoginAt,
        };
      })
      .filter(Boolean);

    res.json(rows);
  } catch {
    res.status(500).json({ error: 'Failed to load team members' });
  }
});

financeRouter.post('/users/invite', requirePermission('users.manage'), async (req: AuthRequest, res) => {
  try {
    const u = req.authUser!;
    const { email, fullName, roleCode = 'estimator', department = '', password } = req.body;
    if (!email || !fullName) return res.status(400).json({ error: 'Email and full name are required' });
    const emailLower = String(email).trim().toLowerCase();

    let existingUser = normalizeDoc<any>(await UserModel.findOne({ email: emailLower }).lean());
    if (!existingUser) {
      const initialPassword =
        typeof password === 'string' && password.length >= 6
          ? password
          : crypto.randomBytes(12).toString('base64url');
      existingUser = await createDoc<any>(UserModel, {
        uid: `invited-${crypto.randomUUID()}`,
        email: emailLower,
        username: emailLower.split('@')[0],
        fullName: String(fullName).trim(),
        passwordHash: hashPassword(initialPassword),
        emailVerified: true,
        isActive: true,
      });
    }

    await CompanyMembershipModel.updateOne(
      { companyId: u.companyId, userId: existingUser.id },
      {
        $set: { roleCode, department, status: 'active' },
        $setOnInsert: {
          _id: crypto.randomUUID(),
          companyId: u.companyId,
          userId: existingUser.id,
          invitedBy: u.userId,
        },
      },
      { upsert: true }
    );

    res.status(201).json({ ok: true, email: emailLower, roleCode });
  } catch {
    res.status(500).json({ error: 'Failed to invite team member' });
  }
});

financeRouter.patch('/users/:membershipId/role', requirePermission('users.manage'), async (req: AuthRequest, res) => {
  try {
    const u = req.authUser!;
    await CompanyMembershipModel.updateOne(
      { _id: req.params.membershipId, companyId: u.companyId },
      { $set: { roleCode: String(req.body.roleCode), status: String(req.body.status || 'active') } }
    );
    res.json({ ok: true });
  } catch {
    res.status(500).json({ error: 'Failed to update role' });
  }
});

// Company Settings
financeRouter.get('/settings', requireAuth, async (req: AuthRequest, res) => {
  try {
    const u = req.authUser!;
    const [companyDoc, settingsDoc] = await Promise.all([
      CompanyModel.findById(u.companyId).lean(),
      CompanySettingsModel.findOne({ companyId: u.companyId }).lean(),
    ]);
    res.json({ company: normalizeDoc(companyDoc), settings: normalizeDoc(settingsDoc) });
  } catch {
    res.status(500).json({ error: 'Failed to load settings' });
  }
});

financeRouter.put('/settings', requirePermission('settings.manage'), async (req: AuthRequest, res) => {
  try {
    const u = req.authUser!;
    const { company: cData, settings: sData } = req.body;
    if (cData) {
      await CompanyModel.updateOne(
        { _id: u.companyId },
        {
          $set: {
            name: cData.name,
            tagline: cData.tagline,
            address: cData.address,
            phone: cData.phone,
            email: cData.email,
            website: cData.website,
            binNumber: cData.binNumber,
            tinNumber: cData.tinNumber,
            updatedAt: new Date(),
          },
        }
      );
    }
    if (sData) {
      await CompanySettingsModel.updateOne(
        { companyId: u.companyId },
        {
          $set: {
            defaultTaxRate: String(sData.defaultTaxRate ?? 15),
            taxInclusive: Boolean(sData.taxInclusive),
            defaultProfitMargin: String(sData.defaultProfitMargin ?? 25),
            defaultWastagePct: String(sData.defaultWastagePct ?? 5),
            measurementMode: String(sData.measurementMode ?? 'shorthand'),
            billingRoundingIncrement: String(sData.billingRoundingIncrement ?? 0),
            quotationPrefix: String(sData.quotationPrefix ?? 'QTN'),
            invoicePrefix: String(sData.invoicePrefix ?? 'INV'),
            projectPrefix: String(sData.projectPrefix ?? 'PRJ'),
            voucherPrefix: String(sData.voucherPrefix ?? 'VCH'),
            termsAndConditions: String(sData.termsAndConditions ?? ''),
            warrantyText: String(sData.warrantyText ?? ''),
            exclusionsText: String(sData.exclusionsText ?? ''),
            signatureTitle: String(sData.signatureTitle ?? 'Authorized Signatory'),
            themePreference: String(sData.themePreference ?? 'light'),
            languagePreference: String(sData.languagePreference ?? 'en'),
            updatedAt: new Date(),
          },
        }
      );
    }
    res.json({ ok: true });
  } catch {
    res.status(500).json({ error: 'Failed to update company settings' });
  }
});

// History, Audit Logs & Notifications
financeRouter.get('/history', requireAuth, async (req: AuthRequest, res) => {
  try {
    const u = req.authUser!;
    const [activitiesRaw, auditsRaw, notifsRaw] = await Promise.all([
      ActivityHistoryModel.find({ companyId: u.companyId }).sort({ createdAt: -1 }).limit(60).lean(),
      AuditLogModel.find({ companyId: u.companyId }).sort({ createdAt: -1 }).limit(60).lean(),
      NotificationModel.find({ companyId: u.companyId }).sort({ createdAt: -1 }).limit(25).lean(),
    ]);
    res.json({
      activities: normalizeDocs(activitiesRaw),
      audits: normalizeDocs(auditsRaw),
      notifications: normalizeDocs(notifsRaw),
    });
  } catch {
    res.status(500).json({ error: 'Failed to load history' });
  }
});

financeRouter.post('/notifications/:id/read', requireAuth, async (req: AuthRequest, res) => {
  try {
    await NotificationModel.updateOne(
      { _id: req.params.id, companyId: req.authUser!.companyId },
      { $set: { isRead: true } }
    );
    res.json({ ok: true });
  } catch {
    res.status(500).json({ error: 'Failed to update notification' });
  }
});

financeRouter.post('/reports/log', requireAuth, async (req: AuthRequest, res) => {
  try {
    const u = req.authUser!;
    const reportCode = `RPT-${Date.now().toString().slice(-6)}`;
    const created = await createDoc(ReportModel, {
      companyId: u.companyId,
      reportCode,
      reportType: String(req.body.reportType || 'General'),
      title: String(req.body.title || 'Financial Report'),
      parametersJson: req.body.parameters || {},
      generatedBy: u.userId,
    });
    res.status(201).json(created);
  } catch {
    res.status(500).json({ error: 'Failed to log report' });
  }
});

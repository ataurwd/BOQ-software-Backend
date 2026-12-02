import { Router } from 'express';
import mongoose from 'mongoose';
import { Decimal } from 'decimal.js';
import {
  ProjectModel,
  ClientModel,
  SupplierModel,
  ExpenseModel,
  InvoiceModel,
  InvoiceItemModel,
  CreditNoteModel,
  PaymentModel,
  PaymentAllocationModel,
  ChartOfAccountModel,
  BankAccountModel,
  BankReconciliationModel,
  JournalEntryModel,
  JournalEntryLineModel,
  FiscalPeriodModel,
  PurchaseOrderModel,
  OverheadAllocationModel,
  VariationOrderModel,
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
import {
  validateBalancedJournal,
  computeProjectProfitability,
  validatePaymentAllocation,
} from '../../utils/accounting.ts';
import { hasPermission } from '../../utils/rbac.ts';
import {
  assertEnum,
  assertIsoDate,
  optionalIsoDate,
  optionalString,
  optionalStringId,
  parseBoundedNumber,
  parsePagination,
  requireStringId,
} from '../../utils/validation.ts';
import { isExpensePosted, assertOpenFiscalPeriod, runWithIdempotency } from './accounting.helpers.ts';

export const accountingRouter = Router();
accountingRouter.use(requireAuth);

// Executive Dashboard
accountingRouter.get(
  '/dashboard',
  requirePermission('dashboard.view'),
  asyncHandler(async (req: AuthRequest, res) => {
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
      ProjectModel.find({ companyId })
        .select('projectCode name clientId projectType status approvedContractValue estimatedBudget')
        .lean(),
      ExpenseModel.find({ companyId })
        .select('projectId categoryName expenseDate totalAmount paidAmount postingStatus approvalStatus')
        .lean(),
      InvoiceModel.find({ companyId })
        .select('projectId invoiceDate subtotal totalAmount paidAmount')
        .lean(),
      PaymentModel.find({ companyId })
        .select('projectId paymentDate paymentDirection amount')
        .lean(),
      BankAccountModel.find({ companyId }).select('currentBalance').lean(),
      OverheadAllocationModel.find({ companyId }).select('projectId amount').lean(),
      ClientModel.find({ companyId }).select('name').lean(),
      CreditNoteModel.find({ companyId }).select('projectId creditDate amount').lean(),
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
        netProfit: rev - actualCost - ovh,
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

    const canSeeFinancials = hasPermission(u.permissions, 'dashboard.financial', u.roleCode);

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
        monthlySeries: canSeeFinancials ? monthlySeries : [],
        projectComparison: canSeeFinancials ? projectComparison : [],
        expenseByCategory: canSeeFinancials ? expenseByCategory : [],
        paymentStatusBreakdown: canSeeFinancials ? paymentStatusBreakdown : [],
        projectStatusBreakdown,
      },
      filterOptions: {
        projects: allProjects.map((p) => ({ id: p.id, name: p.name, code: p.projectCode, type: p.projectType })),
        clients: allClients.map((c) => ({ id: c.id, name: c.name })),
      },
    });
  })
);

// Invoices
accountingRouter.get(
  '/invoices',
  requirePermission('invoices.view'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const { limit, skip } = parsePagination(req.query as Record<string, unknown>, {
      defaultLimit: 250,
      maxLimit: 500,
    });
    const [invRaw, projRaw, cliRaw] = await Promise.all([
      InvoiceModel.find({ companyId: u.companyId }).sort({ invoiceDate: -1 }).skip(skip).limit(limit).lean(),
      ProjectModel.find({ companyId: u.companyId }).select('name').lean(),
      ClientModel.find({ companyId: u.companyId }).select('name').lean(),
    ]);
    const projMap = new Map(normalizeDocs<any>(projRaw).map((p) => [p.id, p]));
    const cliMap = new Map(normalizeDocs<any>(cliRaw).map((c) => [c.id, c]));

    const rows = normalizeDocs<any>(invRaw).map((i) => {
      const proj = i.projectId ? projMap.get(i.projectId) : null;
      return {
        id: i.id,
        projectId: i.projectId,
        projectName: proj?.name || (i.projectId ? 'Archived Project' : 'Unlinked Project'),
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
    });

    res.json(rows);
  })
);

accountingRouter.post(
  '/invoices',
  requirePermission('invoices.manage'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const projectId = requireStringId(req.body?.projectId, 'projectId');
    const invoiceType = optionalString(req.body?.invoiceType, 'invoiceType', 80, 'Progress Payment');
    const resolvedDate = assertIsoDate(req.body?.invoiceDate, 'invoiceDate', true);
    const resolvedDueDate =
      optionalIsoDate(req.body?.dueDate, 'dueDate') ||
      new Date(Date.now() + 14 * 86400000).toISOString().slice(0, 10);
    const cleanSubtotal = parseBoundedNumber(req.body?.subtotal, 'subtotal', { min: 0.01, max: 1e12 });
    const cleanTaxRate = parseBoundedNumber(req.body?.taxRate, 'taxRate', { min: 0, max: 100, defaultValue: 7.5 });
    const cleanRetention = parseBoundedNumber(req.body?.retentionAmount, 'retentionAmount', {
      min: 0,
      max: cleanSubtotal,
      defaultValue: 0,
    });
    const notes = optionalString(req.body?.notes, 'notes', 2000, '');

    await assertOpenFiscalPeriod(u.companyId, resolvedDate);

    return runWithIdempotency(req, res, u.companyId, 'POST /invoices', async () => {
      const [projRaw, existingCount] = await Promise.all([
        ProjectModel.findOne({ _id: projectId, companyId: u.companyId }).lean(),
        InvoiceModel.countDocuments({ companyId: u.companyId }),
      ]);
      const proj = normalizeDoc<any>(projRaw);
      if (!proj) return { status: 404, body: { error: 'Project not found' } };

      const sub = new Decimal(cleanSubtotal);
      const tax = sub.times(new Decimal(cleanTaxRate)).div(100).toDecimalPlaces(2);
      const ret = new Decimal(cleanRetention);
      const total = sub.plus(tax).minus(ret).toDecimalPlaces(2);
      if (total.lte(0)) {
        return { status: 400, body: { error: 'Invoice total amount must be greater than zero.' } };
      }

      const year = new Date().getUTCFullYear();
      const seq = await nextSequenceNumber(u.companyId, 'INV', year, existingCount + 10);
      const invNum = `INV-${year}-${String(seq).padStart(3, '0')}`;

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
            dueDate: resolvedDueDate,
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
          const creditVat = tax.gt(0) && Boolean(vatAcc);
          const revCredit = creditVat ? sub.minus(ret) : total;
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
              credit: revCredit.toFixed(4),
            },
          ];
          if (creditVat) {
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
  })
);

// Credit Notes
accountingRouter.get(
  '/credit-notes',
  requirePermission('invoices.view'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const [cnRaw, projRaw, cliRaw, invRaw] = await Promise.all([
      CreditNoteModel.find({ companyId: u.companyId }).sort({ creditDate: -1, createdAt: -1 }).lean(),
      ProjectModel.find({ companyId: u.companyId }).select('name').lean(),
      ClientModel.find({ companyId: u.companyId }).select('name').lean(),
      InvoiceModel.find({ companyId: u.companyId }).select('invoiceNumber').lean(),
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
  })
);

accountingRouter.post(
  '/credit-notes',
  requirePermission('invoices.manage'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const invoiceId = optionalStringId(req.body?.invoiceId, 'invoiceId');
    const projectId = optionalStringId(req.body?.projectId, 'projectId');
    const amt = parseBoundedNumber(req.body?.amount, 'amount', { min: 0.01, max: 1e12 });
    const reason = optionalString(req.body?.reason, 'reason', 500, 'Scope reduction / client credit');
    const resolvedDate = assertIsoDate(req.body?.creditDate, 'creditDate', true);
    await assertOpenFiscalPeriod(u.companyId, resolvedDate);

    return runWithIdempotency(req, res, u.companyId, 'POST /credit-notes', async () => {
      let targetProjectId = projectId;
      let targetClientId: string | null = null;
      let targetInvoice: any = null;

      if (invoiceId) {
        const [invRaw, existingCnsRaw] = await Promise.all([
          InvoiceModel.findOne({ _id: invoiceId, companyId: u.companyId }).lean(),
          CreditNoteModel.find({ invoiceId, companyId: u.companyId }).select('amount').lean(),
        ]);
        const inv = normalizeDoc<any>(invRaw);
        if (!inv) return { status: 404, body: { error: 'Referenced invoice not found' } };
        targetInvoice = inv;
        targetProjectId = inv.projectId;
        targetClientId = inv.clientId;
        const alreadyCredited = existingCnsRaw.reduce((s, c: any) => s + Number(c.amount || 0), 0);
        if (alreadyCredited + amt > Number(inv.totalAmount) + 0.01) {
          return {
            status: 400,
            body: {
              error: `Cumulative credit notes (${(alreadyCredited + amt).toFixed(2)}) exceed invoice total (${Number(inv.totalAmount).toFixed(2)}).`,
            },
          };
        }
      } else if (targetProjectId) {
        const proj = normalizeDoc<any>(
          await ProjectModel.findOne({ _id: targetProjectId, companyId: u.companyId }).lean()
        );
        if (!proj) return { status: 404, body: { error: 'Project not found' } };
        targetClientId = proj.clientId;
      }

      const year = new Date().getUTCFullYear();
      const existingCount = await CreditNoteModel.countDocuments({ companyId: u.companyId });
      const seq = await nextSequenceNumber(u.companyId, 'CN', year, existingCount);
      const cnNumber = `CN-${year}-${String(seq).padStart(3, '0')}`;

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
  })
);

// Payments & Allocations
accountingRouter.get(
  '/payments',
  requirePermission('invoices.view'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const { limit, skip } = parsePagination(req.query as Record<string, unknown>, {
      defaultLimit: 250,
      maxLimit: 500,
    });
    const payRaw = await PaymentModel.find({ companyId: u.companyId })
      .sort({ paymentDate: -1 })
      .skip(skip)
      .limit(limit)
      .lean();
    const payIds = payRaw.map((p: any) => String(p._id));
    const [allocRaw, projRaw, cliRaw, supRaw] = await Promise.all([
      payIds.length > 0
        ? PaymentAllocationModel.find({ companyId: u.companyId, paymentId: mongoose.trusted({ $in: payIds }) })
            .select('paymentId allocatedAmount')
            .lean()
        : Promise.resolve([]),
      ProjectModel.find({ companyId: u.companyId }).select('name').lean(),
      ClientModel.find({ companyId: u.companyId }).select('name').lean(),
      SupplierModel.find({ companyId: u.companyId }).select('name').lean(),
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
  })
);

accountingRouter.post(
  '/payments',
  requirePermission('payments.manage'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const projectId = optionalStringId(req.body?.projectId, 'projectId');
    const invoiceId = optionalStringId(req.body?.invoiceId, 'invoiceId');
    const expenseId = optionalStringId(req.body?.expenseId, 'expenseId');
    const bankAccountId = optionalStringId(req.body?.bankAccountId, 'bankAccountId');
    const paymentDirection = assertEnum(
      req.body?.paymentDirection,
      ['Inbound', 'Outbound'] as const,
      'paymentDirection',
      'Inbound'
    );
    const paymentType = optionalString(req.body?.paymentType, 'paymentType', 80, 'Progress Payment');
    const paymentMethod = optionalString(req.body?.paymentMethod, 'paymentMethod', 60, 'Bank Transfer');
    const referenceNumber = optionalString(req.body?.referenceNumber, 'referenceNumber', 100, '');
    const isAdvance = Boolean(req.body?.isAdvance);
    const notes = optionalString(req.body?.notes, 'notes', 2000, '');

    if (invoiceId && expenseId) {
      throw new HttpError(400, 'A single payment cannot target both a client invoice and an expense bill.');
    }
    if (invoiceId && paymentDirection !== 'Inbound') {
      throw new HttpError(400, 'Client invoice settlements must use Inbound paymentDirection.');
    }
    if (expenseId && paymentDirection !== 'Outbound') {
      throw new HttpError(400, 'Supplier/expense settlements must use Outbound paymentDirection.');
    }

    const amt = parseBoundedNumber(req.body?.amount, 'amount', { min: 0.01, max: 1e12 });
    const resolvedDate = assertIsoDate(req.body?.paymentDate, 'paymentDate', true);
    await assertOpenFiscalPeriod(u.companyId, resolvedDate);

    return runWithIdempotency(req, res, u.companyId, 'POST /payments', async () => {
      if (projectId) {
        const proj = await ProjectModel.findOne({ _id: projectId, companyId: u.companyId }).select('_id').lean();
        if (!proj) return { status: 404, body: { error: 'Project not found' } };
      }

      const year = new Date().getUTCFullYear();
      const existingCount = await PaymentModel.countDocuments({ companyId: u.companyId });
      const prefix = paymentDirection === 'Inbound' ? 'RCP' : 'PAY';
      const seq = await nextSequenceNumber(u.companyId, prefix, year, existingCount + 29);
      const payNum = `${prefix}-${year}-${String(seq).padStart(3, '0')}`;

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

        const [banksRaw, coaRaw] = await Promise.all([
          BankAccountModel.find({ companyId: u.companyId }, null, opt).lean(),
          ChartOfAccountModel.find({ companyId: u.companyId }, null, opt).lean(),
        ]);
        const banks = normalizeDocs<any>(banksRaw);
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
            { _id: targetBank.id, companyId: u.companyId },
            { $set: { currentBalance: (Number(targetBank.currentBalance) + delta).toFixed(4) } },
            opt
          );
        }

        const coaRows = normalizeDocs<any>(coaRaw);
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
  })
);

accountingRouter.post(
  '/payments/:id/allocate',
  requirePermission('payments.manage'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    return runWithIdempotency(req, res, u.companyId, `POST /payments/${req.params.id}/allocate`, async () => {
      const rawInput = req.body?.allocations;
      if (!Array.isArray(rawInput) || rawInput.length === 0 || rawInput.length > 100) {
        throw new HttpError(400, 'Between 1 and 100 allocation entries are required.');
      }
      const pay = normalizeDoc<any>(await PaymentModel.findOne({ _id: req.params.id, companyId: u.companyId }).lean());
      if (!pay) throw new HttpError(404, 'Payment record not found');

      const normalizedAllocs = rawInput.map((a: any, idx: number) => {
        const invId = optionalStringId(a?.invoiceId, `allocations[${idx}].invoiceId`);
        const expId = optionalStringId(a?.expenseId, `allocations[${idx}].expenseId`);
        if ((invId && expId) || (!invId && !expId)) {
          throw new HttpError(400, 'Each allocation must target either invoiceId or expenseId (not both).');
        }
        if (invId && pay.paymentDirection !== 'Inbound') {
          throw new HttpError(400, 'Outbound payments cannot be allocated to client invoices.');
        }
        if (expId && pay.paymentDirection !== 'Outbound') {
          throw new HttpError(400, 'Inbound client payments cannot be allocated to supplier expenses.');
        }
        const amount = parseBoundedNumber(a?.amount, `allocations[${idx}].amount`, { min: 0.01, max: 1e12 });
        return { invoiceId: invId, expenseId: expId, amount };
      });

      const [existingAllocsRaw, invRaw, expRaw] = await Promise.all([
        PaymentAllocationModel.find({ paymentId: pay.id, companyId: u.companyId }).lean(),
        InvoiceModel.find({ companyId: u.companyId }).lean(),
        ExpenseModel.find({ companyId: u.companyId }).lean(),
      ]);

      const existingAllocs = normalizeDocs<any>(existingAllocsRaw);
      const alreadyAllocated = existingAllocs.reduce((s, a) => s.plus(new Decimal(a.allocatedAmount)), new Decimal(0));
      const invMap = new Map(normalizeDocs<any>(invRaw).map((i) => [i.id, { ...i }]));
      const expMap = new Map(normalizeDocs<any>(expRaw).map((e) => [e.id, { ...e }]));

      const targets = [];
      for (const a of normalizedAllocs) {
        if (a.invoiceId) {
          const inv = invMap.get(a.invoiceId);
          if (!inv) throw new HttpError(404, 'Target invoice not found');
          targets.push({
            targetId: `inv:${inv.id}`,
            remainingBalance: Math.max(0, Number(inv.totalAmount) - Number(inv.paidAmount)),
            requestedAmount: a.amount,
          });
        } else if (a.expenseId) {
          const exp = expMap.get(a.expenseId);
          if (!exp) throw new HttpError(404, 'Target expense not found');
          targets.push({
            targetId: `exp:${exp.id}`,
            remainingBalance: Math.max(0, Number(exp.totalAmount) - Number(exp.paidAmount)),
            requestedAmount: a.amount,
          });
        }
      }

      const check = validatePaymentAllocation(pay.amount, alreadyAllocated, targets);
      if (!check.valid) throw new HttpError(400, check.error || 'Invalid payment allocation');

      const today = new Date().toISOString().slice(0, 10);
      await assertOpenFiscalPeriod(u.companyId, today);

      await runInTransaction(async (session) => {
        const opt = sessionOpt(session);
        let totalAdvanceCleared = 0;

        for (const a of normalizedAllocs) {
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
            inv.paidAmount = nextPaid.toFixed(4);
            const nextStatus = nextPaid >= Number(inv.totalAmount) - 0.01 ? 'Paid' : 'Partially Paid';
            await InvoiceModel.updateOne(
              { _id: inv.id, companyId: u.companyId },
              { $set: { paidAmount: inv.paidAmount, status: nextStatus } },
              opt
            );
            if (pay.isAdvance) totalAdvanceCleared += amtDec.toNumber();
          } else if (a.expenseId) {
            const exp = expMap.get(a.expenseId)!;
            const nextPaid = Number(exp.paidAmount) + amtDec.toNumber();
            exp.paidAmount = nextPaid.toFixed(4);
            const nextStatus = nextPaid >= Number(exp.totalAmount) - 0.01 ? 'Paid' : 'Partially Paid';
            await ExpenseModel.updateOne(
              { _id: exp.id, companyId: u.companyId },
              { $set: { paidAmount: exp.paidAmount, paymentStatus: nextStatus } },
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

      return { status: 200, body: { ok: true, allocated: check.totalRequested.toNumber() } };
    });
  })
);

// Double-Entry Ledger, Trial Balance, Bank Accounts, Reversal
accountingRouter.get(
  '/ledger',
  requirePermission('ledger.view'),
  asyncHandler(async (req: AuthRequest, res) => {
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

    const linesByEntry = new Map<string, any[]>();
    for (const l of lines) {
      const acc = accMap.get(l.accountId);
      const list = linesByEntry.get(l.journalEntryId) || [];
      list.push({
        ...l,
        accountCode: acc?.code || '',
        accountName: acc?.name || '',
      });
      linesByEntry.set(l.journalEntryId, list);
    }

    const enrichedEntries = entries.map((e) => ({
      ...e,
      lines: linesByEntry.get(e.id) || [],
    }));

    res.json({ accounts: trialBalance, entries: enrichedEntries, banks, reconciliations });
  })
);

accountingRouter.post(
  '/ledger/journal',
  requirePermission('ledger.post'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const voucherType = assertEnum(
      req.body?.voucherType,
      ['Journal', 'Payment', 'Receipt', 'Contra'] as const,
      'voucherType',
      'Journal'
    );
    const resolvedDate = assertIsoDate(req.body?.entryDate, 'entryDate', true);
    const description = optionalString(req.body?.description, 'description', 500, 'Manual Voucher');
    const projectId = optionalStringId(req.body?.projectId, 'projectId');
    const lines = Array.isArray(req.body?.lines) ? req.body.lines : [];
    if (lines.length > 100) throw new HttpError(400, 'Manual journal entry cannot exceed 100 lines.');

    await assertOpenFiscalPeriod(u.companyId, resolvedDate);

    if (projectId) {
      const proj = await ProjectModel.findOne({ _id: projectId, companyId: u.companyId }).select('_id').lean();
      if (!proj) throw new HttpError(404, 'Referenced project not found');
    }

    const validation = validateBalancedJournal(lines);
    if (!validation.valid) {
      throw new HttpError(400, validation.error || 'Unbalanced journal entry');
    }

    // Verify every referenced accountId belongs to this company's Chart of Accounts
    const uniqueAccountIds = Array.from(new Set(lines.map((l: any) => requireStringId(l.accountId, 'accountId'))));
    const foundAccounts = await ChartOfAccountModel.find({
      companyId: u.companyId,
      _id: mongoose.trusted({ $in: uniqueAccountIds }),
    })
      .select('_id')
      .lean();
    if (foundAccounts.length !== uniqueAccountIds.length) {
      throw new HttpError(400, 'One or more journal lines reference an invalid or unauthorized Chart of Account ID.');
    }

    const year = new Date().getUTCFullYear();
    const existingCount = await JournalEntryModel.countDocuments({ companyId: u.companyId });
    const vPrefix = voucherType === 'Payment' ? 'PV' : voucherType === 'Receipt' ? 'RV' : voucherType === 'Contra' ? 'CV' : 'JV';
    const seq = await nextSequenceNumber(u.companyId, vPrefix, year, existingCount + 49);
    const voucherNumber = `${vPrefix}-${year}-${String(seq).padStart(3, '0')}`;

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
  })
);

accountingRouter.post(
  '/ledger/journal/:id/reverse',
  requirePermission('ledger.post'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const orig = normalizeDoc<any>(
      await JournalEntryModel.findOne({ _id: req.params.id, companyId: u.companyId }).lean()
    );
    if (!orig) throw new HttpError(404, 'Journal entry not found');
    if (orig.status === 'Reversed') throw new HttpError(409, 'Journal entry already reversed');

    const today = new Date().toISOString().slice(0, 10);
    await assertOpenFiscalPeriod(u.companyId, today);

    const origLines = normalizeDocs<any>(
      await JournalEntryLineModel.find({ journalEntryId: orig.id, companyId: u.companyId }).lean()
    );

    const reversal = await runInTransaction(async (session) => {
      const opt = sessionOpt(session);
      await JournalEntryModel.updateOne({ _id: orig.id, companyId: u.companyId }, { $set: { status: 'Reversed' } }, opt);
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
  })
);

// Profitability Summary
accountingRouter.get(
  '/profitability',
  requirePermission('profitability.view'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const [projRaw, expRaw, invRaw, payRaw, poRaw, ovhRaw, voRaw, creditRaw] = await Promise.all([
      ProjectModel.find({ companyId: u.companyId }).lean(),
      ExpenseModel.find({ companyId: u.companyId })
        .select('projectId totalAmount paidAmount postingStatus approvalStatus')
        .lean(),
      InvoiceModel.find({ companyId: u.companyId }).select('projectId subtotal totalAmount paidAmount').lean(),
      PaymentModel.find({ companyId: u.companyId }).select('projectId paymentDirection amount').lean(),
      PurchaseOrderModel.find({ companyId: u.companyId }).select('projectId status totalAmount').lean(),
      OverheadAllocationModel.find({ companyId: u.companyId }).select('projectId amount').lean(),
      VariationOrderModel.find({ companyId: u.companyId })
        .select('projectId status variationType additionalSelling additionalCost')
        .lean(),
      CreditNoteModel.find({ companyId: u.companyId }).select('projectId amount').lean(),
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
  })
);

// Fiscal Periods
accountingRouter.get(
  '/fiscal-periods',
  requirePermission('ledger.view'),
  asyncHandler(async (req: AuthRequest, res) => {
    const rows = await FiscalPeriodModel.find({ companyId: req.authUser!.companyId }).sort({ startDate: -1 }).lean();
    res.json(normalizeDocs(rows));
  })
);

accountingRouter.post(
  '/fiscal-periods',
  requirePermission('ledger.post'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const name = optionalString(req.body?.name, 'name', 120);
    const startDate = assertIsoDate(req.body?.startDate, 'startDate', false);
    const endDate = assertIsoDate(req.body?.endDate, 'endDate', false);
    if (!name) {
      throw new HttpError(400, 'Period name is required');
    }
    if (startDate > endDate) {
      throw new HttpError(400, 'Fiscal period startDate must be on or before endDate');
    }
    const created = await createDoc(FiscalPeriodModel, {
      companyId: u.companyId,
      name,
      startDate,
      endDate,
      isClosed: false,
    });
    res.status(201).json(created);
  })
);

accountingRouter.patch(
  '/fiscal-periods/:id/toggle',
  requirePermission('ledger.post'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const period = normalizeDoc<any>(
      await FiscalPeriodModel.findOne({ _id: req.params.id, companyId: u.companyId }).lean()
    );
    if (!period) throw new HttpError(404, 'Fiscal period not found');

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
  })
);

// Financial Statements
accountingRouter.get(
  '/financial-statements',
  requirePermission('ledger.view'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const fromDate = String(req.query.from || '');
    const toDate = String(req.query.to || '');
    const projectFilter = String(req.query.projectId || 'all');

    const [accRaw, entryRaw, lineRaw, bankRaw] = await Promise.all([
      ChartOfAccountModel.find({ companyId: u.companyId }).sort({ code: 1 }).lean(),
      JournalEntryModel.find({ companyId: u.companyId }).select('projectId entryDate').lean(),
      JournalEntryLineModel.find({ companyId: u.companyId }).select('journalEntryId accountId projectId debit credit').lean(),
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
      const net =
        a.normalBalance === 'Debit' ? Number((totalDr - totalCr).toFixed(2)) : Number((totalCr - totalDr).toFixed(2));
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
  })
);

// Delete Invoice
accountingRouter.delete(
  '/invoices/:id',
  requirePermission('invoices.manage'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const inv = normalizeDoc<any>(
      await InvoiceModel.findOne({ _id: req.params.id, companyId: u.companyId }).lean()
    );
    if (!inv) throw new HttpError(404, 'Invoice not found');
    await assertOpenFiscalPeriod(u.companyId, inv.invoiceDate);

    await runInTransaction(async (session) => {
      const opt = sessionOpt(session);
      const jes = normalizeDocs<any>(
        await JournalEntryModel.find(
          { companyId: u.companyId, referenceType: 'Invoice', referenceId: inv.id },
          null,
          opt
        ).lean()
      );
      const jeIds = jes.map((j) => j.id);

      await Promise.all([
        jeIds.length > 0
          ? JournalEntryLineModel.deleteMany({ companyId: u.companyId, journalEntryId: mongoose.trusted({ $in: jeIds }) }, opt)
          : Promise.resolve(),
        jeIds.length > 0
          ? JournalEntryModel.deleteMany({ companyId: u.companyId, _id: mongoose.trusted({ $in: jeIds }) }, opt)
          : Promise.resolve(),
        PaymentAllocationModel.deleteMany({ companyId: u.companyId, invoiceId: inv.id }, opt),
        CreditNoteModel.updateMany({ companyId: u.companyId, invoiceId: inv.id }, { $set: { invoiceId: null } }, opt),
        InvoiceItemModel.deleteMany({ companyId: u.companyId, invoiceId: inv.id }, opt),
        InvoiceModel.deleteOne({ _id: inv.id, companyId: u.companyId }, opt),
        createDoc(
          AuditLogModel,
          {
            companyId: u.companyId,
            userId: u.userId,
            userEmail: u.email,
            action: 'INVOICE_DELETED',
            entityType: 'invoice',
            entityId: inv.id,
            newValueJson: { invoiceNumber: inv.invoiceNumber, totalAmount: inv.totalAmount },
          },
          session
        ),
      ]);
    });

    res.json({ ok: true, id: inv.id });
  })
);

// Delete Credit Note
accountingRouter.delete(
  '/credit-notes/:id',
  requirePermission('invoices.manage'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const cn = normalizeDoc<any>(
      await CreditNoteModel.findOne({ _id: req.params.id, companyId: u.companyId }).lean()
    );
    if (!cn) throw new HttpError(404, 'Credit note not found');
    await assertOpenFiscalPeriod(u.companyId, cn.creditDate);

    await runInTransaction(async (session) => {
      const opt = sessionOpt(session);
      const jes = normalizeDocs<any>(
        await JournalEntryModel.find(
          { companyId: u.companyId, referenceType: 'CreditNote', referenceId: cn.id },
          null,
          opt
        ).lean()
      );
      const jeIds = jes.map((j) => j.id);

      await Promise.all([
        jeIds.length > 0
          ? JournalEntryLineModel.deleteMany({ companyId: u.companyId, journalEntryId: mongoose.trusted({ $in: jeIds }) }, opt)
          : Promise.resolve(),
        jeIds.length > 0
          ? JournalEntryModel.deleteMany({ companyId: u.companyId, _id: mongoose.trusted({ $in: jeIds }) }, opt)
          : Promise.resolve(),
        CreditNoteModel.deleteOne({ _id: cn.id, companyId: u.companyId }, opt),
        createDoc(
          AuditLogModel,
          {
            companyId: u.companyId,
            userId: u.userId,
            userEmail: u.email,
            action: 'CREDIT_NOTE_DELETED',
            entityType: 'credit_note',
            entityId: cn.id,
            newValueJson: { creditNoteNumber: cn.creditNoteNumber, amount: cn.amount },
          },
          session
        ),
      ]);
    });

    res.json({ ok: true, id: cn.id });
  })
);

// Delete Payment (reverses invoice/expense paid amounts, bank balance, and GL entries)
accountingRouter.delete(
  '/payments/:id',
  requirePermission('payments.manage'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const pay = normalizeDoc<any>(
      await PaymentModel.findOne({ _id: req.params.id, companyId: u.companyId }).lean()
    );
    if (!pay) throw new HttpError(404, 'Payment not found');
    await assertOpenFiscalPeriod(u.companyId, pay.paymentDate);

    await runInTransaction(async (session) => {
      const opt = sessionOpt(session);
      const [allocRaw, jeRaw] = await Promise.all([
        PaymentAllocationModel.find({ companyId: u.companyId, paymentId: pay.id }, null, opt).lean(),
        JournalEntryModel.find(
          {
            companyId: u.companyId,
            referenceId: pay.id,
            referenceType: mongoose.trusted({ $in: ['Payment', 'PaymentAllocation'] }),
          },
          null,
          opt
        ).lean(),
      ]);

      const allocs = normalizeDocs<any>(allocRaw);
      const jes = normalizeDocs<any>(jeRaw);

      for (const a of allocs) {
        const allocAmt = Number(a.allocatedAmount || 0);
        if (a.invoiceId) {
          const inv = normalizeDoc<any>(
            await InvoiceModel.findOne({ _id: a.invoiceId, companyId: u.companyId }, null, opt).lean()
          );
          if (inv) {
            const nextPaid = Math.max(0, Number(inv.paidAmount || 0) - allocAmt);
            const nextStatus =
              nextPaid <= 0.01 ? 'Issued' : nextPaid >= Number(inv.totalAmount) - 0.01 ? 'Paid' : 'Partially Paid';
            await InvoiceModel.updateOne(
              { _id: inv.id, companyId: u.companyId },
              { $set: { paidAmount: nextPaid.toFixed(4), status: nextStatus } },
              opt
            );
          }
        }
        if (a.expenseId) {
          const exp = normalizeDoc<any>(
            await ExpenseModel.findOne({ _id: a.expenseId, companyId: u.companyId }, null, opt).lean()
          );
          if (exp) {
            const nextPaid = Math.max(0, Number(exp.paidAmount || 0) - allocAmt);
            const nextStatus =
              nextPaid <= 0.01 ? 'Unpaid' : nextPaid >= Number(exp.totalAmount) - 0.01 ? 'Paid' : 'Partially Paid';
            await ExpenseModel.updateOne(
              { _id: exp.id, companyId: u.companyId },
              { $set: { paidAmount: nextPaid.toFixed(4), paymentStatus: nextStatus } },
              opt
            );
          }
        }
      }

      if (pay.bankAccountId) {
        const bank = normalizeDoc<any>(
          await BankAccountModel.findOne({ _id: pay.bankAccountId, companyId: u.companyId }, null, opt).lean()
        );
        if (bank) {
          const reverseDelta = pay.paymentDirection === 'Inbound' ? -Number(pay.amount || 0) : Number(pay.amount || 0);
          await BankAccountModel.updateOne(
            { _id: bank.id, companyId: u.companyId },
            { $set: { currentBalance: (Number(bank.currentBalance || 0) + reverseDelta).toFixed(4) } },
            opt
          );
        }
      }

      const jeIds = jes.map((j) => j.id);
      await Promise.all([
        jeIds.length > 0
          ? JournalEntryLineModel.deleteMany({ companyId: u.companyId, journalEntryId: mongoose.trusted({ $in: jeIds }) }, opt)
          : Promise.resolve(),
        jeIds.length > 0
          ? JournalEntryModel.deleteMany({ companyId: u.companyId, _id: mongoose.trusted({ $in: jeIds }) }, opt)
          : Promise.resolve(),
        PaymentAllocationModel.deleteMany({ companyId: u.companyId, paymentId: pay.id }, opt),
        PaymentModel.deleteOne({ _id: pay.id, companyId: u.companyId }, opt),
        createDoc(
          AuditLogModel,
          {
            companyId: u.companyId,
            userId: u.userId,
            userEmail: u.email,
            action: 'PAYMENT_DELETED',
            entityType: 'payment',
            entityId: pay.id,
            newValueJson: { paymentNumber: pay.paymentNumber, amount: pay.amount },
          },
          session
        ),
      ]);
    });

    res.json({ ok: true, id: pay.id });
  })
);

// Delete Journal Voucher
accountingRouter.delete(
  '/ledger/journal/:id',
  requirePermission('ledger.post'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const je = normalizeDoc<any>(
      await JournalEntryModel.findOne({ _id: req.params.id, companyId: u.companyId }).lean()
    );
    if (!je) throw new HttpError(404, 'Journal entry not found');
    await assertOpenFiscalPeriod(u.companyId, je.entryDate);

    await runInTransaction(async (session) => {
      const opt = sessionOpt(session);
      await Promise.all([
        JournalEntryModel.updateMany(
          { companyId: u.companyId, reversedEntryId: je.id },
          { $set: { reversedEntryId: null } },
          opt
        ),
        JournalEntryLineModel.deleteMany({ companyId: u.companyId, journalEntryId: je.id }, opt),
        JournalEntryModel.deleteOne({ _id: je.id, companyId: u.companyId }, opt),
        createDoc(
          AuditLogModel,
          {
            companyId: u.companyId,
            userId: u.userId,
            userEmail: u.email,
            action: 'JOURNAL_ENTRY_DELETED',
            entityType: 'journal_entry',
            entityId: je.id,
            newValueJson: { voucherNumber: je.voucherNumber, description: je.description },
          },
          session
        ),
      ]);
    });

    res.json({ ok: true, id: je.id });
  })
);

// Delete Bank Account
accountingRouter.delete(
  '/ledger/banks/:id',
  requirePermission('ledger.post'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const bank = normalizeDoc<any>(
      await BankAccountModel.findOne({ _id: req.params.id, companyId: u.companyId }).lean()
    );
    if (!bank) throw new HttpError(404, 'Bank account not found');

    await runInTransaction(async (session) => {
      const opt = sessionOpt(session);
      await Promise.all([
        PaymentModel.updateMany({ companyId: u.companyId, bankAccountId: bank.id }, { $set: { bankAccountId: null } }, opt),
        BankReconciliationModel.deleteMany({ companyId: u.companyId, bankAccountId: bank.id }, opt),
        BankAccountModel.deleteOne({ _id: bank.id, companyId: u.companyId }, opt),
        createDoc(
          AuditLogModel,
          {
            companyId: u.companyId,
            userId: u.userId,
            userEmail: u.email,
            action: 'BANK_ACCOUNT_DELETED',
            entityType: 'bank_account',
            entityId: bank.id,
            newValueJson: { accountName: bank.accountName, accountCode: bank.accountCode },
          },
          session
        ),
      ]);
    });

    res.json({ ok: true, id: bank.id });
  })
);

// Delete Fiscal Period
accountingRouter.delete(
  '/fiscal-periods/:id',
  requirePermission('ledger.post'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const period = normalizeDoc<any>(
      await FiscalPeriodModel.findOne({ _id: req.params.id, companyId: u.companyId }).lean()
    );
    if (!period) throw new HttpError(404, 'Fiscal period not found');

    await Promise.all([
      FiscalPeriodModel.deleteOne({ _id: period.id, companyId: u.companyId }),
      createDoc(AuditLogModel, {
        companyId: u.companyId,
        userId: u.userId,
        userEmail: u.email,
        action: 'FISCAL_PERIOD_DELETED',
        entityType: 'fiscal_period',
        entityId: period.id,
        newValueJson: { name: period.name },
      }),
    ]);

    res.json({ ok: true, id: period.id });
  })
);

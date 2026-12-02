import { Router } from 'express';
import mongoose from 'mongoose';
import { Decimal } from 'decimal.js';
import {
  ExpenseModel,
  ExpenseApprovalModel,
  PurchaseOrderModel,
  PurchaseOrderItemModel,
  ProjectModel,
  SupplierModel,
  ContractorModel,
  ChartOfAccountModel,
  BankAccountModel,
  JournalEntryModel,
  JournalEntryLineModel,
  PaymentAllocationModel,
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
  assertEnum,
  assertIsoDate,
  optionalIsoDate,
  optionalString,
  optionalStringId,
  parseBoundedNumber,
  parsePagination,
  requireStringId,
} from '../../utils/validation.ts';
import { isExpensePosted, assertOpenFiscalPeriod, runWithIdempotency } from '../accounting/accounting.helpers.ts';

export const procurementRouter = Router();
procurementRouter.use(requireAuth);

// Expenses & Approval Workflow + Double-Entry Posting
procurementRouter.get(
  '/expenses',
  requirePermission('expenses.view'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const { limit, skip } = parsePagination(req.query as Record<string, unknown>, {
      defaultLimit: 250,
      maxLimit: 500,
    });
    const [expRaw, projRaw, supRaw, conRaw] = await Promise.all([
      ExpenseModel.find({ companyId: u.companyId }).sort({ expenseDate: -1, createdAt: -1 }).skip(skip).limit(limit).lean(),
      ProjectModel.find({ companyId: u.companyId }).select('name').lean(),
      SupplierModel.find({ companyId: u.companyId }).select('name').lean(),
      ContractorModel.find({ companyId: u.companyId }).select('name').lean(),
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
  })
);

procurementRouter.post(
  '/expenses',
  requirePermission('expenses.create'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const projectId = optionalStringId(req.body?.projectId, 'projectId');
    const supplierId = optionalStringId(req.body?.supplierId, 'supplierId');
    const contractorId = optionalStringId(req.body?.contractorId, 'contractorId');
    const categoryName = optionalString(req.body?.categoryName, 'categoryName', 100, 'Material Purchase');
    const invoiceNumber = optionalString(req.body?.invoiceNumber, 'invoiceNumber', 80, '');
    const expenseDate = assertIsoDate(req.body?.expenseDate, 'expenseDate', true);
    const description = optionalString(req.body?.description, 'description', 500, '');
    const paymentMethod = optionalString(req.body?.paymentMethod, 'paymentMethod', 60, 'Bank Transfer');
    const isCreditPurchase = Boolean(req.body?.isCreditPurchase);
    const remarks = optionalString(req.body?.remarks, 'remarks', 1000, '');

    const cleanAmount = parseBoundedNumber(req.body?.amount, 'amount', { min: 0.01, max: 1e12 });
    const cleanVatAmount = parseBoundedNumber(req.body?.vatAmount, 'vatAmount', {
      min: 0,
      max: 1e12,
      defaultValue: 0,
    });
    if (!description) {
      throw new HttpError(400, 'Description and positive amount are required');
    }

    // Verify secondary foreign keys belong to this tenant
    if (supplierId) {
      const sup = await SupplierModel.findOne({ _id: supplierId, companyId: u.companyId }).select('_id').lean();
      if (!sup) throw new HttpError(404, 'Supplier not found');
    }
    if (contractorId) {
      const con = await ContractorModel.findOne({ _id: contractorId, companyId: u.companyId }).select('_id').lean();
      if (!con) throw new HttpError(404, 'Contractor not found');
    }

    if (invoiceNumber && supplierId) {
      const dup = await ExpenseModel.findOne({
        companyId: u.companyId,
        supplierId,
        invoiceNumber,
      })
        .select('_id')
        .lean();
      if (dup) {
        throw new HttpError(
          409,
          `Duplicate invoice "${invoiceNumber}" detected for this supplier. Financial double-posting blocked.`
        );
      }
    }

    let budgetWarning: string | null = null;
    if (projectId) {
      const [projRaw, projExpsRaw] = await Promise.all([
        ProjectModel.findOne({ _id: projectId, companyId: u.companyId }).select('estimatedBudget').lean(),
        ExpenseModel.find({ projectId, companyId: u.companyId }).select('totalAmount').lean(),
      ]);
      const proj = normalizeDoc<any>(projRaw);
      if (!proj) throw new HttpError(404, 'Project not found');
      const projExps = normalizeDocs<any>(projExpsRaw);
      const currentTotal = projExps.reduce((s, e) => s + Number(e.totalAmount), 0);
      const newTotal = currentTotal + cleanAmount + cleanVatAmount;
      if (Number(proj.estimatedBudget) > 0 && newTotal > Number(proj.estimatedBudget)) {
        budgetWarning = `Budget Alert: Project cumulative expenses (${newTotal.toFixed(2)}) exceed estimated budget (${Number(proj.estimatedBudget).toFixed(2)}).`;
      }
    }

    const year = new Date().getUTCFullYear();
    const existingCount = await ExpenseModel.countDocuments({ companyId: u.companyId });
    const seq = await nextSequenceNumber(u.companyId, 'EXP', year, existingCount + 100);
    const expenseCode = `EXP-${year}-${String(seq).padStart(3, '0')}`;
    const totalAmt = new Decimal(cleanAmount).plus(cleanVatAmount);

    const created = await createDoc<any>(ExpenseModel, {
      companyId: u.companyId,
      projectId,
      categoryName,
      supplierId,
      contractorId,
      expenseCode,
      invoiceNumber,
      expenseDate,
      description,
      amount: new Decimal(cleanAmount).toFixed(4),
      vatAmount: new Decimal(cleanVatAmount).toFixed(4),
      totalAmount: totalAmt.toFixed(4),
      paidAmount: '0',
      paymentMethod: isCreditPurchase ? 'Supplier Credit' : paymentMethod,
      paymentStatus: 'Unpaid',
      approvalStatus: 'Submitted',
      isCreditPurchase,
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
  })
);

procurementRouter.patch(
  '/expenses/:id/workflow',
  requirePermission('expenses.approve'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const action = assertEnum(req.body?.action, ['Approve', 'Reject', 'Post', 'Pay'] as const, 'action');
    const comments = optionalString(req.body?.comments, 'comments', 500, '');
    return runWithIdempotency(req, res, u.companyId, `PATCH /expenses/${req.params.id}/workflow:${action}`, async () => {
      const exp = normalizeDoc<any>(
        await ExpenseModel.findOne({ _id: req.params.id, companyId: u.companyId }).lean()
      );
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
          else if (
            exp.categoryName.includes('Electrical') ||
            exp.categoryName.includes('Plumbing') ||
            exp.categoryName.includes('Civil')
          ) {
            debitCode = '5030';
          } else if (exp.categoryName.includes('Overhead')) {
            debitCode = '6010';
          }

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
                { _id: bank.id, companyId: u.companyId },
                { $set: { currentBalance: (Number(bank.currentBalance) - remainingAmt).toFixed(4) } },
                opt
              );
            }

            return normalizeDoc<any>(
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
                description:
                  exp.isCreditPurchase && action === 'Post' ? 'Credited to Payable' : `Paid via ${exp.paymentMethod}`,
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
                { _id: bank.id, companyId: u.companyId },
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

          await Promise.all([
            createDoc(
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
            ),
            createDoc(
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
            ),
          ]);

          return resExp;
        }

        return exp;
      });

      return { status: 200, body: updated };
    });
  })
);

// Purchase Orders
procurementRouter.get(
  '/purchase-orders',
  requirePermission('projects.view'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const [poRaw, projRaw, supRaw] = await Promise.all([
      PurchaseOrderModel.find({ companyId: u.companyId }).sort({ poDate: -1 }).lean(),
      ProjectModel.find({ companyId: u.companyId }).select('name').lean(),
      SupplierModel.find({ companyId: u.companyId }).select('name').lean(),
    ]);
    const projMap = new Map(normalizeDocs<any>(projRaw).map((p) => [p.id, p]));
    const supMap = new Map(normalizeDocs<any>(supRaw).map((s) => [s.id, s]));

    const rows = normalizeDocs<any>(poRaw).map((po) => {
      const proj = po.projectId ? projMap.get(po.projectId) : null;
      return {
        id: po.id,
        projectId: po.projectId,
        projectName: proj?.name || (po.projectId ? 'Archived Project' : 'Unlinked Project'),
        supplierId: po.supplierId,
        supplierName: po.supplierId ? supMap.get(po.supplierId)?.name ?? null : null,
        poNumber: po.poNumber,
        poDate: po.poDate,
        expectedDate: po.expectedDate,
        status: po.status,
        totalAmount: po.totalAmount,
        notes: po.notes,
      };
    });

    res.json(rows);
  })
);

procurementRouter.post(
  '/purchase-orders',
  requirePermission('projects.edit'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const projectId = requireStringId(req.body?.projectId, 'projectId');
    const supplierId = optionalStringId(req.body?.supplierId, 'supplierId');
    const expectedDate = optionalIsoDate(req.body?.expectedDate, 'expectedDate');
    const notes = optionalString(req.body?.notes, 'notes', 2000, '');
    const rawItems = Array.isArray(req.body?.items) ? req.body.items : [];
    if (rawItems.length > 200) throw new HttpError(400, 'Purchase order cannot exceed 200 line items');

    const [proj, sup, existingCount] = await Promise.all([
      ProjectModel.findOne({ _id: projectId, companyId: u.companyId }).select('_id').lean(),
      supplierId
        ? SupplierModel.findOne({ _id: supplierId, companyId: u.companyId }).select('_id').lean()
        : Promise.resolve(true),
      PurchaseOrderModel.countDocuments({ companyId: u.companyId }),
    ]);
    if (!proj) throw new HttpError(404, 'Project not found');
    if (supplierId && !sup) throw new HttpError(404, 'Supplier not found');

    const validatedItems = rawItems.map((it: any, idx: number) => {
      const qty = parseBoundedNumber(it?.quantity ?? 1, `items[${idx}].quantity`, { min: 0.0001, max: 1e9 });
      const unitRate = parseBoundedNumber(it?.unitRate ?? 0, `items[${idx}].unitRate`, { min: 0, max: 1e12 });
      return {
        description: optionalString(it?.description, `items[${idx}].description`, 300, 'Material Item'),
        unit: optionalString(it?.unit, `items[${idx}].unit`, 32, 'SFT'),
        quantity: qty,
        unitRate,
        totalAmount: new Decimal(qty).times(unitRate),
      };
    });

    const year = new Date().getUTCFullYear();
    const seq = await nextSequenceNumber(u.companyId, 'PO', year, existingCount + 44);
    const poNumber = `PO-${year}-${String(seq).padStart(3, '0')}`;
    const total = validatedItems.reduce((s, it) => s.plus(it.totalAmount), new Decimal(0));

    const created = await runInTransaction(async (session) => {
      const po = await createDoc<any>(
        PurchaseOrderModel,
        {
          companyId: u.companyId,
          projectId,
          supplierId,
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

      if (validatedItems.length > 0) {
        await insertManyDocs(
          PurchaseOrderItemModel,
          validatedItems.map((it) => ({
            companyId: u.companyId,
            purchaseOrderId: po.id,
            description: it.description,
            unit: it.unit,
            quantity: String(it.quantity),
            unitRate: String(it.unitRate),
            totalAmount: it.totalAmount.toFixed(4),
          })),
          session
        );
      }
      return po;
    });

    res.status(201).json(created);
  })
);

procurementRouter.delete(
  '/purchase-orders/:id',
  requirePermission('projects.edit'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const po = normalizeDoc<any>(
      await PurchaseOrderModel.findOne({ _id: req.params.id, companyId: u.companyId }).lean()
    );
    if (!po) throw new HttpError(404, 'Purchase order not found');

    await runInTransaction(async (session) => {
      const opt = sessionOpt(session);
      await Promise.all([
        PurchaseOrderItemModel.deleteMany({ purchaseOrderId: po.id, companyId: u.companyId }, opt),
        PurchaseOrderModel.deleteOne({ _id: po.id, companyId: u.companyId }, opt),
        createDoc(
          AuditLogModel,
          {
            companyId: u.companyId,
            userId: u.userId,
            userEmail: u.email,
            action: 'PO_DELETED',
            entityType: 'purchase_order',
            entityId: po.id,
            newValueJson: { poNumber: po.poNumber, totalAmount: po.totalAmount },
          },
          session
        ),
      ]);
    });

    res.json({ ok: true, id: po.id });
  })
);

procurementRouter.delete(
  '/expenses/:id',
  requirePermission('expenses.create'),
  asyncHandler(async (req: AuthRequest, res) => {
    const u = req.authUser!;
    const exp = normalizeDoc<any>(
      await ExpenseModel.findOne({ _id: req.params.id, companyId: u.companyId }).lean()
    );
    if (!exp) throw new HttpError(404, 'Expense not found');

    const isFinalized =
      isExpensePosted(exp) || exp.approvalStatus === 'Approved' || Number(exp.paidAmount || 0) > 0;
    if (isFinalized && !hasPermission(u.permissions, 'expenses.approve', u.roleCode)) {
      throw new HttpError(
        403,
        'Deleting an approved, posted, or paid expense requires expense approval permission.'
      );
    }
    if (isExpensePosted(exp)) {
      await assertOpenFiscalPeriod(u.companyId, exp.expenseDate);
    }

    await runInTransaction(async (session) => {
      const opt = sessionOpt(session);
      const [allocRaw, jeRaw] = await Promise.all([
        PaymentAllocationModel.find({ companyId: u.companyId, expenseId: exp.id }, null, opt).lean(),
        JournalEntryModel.find(
          {
            companyId: u.companyId,
            referenceId: exp.id,
            referenceType: mongoose.trusted({ $in: ['Expense', 'ExpenseSettlement'] }),
          },
          null,
          opt
        ).lean(),
      ]);

      const allocs = normalizeDocs<any>(allocRaw);
      const jes = normalizeDocs<any>(jeRaw);
      const allocSum = allocs.reduce((s, a) => s + Number(a.allocatedAmount || 0), 0);
      const directPaid = Math.max(0, Number(exp.paidAmount || 0) - allocSum);

      if (isExpensePosted(exp) && directPaid > 0.001) {
        let payChannelCode = '1020';
        if (exp.paymentMethod === 'Cash') payChannelCode = '1010';
        else if (exp.paymentMethod === 'bKash') payChannelCode = '1030';
        else if (exp.paymentMethod === 'Nagad') payChannelCode = '1035';

        const bank = normalizeDoc<any>(
          await BankAccountModel.findOne({ companyId: u.companyId, accountCode: payChannelCode }, null, opt).lean()
        );
        if (bank) {
          await BankAccountModel.updateOne(
            { _id: bank.id, companyId: u.companyId },
            { $set: { currentBalance: (Number(bank.currentBalance) + directPaid).toFixed(4) } },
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
        PaymentAllocationModel.deleteMany({ companyId: u.companyId, expenseId: exp.id }, opt),
        ExpenseApprovalModel.deleteMany({ companyId: u.companyId, expenseId: exp.id }, opt),
        ExpenseModel.deleteOne({ _id: exp.id, companyId: u.companyId }, opt),
        createDoc(
          AuditLogModel,
          {
            companyId: u.companyId,
            userId: u.userId,
            userEmail: u.email,
            action: 'EXPENSE_DELETED',
            entityType: 'expense',
            entityId: exp.id,
            newValueJson: { expenseCode: exp.expenseCode, totalAmount: exp.totalAmount },
          },
          session
        ),
      ]);
    });

    res.json({ ok: true, id: exp.id });
  })
);

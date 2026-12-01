import test from 'node:test';
import assert from 'node:assert/strict';
import {
  formatBDT,
  amountInWordsEN,
  amountInWordsBN,
  validateBalancedJournal,
  computeProjectProfitability,
  validatePaymentAllocation,
  isDateInClosedFiscalPeriod,
} from './accounting.ts';

test('BDT currency formatting uses South Asian Lakh-Crore grouping', () => {
  assert.equal(formatBDT(82833.33), '৳ 82,833.33');
  assert.equal(formatBDT(1250000), '৳ 12,50,000.00');
  assert.equal(formatBDT(24560500.5), '৳ 2,45,60,500.50');
});

test('Amount in words converts BDT correctly in English and Bangla', () => {
  assert.equal(
    amountInWordsEN(82833.33),
    'Eighty-Two Thousand Eight Hundred Thirty-Three Taka and Thirty-Three Paisa Only'
  );
  assert.equal(amountInWordsEN(150000), 'One Lakh Fifty Thousand Taka Only');
  assert.ok(amountInWordsBN(82833).includes('টাকা মাত্র'));
});

test('Double-entry journal validation rejects unbalanced, single-line, and dual-sided lines', () => {
  const bad = validateBalancedJournal([
    { accountId: 'a1', debit: 5000, credit: 0 },
    { accountId: 'a2', debit: 0, credit: 4999 },
  ]);
  assert.equal(bad.valid, false);

  const bothSides = validateBalancedJournal([
    { accountId: 'a1', debit: 5000, credit: 5000 },
    { accountId: 'a2', debit: 0, credit: 0 },
  ]);
  assert.equal(bothSides.valid, false);

  const good = validateBalancedJournal([
    { accountId: 'a1', debit: 82833.33, credit: 0 },
    { accountId: 'a2', debit: 0, credit: 82833.33 },
  ]);
  assert.equal(good.valid, true);
  assert.equal(good.totalDebit.toNumber(), 82833.33);
});

test('Project profitability separates advances from earned revenue, avoids double-counting, and returns N/A on zero denominators', () => {
  const prof = computeProjectProfitability({
    approvedContractValue: 2000000,
    approvedVariationsSelling: 250000,
    boqEstimatedCost: 1300000,
    approvedVariationsCost: 150000,
    recognizedRevenue: 1200000,
    issuedInvoices: 1400000,
    appliedClientPayments: 1000000,
    totalClientCashCollected: 1300000,
    creditNotesAmount: 50000,
    actualDirectCost: 800000,
    actualCashPaidOut: 650000,
    committedPoRemaining: 200000,
    allocatedOverheads: 50000,
  });

  assert.equal(prof.revisedContractRevenue, 2250000);
  assert.equal(prof.estimatedDirectCost, 1450000);
  assert.equal(prof.estimatedProfit, 800000);
  assert.equal(prof.clientAdvanceLiability, 300000);
  assert.equal(prof.outstandingClientBalance, 350000);
  assert.equal(prof.actualGrossProfit, 400000);
  assert.equal(prof.actualNetProfit, 350000);
  assert.equal(prof.budgetVariance, 650000);
  assert.equal(prof.forecastCostAtCompletion, 1450000);

  const emptyProf = computeProjectProfitability({
    approvedContractValue: 0,
    approvedVariationsSelling: 0,
    boqEstimatedCost: 0,
    approvedVariationsCost: 0,
    recognizedRevenue: 0,
    issuedInvoices: 0,
    appliedClientPayments: 0,
    totalClientCashCollected: 0,
    creditNotesAmount: 0,
    actualDirectCost: 0,
    actualCashPaidOut: 0,
    committedPoRemaining: 0,
    allocatedOverheads: 0,
  });
  assert.equal(emptyProf.marginDisplay, 'N/A');
  assert.equal(emptyProf.markupDisplay, 'N/A');
});

test('Payment allocation validator rejects over-allocation and overpayment', () => {
  const ok = validatePaymentAllocation(500000, 100000, [
    { targetId: 'inv-1', remainingBalance: 250000, requestedAmount: 250000 },
    { targetId: 'inv-2', remainingBalance: 300000, requestedAmount: 150000 },
  ]);
  assert.equal(ok.valid, true);
  assert.equal(ok.totalRequested.toNumber(), 400000);

  const overPay = validatePaymentAllocation(500000, 0, [
    { targetId: 'inv-1', remainingBalance: 200000, requestedAmount: 250000 },
  ]);
  assert.equal(overPay.valid, false);

  const overAlloc = validatePaymentAllocation(300000, 200000, [
    { targetId: 'inv-1', remainingBalance: 500000, requestedAmount: 150000 },
  ]);
  assert.equal(overAlloc.valid, false);
});

test('Closed fiscal period guard blocks backdated postings into locked periods', () => {
  const periods = [
    { name: 'FY 2025-2026 (Closed)', startDate: '2025-07-01', endDate: '2026-06-30', isClosed: true },
    { name: 'FY 2026-2027', startDate: '2026-07-01', endDate: '2027-06-30', isClosed: false },
  ];
  assert.equal(isDateInClosedFiscalPeriod('2026-05-15', periods).closed, true);
  assert.equal(isDateInClosedFiscalPeriod('2026-10-15', periods).closed, false);
});

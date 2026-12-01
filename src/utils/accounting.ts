import { Decimal } from 'decimal.js';

Decimal.set({ precision: 28, rounding: Decimal.ROUND_HALF_UP });

/**
 * Formats a number in South Asian / Bangladeshi Taka grouping (1,23,45,678.90)
 */
export function formatBDT(
  value: number | string | Decimal,
  options: { symbol?: boolean; decimals?: number } = {}
): string {
  const { symbol = true, decimals = 2 } = options;
  const dec = new Decimal(value || 0).toDecimalPlaces(decimals);
  const isNeg = dec.isNegative();
  const absStr = dec.abs().toFixed(decimals);
  const [intPart, fracPart] = absStr.split('.');

  let formattedInt = intPart;
  if (intPart.length > 3) {
    const lastThree = intPart.slice(-3);
    const rest = intPart.slice(0, -3);
    const groupedRest = rest.replace(/\B(?=(\d{2})+(?!\d))/g, ',');
    formattedInt = `${groupedRest},${lastThree}`;
  }

  const numStr = decimals > 0 ? `${formattedInt}.${fracPart}` : formattedInt;
  const prefix = isNeg ? '-' : '';
  return symbol ? `${prefix}৳ ${numStr}` : `${prefix}${numStr}`;
}

const ONES_EN = [
  '',
  'One',
  'Two',
  'Three',
  'Four',
  'Five',
  'Six',
  'Seven',
  'Eight',
  'Nine',
  'Ten',
  'Eleven',
  'Twelve',
  'Thirteen',
  'Fourteen',
  'Fifteen',
  'Sixteen',
  'Seventeen',
  'Eighteen',
  'Nineteen',
];
const TENS_EN = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];

function twoDigitToWordsEn(n: number): string {
  if (n < 20) return ONES_EN[n];
  const t = Math.floor(n / 10);
  const o = n % 10;
  return o > 0 ? `${TENS_EN[t]}-${ONES_EN[o]}` : TENS_EN[t];
}

function intToWordsBDEn(n: number): string {
  if (n === 0) return 'Zero';
  const parts: string[] = [];
  const crore = Math.floor(n / 10000000);
  let rem = n % 10000000;
  const lakh = Math.floor(rem / 100000);
  rem %= 100000;
  const thousand = Math.floor(rem / 1000);
  rem %= 1000;
  const hundred = Math.floor(rem / 100);
  rem %= 100;

  if (crore > 0) parts.push(`${intToWordsBDEn(crore)} Crore`);
  if (lakh > 0) parts.push(`${twoDigitToWordsEn(lakh)} Lakh`);
  if (thousand > 0) parts.push(`${twoDigitToWordsEn(thousand)} Thousand`);
  if (hundred > 0) parts.push(`${ONES_EN[hundred]} Hundred`);
  if (rem > 0) parts.push(twoDigitToWordsEn(rem));
  return parts.join(' ');
}

export function amountInWordsEN(amount: number | string | Decimal): string {
  const dec = new Decimal(amount || 0).abs().toDecimalPlaces(2);
  const taka = dec.floor().toNumber();
  const paisa = dec.minus(taka).times(100).round().toNumber();
  const takaWords = `${intToWordsBDEn(taka)} Taka`;
  if (paisa > 0) {
    return `${takaWords} and ${twoDigitToWordsEn(paisa)} Paisa Only`;
  }
  return `${takaWords} Only`;
}

const BN_WORDS_0_99 = [
  'শূন্য', 'এক', 'দুই', 'তিন', 'চার', 'পাঁচ', 'ছয়', 'সাত', 'আট', 'নয়',
  'দশ', 'এগারো', 'বারো', 'তেরো', 'চৌদ্দ', 'পনেরো', 'ষোলো', 'সতেরো', 'আঠারো', 'উনিশ',
  'বিশ', 'একুশ', 'বাইশ', 'তেইশ', 'চব্বিশ', 'পঁচিশ', 'ছাব্বিশ', 'সাতাশ', 'আঠাশ', 'ঊনত্রিশ',
  'ত্রিশ', 'একত্রিশ', 'বত্রিশ', 'তেত্রিশ', 'চৌত্রিশ', 'পঁয়ত্রিশ', 'ছত্রিশ', 'সাঁইত্রিশ', 'আটত্রিশ', 'ঊনচল্লিশ',
  'চল্লিশ', 'একচল্লিশ', 'বিয়াল্লিশ', 'তেতাল্লিশ', 'চুয়াল্লিশ', 'পঁয়তাল্লিশ', 'ছেচল্লিশ', 'সাতচল্লিশ', 'আটচল্লিশ', 'ঊনপঞ্চাশ',
  'পঞ্চাশ', 'একান্ন', 'বাহান্ন', 'তিপ্পান্ন', 'চুয়ান্ন', 'পঞ্চান্ন', 'ছাপ্পান্ন', 'সাতান্ন', 'আটান্ন', 'ঊনষাট',
  'ষাট', 'একষট্টি', 'বাষট্টি', 'তেষট্টি', 'চৌষট্টি', 'পঁয়ষট্টি', 'ছেষট্টি', 'সাতষট্টি', 'আটষট্টি', 'ঊনসত্তর',
  'সত্তর', 'একাত্তর', 'বাহাত্তর', 'তিয়াত্তর', 'চুয়াত্তর', 'পঁচাত্তর', 'ছিয়াত্তর', 'সাতাত্তর', 'আটাত্তর', 'ঊনআশি',
  'আশি', 'একাশি', 'বিরাশি', 'তিরাশি', 'চুরাশি', 'পঁচাশি', 'ছিয়াশি', 'সাতাশি', 'আটাশি', 'ঊননব্বই',
  'নব্বই', 'একানব্বই', 'বিরানব্বই', 'তিরানব্বই', 'চুরানব্বই', 'পঁচানব্বই', 'ছিয়ানব্বই', 'সাতানব্বই', 'আটানব্বই', 'নিরানব্বই',
];

function intToWordsBDBn(n: number): string {
  if (n === 0) return 'শূন্য';
  const parts: string[] = [];
  const crore = Math.floor(n / 10000000);
  let rem = n % 10000000;
  const lakh = Math.floor(rem / 100000);
  rem %= 100000;
  const thousand = Math.floor(rem / 1000);
  rem %= 1000;
  const hundred = Math.floor(rem / 100);
  rem %= 100;

  if (crore > 0) parts.push(`${intToWordsBDBn(crore)} কোটি`);
  if (lakh > 0) parts.push(`${BN_WORDS_0_99[lakh]} লক্ষ`);
  if (thousand > 0) parts.push(`${BN_WORDS_0_99[thousand]} হাজার`);
  if (hundred > 0) parts.push(`${BN_WORDS_0_99[hundred]} শত`);
  if (rem > 0) parts.push(BN_WORDS_0_99[rem]);
  return parts.join(' ');
}

export function amountInWordsBN(amount: number | string | Decimal): string {
  const dec = new Decimal(amount || 0).abs().toDecimalPlaces(2);
  const taka = dec.floor().toNumber();
  const paisa = dec.minus(taka).times(100).round().toNumber();
  const takaWords = `${intToWordsBDBn(taka)} টাকা`;
  if (paisa > 0) {
    return `${takaWords} ${BN_WORDS_0_99[paisa]} পয়সা মাত্র`;
  }
  return `${takaWords} মাত্র`;
}

export interface JournalLineInput {
  accountId: string;
  debit: number | string | Decimal;
  credit: number | string | Decimal;
}

export function validateBalancedJournal(lines: JournalLineInput[]): {
  valid: boolean;
  totalDebit: Decimal;
  totalCredit: Decimal;
  error?: string;
} {
  if (!lines || lines.length < 2) {
    return {
      valid: false,
      totalDebit: new Decimal(0),
      totalCredit: new Decimal(0),
      error: 'A journal entry must contain at least 2 lines.',
    };
  }

  let totalDebit = new Decimal(0);
  let totalCredit = new Decimal(0);

  for (const line of lines) {
    if (!line || typeof line.accountId !== 'string' || !line.accountId.trim()) {
      return {
        valid: false,
        totalDebit,
        totalCredit,
        error: 'Each journal line must specify a valid accountId.',
      };
    }
    let d: Decimal;
    let c: Decimal;
    try {
      d = new Decimal(line.debit ?? 0);
      c = new Decimal(line.credit ?? 0);
    } catch {
      return {
        valid: false,
        totalDebit,
        totalCredit,
        error: 'Journal line contains an invalid numeric debit or credit value.',
      };
    }
    if (!d.isFinite() || !c.isFinite()) {
      return {
        valid: false,
        totalDebit,
        totalCredit,
        error: 'Debit and credit amounts must be finite numbers.',
      };
    }
    if (d.isNegative() || c.isNegative()) {
      return {
        valid: false,
        totalDebit,
        totalCredit,
        error: 'Debit and credit amounts cannot be negative.',
      };
    }
    if (d.gt(0) && c.gt(0)) {
      return {
        valid: false,
        totalDebit,
        totalCredit,
        error: 'A single journal line cannot carry both debit and credit.',
      };
    }
    totalDebit = totalDebit.plus(d);
    totalCredit = totalCredit.plus(c);
  }

  if (totalDebit.lte(0)) {
    return {
      valid: false,
      totalDebit,
      totalCredit,
      error: 'Journal entry total must be greater than zero.',
    };
  }

  if (!totalDebit.toDecimalPlaces(2).equals(totalCredit.toDecimalPlaces(2))) {
    return {
      valid: false,
      totalDebit,
      totalCredit,
      error: `Unbalanced journal entry: Debit (${totalDebit.toFixed(2)}) != Credit (${totalCredit.toFixed(2)})`,
    };
  }

  return {
    valid: true,
    totalDebit: totalDebit.toDecimalPlaces(2),
    totalCredit: totalCredit.toDecimalPlaces(2),
  };
}

export interface ProfitabilityInput {
  approvedContractValue: number | string;
  approvedVariationsSelling: number | string;
  boqEstimatedCost: number | string;
  approvedVariationsCost: number | string;
  recognizedRevenue: number | string;
  issuedInvoices: number | string;
  appliedClientPayments: number | string;
  totalClientCashCollected: number | string;
  creditNotesAmount: number | string;
  actualDirectCost: number | string;
  actualCashPaidOut: number | string;
  committedPoRemaining: number | string;
  forecastRemainingCost?: number | string;
  allocatedOverheads: number | string;
  passThroughVatCollected?: number | string;
}

export interface ProfitabilityResult {
  revisedContractRevenue: number;
  totalContractValue: number;
  estimatedDirectCost: number;
  revisedEstimatedCost: number;
  estimatedProfit: number;
  estimatedMarginPct: number;
  recognizedRevenue: number;
  invoicedRevenue: number;
  cashCollected: number;
  clientAdvanceLiability: number;
  outstandingClientBalance: number;
  actualDirectCost: number;
  actualCashPaid: number;
  allocatedOverheads: number;
  actualGrossProfit: number;
  actualNetProfit: number;
  netProfit: number;
  grossMarginPct: number;
  netMarginPct: number;
  markupPct: number;
  marginDisplay: string;
  markupDisplay: string;
  budgetVariance: number;
  forecastCostAtCompletion: number;
  forecastProfit: number;
  forecastFinalProfit: number;
  netProjectCashFlow: number;
}

export function computeProjectProfitability(input: ProfitabilityInput): ProfitabilityResult {
  const contractVal = new Decimal(input.approvedContractValue || 0);
  const varSelling = new Decimal(input.approvedVariationsSelling || 0);
  const revisedContractRevenue = contractVal.plus(varSelling);

  const boqCost = new Decimal(input.boqEstimatedCost || 0);
  const varCost = new Decimal(input.approvedVariationsCost || 0);
  const estimatedDirectCost = boqCost.plus(varCost);
  const estimatedProfit = revisedContractRevenue.minus(estimatedDirectCost);
  const estimatedMarginPct = revisedContractRevenue.gt(0)
    ? estimatedProfit.div(revisedContractRevenue).times(100)
    : new Decimal(0);

  const recognizedRevenue = new Decimal(input.recognizedRevenue || 0);
  const invoicedRevenue = new Decimal(input.issuedInvoices || 0);
  const cashCollected = new Decimal(input.totalClientCashCollected || 0);
  const appliedPayments = new Decimal(input.appliedClientPayments || 0);
  const creditNotes = new Decimal(input.creditNotesAmount || 0);

  // Advances are unearned liabilities until invoiced/recognized
  const clientAdvanceLiability = Decimal.max(new Decimal(0), cashCollected.minus(appliedPayments));
  const outstandingClientBalance = Decimal.max(
    new Decimal(0),
    invoicedRevenue.minus(appliedPayments).minus(creditNotes)
  );

  const actualDirectCost = new Decimal(input.actualDirectCost || 0);
  const actualCashPaid = new Decimal(input.actualCashPaidOut || 0);
  const allocatedOverheads = new Decimal(input.allocatedOverheads || 0);

  const actualGrossProfit = recognizedRevenue.minus(actualDirectCost);
  const actualNetProfit = actualGrossProfit.minus(allocatedOverheads);

  const grossMarginPct = recognizedRevenue.gt(0)
    ? actualGrossProfit.div(recognizedRevenue).times(100)
    : new Decimal(0);
  const netMarginPct = recognizedRevenue.gt(0)
    ? actualNetProfit.div(recognizedRevenue).times(100)
    : new Decimal(0);
  const markupPct = actualDirectCost.gt(0)
    ? actualGrossProfit.div(actualDirectCost).times(100)
    : new Decimal(0);

  const marginDisplay = recognizedRevenue.gt(0) ? `${netMarginPct.toDecimalPlaces(2).toFixed(2)}%` : 'N/A';
  const markupDisplay = actualDirectCost.gt(0) ? `${markupPct.toDecimalPlaces(2).toFixed(2)}%` : 'N/A';

  const budgetVariance = estimatedDirectCost.minus(actualDirectCost);
  const committedRemaining = new Decimal(input.committedPoRemaining || 0);
  const defaultRemaining = Decimal.max(
    new Decimal(0),
    estimatedDirectCost.minus(actualDirectCost).minus(committedRemaining)
  );
  const forecastRemaining =
    input.forecastRemainingCost !== undefined
      ? new Decimal(input.forecastRemainingCost)
      : defaultRemaining;

  const forecastCostAtCompletion = actualDirectCost.plus(committedRemaining).plus(forecastRemaining);
  const forecastProfit = revisedContractRevenue.minus(forecastCostAtCompletion);
  const netProjectCashFlow = cashCollected.minus(actualCashPaid);

  const revNum = revisedContractRevenue.toDecimalPlaces(2).toNumber();
  const estCostNum = estimatedDirectCost.toDecimalPlaces(2).toNumber();
  const netProfNum = actualNetProfit.toDecimalPlaces(2).toNumber();
  const forecastProfNum = forecastProfit.toDecimalPlaces(2).toNumber();

  return {
    revisedContractRevenue: revNum,
    totalContractValue: revNum,
    estimatedDirectCost: estCostNum,
    revisedEstimatedCost: estCostNum,
    estimatedProfit: estimatedProfit.toDecimalPlaces(2).toNumber(),
    estimatedMarginPct: estimatedMarginPct.toDecimalPlaces(2).toNumber(),
    recognizedRevenue: recognizedRevenue.toDecimalPlaces(2).toNumber(),
    invoicedRevenue: invoicedRevenue.toDecimalPlaces(2).toNumber(),
    cashCollected: cashCollected.toDecimalPlaces(2).toNumber(),
    clientAdvanceLiability: clientAdvanceLiability.toDecimalPlaces(2).toNumber(),
    outstandingClientBalance: outstandingClientBalance.toDecimalPlaces(2).toNumber(),
    actualDirectCost: actualDirectCost.toDecimalPlaces(2).toNumber(),
    actualCashPaid: actualCashPaid.toDecimalPlaces(2).toNumber(),
    allocatedOverheads: allocatedOverheads.toDecimalPlaces(2).toNumber(),
    actualGrossProfit: actualGrossProfit.toDecimalPlaces(2).toNumber(),
    actualNetProfit: netProfNum,
    netProfit: netProfNum,
    grossMarginPct: grossMarginPct.toDecimalPlaces(2).toNumber(),
    netMarginPct: netMarginPct.toDecimalPlaces(2).toNumber(),
    markupPct: markupPct.toDecimalPlaces(2).toNumber(),
    marginDisplay,
    markupDisplay,
    budgetVariance: budgetVariance.toDecimalPlaces(2).toNumber(),
    forecastCostAtCompletion: forecastCostAtCompletion.toDecimalPlaces(2).toNumber(),
    forecastProfit: forecastProfNum,
    forecastFinalProfit: forecastProfNum,
    netProjectCashFlow: netProjectCashFlow.toDecimalPlaces(2).toNumber(),
  };
}

export interface AllocationTarget {
  targetId: string;
  remainingBalance: number | string | Decimal;
  requestedAmount: number | string | Decimal;
}

export function validatePaymentAllocation(
  paymentAmount: number | string | Decimal,
  alreadyAllocated: number | string | Decimal,
  allocations: AllocationTarget[]
): { valid: boolean; totalRequested: Decimal; error?: string } {
  let payDec: Decimal;
  let existingDec: Decimal;
  try {
    payDec = new Decimal(paymentAmount ?? 0);
    existingDec = new Decimal(alreadyAllocated ?? 0);
  } catch {
    return { valid: false, totalRequested: new Decimal(0), error: 'Invalid payment amount.' };
  }
  if (!payDec.isFinite() || !existingDec.isFinite() || payDec.lte(0)) {
    return { valid: false, totalRequested: new Decimal(0), error: 'Payment amount must be a finite positive number.' };
  }
  if (!allocations || allocations.length === 0) {
    return { valid: false, totalRequested: new Decimal(0), error: 'At least one allocation target is required.' };
  }

  let totalRequested = new Decimal(0);
  // Aggregate duplicate targetIds so splitting one target across multiple entries cannot bypass remainingBalance
  const targetRequestedMap = new Map<string, { requested: Decimal; remaining: Decimal }>();

  for (const alloc of allocations) {
    let reqDec: Decimal;
    let remDec: Decimal;
    try {
      reqDec = new Decimal(alloc.requestedAmount ?? 0);
      remDec = new Decimal(alloc.remainingBalance ?? 0);
    } catch {
      return { valid: false, totalRequested, error: 'Invalid allocation amount.' };
    }
    if (!reqDec.isFinite() || !remDec.isFinite() || reqDec.lte(0)) {
      return { valid: false, totalRequested, error: 'Each allocated amount must be a finite positive number.' };
    }

    const prev = targetRequestedMap.get(alloc.targetId);
    const cumulativeForTarget = prev ? prev.requested.plus(reqDec) : reqDec;
    const minRemaining = prev ? Decimal.min(prev.remaining, remDec) : remDec;
    if (cumulativeForTarget.gt(minRemaining.plus(0.01))) {
      return {
        valid: false,
        totalRequested,
        error: `Allocation (${cumulativeForTarget.toFixed(2)}) exceeds target remaining balance (${minRemaining.toFixed(2)}).`,
      };
    }
    targetRequestedMap.set(alloc.targetId, { requested: cumulativeForTarget, remaining: minRemaining });
    totalRequested = totalRequested.plus(reqDec);
  }

  const available = payDec.minus(existingDec);
  if (totalRequested.gt(available.plus(0.01))) {
    return {
      valid: false,
      totalRequested,
      error: `Total allocated (${totalRequested.toFixed(2)}) exceeds unallocated payment amount (${available.toFixed(2)}).`,
    };
  }

  return { valid: true, totalRequested: totalRequested.toDecimalPlaces(2) };
}

export function isDateInClosedFiscalPeriod(
  entryDate: string,
  periods: Array<{ name: string; startDate: string; endDate: string; isClosed: boolean }>
): { closed: boolean; periodName?: string } {
  const cleanDate = String(entryDate || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(cleanDate)) {
    throw new Error(`Invalid ISO date "${cleanDate}" for fiscal period check (expected YYYY-MM-DD).`);
  }
  for (const p of periods) {
    if (p.isClosed && cleanDate >= p.startDate && cleanDate <= p.endDate) {
      return { closed: true, periodName: p.name };
    }
  }
  return { closed: false };
}

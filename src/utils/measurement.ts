import { Decimal } from 'decimal.js';

Decimal.set({ precision: 28, rounding: Decimal.ROUND_HALF_UP });

export type MeasurementMode =
  | 'shorthand'
  | 'architectural'
  | 'separate'
  | 'decimal_feet'
  | 'total_inches'
  | 'mm'
  | 'cm'
  | 'm'
  | 'fractional_inches';

export type CalcMethod =
  | 'face_area'
  | 'floor_area'
  | 'running_feet'
  | 'cubic_feet'
  | 'number'
  | 'set'
  | 'lump_sum'
  | 'surface_area'
  | 'net_area';

export class MeasurementValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MeasurementValidationError';
  }
}

export interface ParsedMeasurement {
  originalInput: string;
  mode: MeasurementMode;
  totalInches: Decimal;
  decimalFeet: Decimal;
  feetPart: number;
  inchesPart: Decimal;
  architecturalDisplay: string;
}

const UNICODE_FRACTIONS: Record<string, string> = {
  '½': '1/2',
  '¼': '1/4',
  '¾': '3/4',
  '⅛': '1/8',
  '⅜': '3/8',
  '⅝': '5/8',
  '⅞': '7/8',
  '⅓': '1/3',
  '⅔': '2/3',
};

function parseFractionNumber(raw: string): Decimal {
  let normalized = raw.trim();
  for (const [sym, rep] of Object.entries(UNICODE_FRACTIONS)) {
    if (normalized.includes(sym)) {
      normalized = normalized.replace(sym, ` ${rep}`).trim();
    }
  }
  if (!normalized) return new Decimal(0);

  // Mixed number e.g. "4 1/2" or "4.5"
  const parts = normalized.split(/\s+/);
  if (parts.length === 2) {
    const whole = new Decimal(parts[0]);
    const fracParts = parts[1].split('/');
    if (fracParts.length !== 2) {
      throw new MeasurementValidationError(`Invalid fractional measurement: "${raw}"`);
    }
    const num = new Decimal(fracParts[0]);
    const den = new Decimal(fracParts[1]);
    if (den.isZero()) throw new MeasurementValidationError('Fraction denominator cannot be zero.');
    return whole.plus(num.div(den));
  }
  if (normalized.includes('/')) {
    const fracParts = normalized.split('/');
    if (fracParts.length !== 2) {
      throw new MeasurementValidationError(`Invalid fraction: "${raw}"`);
    }
    const num = new Decimal(fracParts[0]);
    const den = new Decimal(fracParts[1]);
    if (den.isZero()) throw new MeasurementValidationError('Fraction denominator cannot be zero.');
    return num.div(den);
  }
  return new Decimal(normalized);
}

export function formatInchesToArchitectural(totalInchesDec: Decimal): string {
  const neg = totalInchesDec.isNegative();
  const absInches = totalInchesDec.abs();
  const feet = absInches.div(12).floor().toNumber();
  const remInches = absInches.minus(new Decimal(feet).times(12));
  const remRounded = remInches.toDecimalPlaces(2);
  const sign = neg ? '-' : '';
  const inchStr = remRounded.isInteger() ? remRounded.toFixed(0) : remRounded.toFixed(2).replace(/\.?0+$/, '');
  return `${sign}${feet}′-${inchStr}″`;
}

/**
 * Pure Bangladeshi Feet-Inch Shorthand Parser returning exact BigInt total inches.
 * Rule: String-based split on '.', max 2 digits after '.', inches strictly 0..11.
 * Examples:
 * - "9.4" -> 112n (9*12 + 4)
 * - "5.11" -> 71n (5*12 + 11)
 * - "9.10" -> 118n (9*12 + 10)
 * - "9.1" -> 109n (9*12 + 1)
 * - "9.01" -> 109n (9*12 + 1)
 * - "9.12" -> throws MeasurementValidationError
 */
export function parseFeetInches(input: string): bigint {
  const raw = String(input ?? '').trim();
  if (!raw) {
    throw new MeasurementValidationError('Measurement input cannot be empty.');
  }
  if (raw.startsWith('-')) {
    throw new MeasurementValidationError('Negative measurements are not allowed.');
  }
  if (!/^\d+(\.\d+)?$/.test(raw)) {
    throw new MeasurementValidationError(`Invalid feet-inch shorthand "${raw}". Example: 9.4 or 5.11`);
  }

  const parts = raw.split('.');
  if (parts.length > 2) {
    throw new MeasurementValidationError(`Invalid feet-inch format "${raw}".`);
  }
  if (parts[0].length > 9) {
    throw new MeasurementValidationError(`Feet value "${parts[0]}" exceeds maximum supported digits (9).`);
  }

  const feet = BigInt(parts[0]);
  let inches = 0n;

  if (parts.length === 2) {
    const inchStr = parts[1];
    if (inchStr.length === 0 || inchStr.length > 2) {
      throw new MeasurementValidationError(
        `Invalid inches "${inchStr}" in shorthand "${raw}". Use 1 or 2 digits (0–11 inches).`
      );
    }
    const parsedInch = Number.parseInt(inchStr, 10);
    if (Number.isNaN(parsedInch) || parsedInch < 0 || parsedInch > 11) {
      throw new MeasurementValidationError(
        `Inches cannot exceed 11 in Bangladeshi feet-inch shorthand (received "${inchStr}" in "${raw}").`
      );
    }
    inches = BigInt(parsedInch);
  }

  return feet * 12n + inches;
}

/**
 * Safe JSON serializer converting BigInt and Decimal values cleanly to strings
 * so API payloads and test fixtures never fail with BigInt serialization errors.
 */
export function serializeMeasurementResult<T>(value: T): unknown {
  return JSON.parse(
    JSON.stringify(value, (_key, val) => {
      if (typeof val === 'bigint') return val.toString();
      if (val instanceof Decimal) return val.toString();
      return val;
    })
  );
}

export function parseMeasurement(
  input: string | { feet: string | number; inches: string | number; fraction?: string },
  mode: MeasurementMode = 'shorthand'
): ParsedMeasurement {
  if (typeof input === 'object' && input !== null) {
    const fStr = String(input.feet ?? '0').trim() || '0';
    const iStr = String(input.inches ?? '0').trim() || '0';
    const fracStr = String(input.fraction ?? '').trim();
    const f = new Decimal(fStr);
    const i = parseFractionNumber(fracStr ? `${iStr} ${fracStr}` : iStr);
    if (f.isNegative() || i.isNegative()) {
      throw new MeasurementValidationError('Negative measurements are not allowed.');
    }
    if (i.gte(12)) {
      throw new MeasurementValidationError('Inches must be less than 12 in separate feet-inch mode.');
    }
    const totalInches = f.times(12).plus(i);
    return {
      originalInput: `${fStr}'-${iStr}${fracStr ? ` ${fracStr}` : ''}"`,
      mode: 'separate',
      totalInches,
      decimalFeet: totalInches.div(12),
      feetPart: f.toNumber(),
      inchesPart: i,
      architecturalDisplay: formatInchesToArchitectural(totalInches),
    };
  }

  const raw = String(input ?? '').trim();
  if (!raw || raw === '0') {
    return {
      originalInput: raw || '0',
      mode,
      totalInches: new Decimal(0),
      decimalFeet: new Decimal(0),
      feetPart: 0,
      inchesPart: new Decimal(0),
      architecturalDisplay: '0′-0″',
    };
  }

  if (raw.startsWith('-')) {
    throw new MeasurementValidationError('Negative measurements are not allowed.');
  }

  if (mode === 'shorthand') {
    if (raw.includes("'") || raw.includes('′') || raw.includes('"') || raw.includes('″')) {
      return parseMeasurement(raw, 'architectural');
    }
    const totalInchesBig = parseFeetInches(raw);
    const feetVal = Number(totalInchesBig / 12n);
    const inchVal = Number(totalInchesBig % 12n);
    const totalInches = new Decimal(totalInchesBig.toString());
    return {
      originalInput: raw,
      mode,
      totalInches,
      decimalFeet: totalInches.div(12),
      feetPart: feetVal,
      inchesPart: new Decimal(inchVal),
      architecturalDisplay: `${feetVal}′-${inchVal}″`,
    };
  }

  if (mode === 'architectural') {
    // Formats: 9′-4″, 9'-4", 9′-4½″, 9'-4 1/2", 9', 4"
    let cleaned = raw
      .replace(/[′’`]/g, "'")
      .replace(/[″”]/g, '"')
      .replace(/\s*-\s*/g, '-')
      .trim();

    let feet = new Decimal(0);
    let inches = new Decimal(0);

    if (cleaned.includes("'")) {
      const [fPart, rest = ''] = cleaned.split("'");
      if (!fPart.trim() || !/^\d+(\.\d+)?$/.test(fPart.trim())) {
        throw new MeasurementValidationError(`Invalid feet value in "${raw}"`);
      }
      feet = new Decimal(fPart.trim());
      const inchClean = rest.replace(/^[- ]+/, '').replace(/"/g, '').trim();
      if (inchClean) {
        inches = parseFractionNumber(inchClean);
      }
    } else if (cleaned.includes('"')) {
      const inchClean = cleaned.replace(/"/g, '').trim();
      inches = parseFractionNumber(inchClean);
    } else {
      // Fallback to shorthand-like if no symbols
      return parseMeasurement(raw, 'shorthand');
    }

    if (feet.isNegative() || inches.isNegative()) {
      throw new MeasurementValidationError('Negative measurements are not allowed.');
    }
    if (inches.gte(12)) {
      throw new MeasurementValidationError(`Inches (${inches.toString()}) must be less than 12 in "${raw}".`);
    }

    const totalInches = feet.times(12).plus(inches);
    return {
      originalInput: raw,
      mode,
      totalInches,
      decimalFeet: totalInches.div(12),
      feetPart: feet.toNumber(),
      inchesPart: inches,
      architecturalDisplay: formatInchesToArchitectural(totalInches),
    };
  }

  if (mode === 'fractional_inches') {
    if (raw.includes("'") || raw.includes('′')) {
      return parseMeasurement(raw, 'architectural');
    }
    const inches = parseFractionNumber(raw.replace(/[″”"]/g, ''));
    if (inches.isNegative()) throw new MeasurementValidationError('Negative measurements are not allowed.');
    const feetPart = inches.div(12).floor().toNumber();
    const inchesPart = inches.minus(new Decimal(feetPart).times(12));
    return {
      originalInput: raw,
      mode,
      totalInches: inches,
      decimalFeet: inches.div(12),
      feetPart,
      inchesPart,
      architecturalDisplay: formatInchesToArchitectural(inches),
    };
  }

  // Numeric modes
  let numVal: Decimal;
  try {
    numVal = new Decimal(raw);
  } catch {
    throw new MeasurementValidationError(`Invalid numeric measurement "${raw}"`);
  }
  if (numVal.isNegative()) {
    throw new MeasurementValidationError('Negative measurements are not allowed.');
  }

  let totalInches: Decimal;
  switch (mode) {
    case 'decimal_feet':
      totalInches = numVal.times(12);
      break;
    case 'total_inches':
      totalInches = numVal;
      break;
    case 'mm':
      totalInches = numVal.div(25.4);
      break;
    case 'cm':
      totalInches = numVal.div(2.54);
      break;
    case 'm':
      totalInches = numVal.times(100).div(2.54);
      break;
    default:
      totalInches = numVal.times(12);
  }

  const feetPart = totalInches.div(12).floor().toNumber();
  const inchesPart = totalInches.minus(new Decimal(feetPart).times(12));

  return {
    originalInput: raw,
    mode,
    totalInches,
    decimalFeet: totalInches.div(12),
    feetPart,
    inchesPart,
    architecturalDisplay: formatInchesToArchitectural(totalInches),
  };
}

const MAX_FORMULA_LENGTH = 256;
const MAX_FORMULA_TOKENS = 100;
const MAX_FORMULA_DEPTH = 20;

// Restricted safe mathematical expression evaluator (NO eval / Function)
export function evaluateBoqFormula(
  expression: string,
  variables: Record<string, number | Decimal>
): Decimal {
  if (typeof expression !== 'string' || expression.trim().length > MAX_FORMULA_LENGTH) {
    throw new MeasurementValidationError(`Formula exceeds maximum length of ${MAX_FORMULA_LENGTH} characters.`);
  }
  const tokens = tokenizeExpression(expression, variables);
  if (tokens.length > MAX_FORMULA_TOKENS) {
    throw new MeasurementValidationError(`Formula exceeds maximum complexity (${MAX_FORMULA_TOKENS} tokens).`);
  }
  let pos = 0;

  function peek(): string | undefined {
    return tokens[pos];
  }

  function consume(): string {
    return tokens[pos++];
  }

  function parseExpression(depth: number): Decimal {
    if (depth > MAX_FORMULA_DEPTH) {
      throw new MeasurementValidationError(`Formula nesting exceeds maximum depth (${MAX_FORMULA_DEPTH}).`);
    }
    let left = parseTerm(depth);
    while (peek() === '+' || peek() === '-') {
      const op = consume();
      const right = parseTerm(depth);
      left = op === '+' ? left.plus(right) : left.minus(right);
    }
    return left;
  }

  function parseTerm(depth: number): Decimal {
    let left = parseFactor(depth);
    while (peek() === '*' || peek() === '/') {
      const op = consume();
      const right = parseFactor(depth);
      if (op === '/') {
        if (right.isZero()) throw new MeasurementValidationError('Division by zero in custom formula.');
        left = left.div(right);
      } else {
        left = left.times(right);
      }
    }
    return left;
  }

  function parseFactor(depth: number): Decimal {
    if (depth > MAX_FORMULA_DEPTH) {
      throw new MeasurementValidationError(`Formula nesting exceeds maximum depth (${MAX_FORMULA_DEPTH}).`);
    }
    const tok = peek();
    if (!tok) throw new MeasurementValidationError('Unexpected end of formula.');
    if (tok === '(') {
      consume();
      const val = parseExpression(depth + 1);
      if (consume() !== ')') throw new MeasurementValidationError('Mismatched parentheses in formula.');
      return val;
    }
    if (tok === '-') {
      consume();
      return parseFactor(depth + 1).negated();
    }
    consume();
    try {
      const dec = new Decimal(tok);
      if (!dec.isFinite()) throw new MeasurementValidationError(`Non-finite numeric value "${tok}" in formula.`);
      return dec;
    } catch (err) {
      if (err instanceof MeasurementValidationError) throw err;
      throw new MeasurementValidationError(`Invalid numeric token "${tok}" in formula.`);
    }
  }

  const result = parseExpression(0);
  if (pos < tokens.length) {
    throw new MeasurementValidationError(`Unexpected token "${tokens[pos]}" in formula.`);
  }
  return result;
}

function tokenizeExpression(expression: string, variables: Record<string, number | Decimal>): string[] {
  const tokens: string[] = [];
  let i = 0;
  const expr = expression.trim();
  while (i < expr.length) {
    const ch = expr[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if ('+-*/()'.includes(ch)) {
      tokens.push(ch);
      i++;
      continue;
    }
    if (/[0-9.]/.test(ch)) {
      let numStr = '';
      let dotCount = 0;
      while (i < expr.length && /[0-9.]/.test(expr[i])) {
        if (expr[i] === '.') dotCount += 1;
        numStr += expr[i++];
      }
      if (dotCount > 1 || numStr === '.') {
        throw new MeasurementValidationError(`Malformed number "${numStr}" in formula.`);
      }
      tokens.push(numStr);
      continue;
    }
    if (/[a-zA-Z_]/.test(ch)) {
      let ident = '';
      while (i < expr.length && /[a-zA-Z0-9_]/.test(expr[i])) {
        ident += expr[i++];
      }
      if (!(ident in variables)) {
        throw new MeasurementValidationError(`Unknown variable "${ident}" in formula.`);
      }
      tokens.push(new Decimal(variables[ident]).toString());
      continue;
    }
    throw new MeasurementValidationError(`Unsupported character "${ch}" in formula.`);
  }
  return tokens;
}

export type CostingMode = 'detailed' | 'all_inclusive';
export type DeductionScope = 'total_line' | 'per_item';

export interface BoqRowCalculationInput {
  calcMethod: CalcMethod;
  measurementMode: MeasurementMode;
  lengthInput: string;
  widthHeightInput: string;
  depthInput?: string;
  quantity: number | string;
  deductionQty?: number | string;
  deductionScope?: DeductionScope;
  wastagePct?: number | string;
  costingMode?: CostingMode;
  allInclusiveRate?: number | string;
  materialRate: number | string;
  labourRate: number | string;
  sellingRate: number | string;
  billingRoundingIncrement?: number | string;
  customFormula?: string;
  manualOverrideQty?: number | string | null;
}

export interface BoqRowCalculationResult {
  lengthInches: Decimal;
  widthHeightInches: Decimal;
  depthInches: Decimal;
  lengthPreview: string;
  widthHeightPreview: string;
  depthPreview: string;
  calculatedQty: Decimal;
  deductionQty: Decimal;
  netQty: Decimal;
  billedQty: Decimal;
  costingMode: CostingMode;
  costRate: Decimal;
  totalMaterialCostWithWastage: Decimal;
  totalLabourCost: Decimal;
  totalCost: Decimal;
  totalAmount: Decimal;
  profit: Decimal;
  marginPct: Decimal;
  marginDisplay: string;
  markupDisplay: string;
}

export function roundUpToIncrement(value: Decimal, increment: Decimal): Decimal {
  if (increment.lte(0)) return value;
  return value.div(increment).ceil().times(increment);
}

export function calculateBoqRow(input: BoqRowCalculationInput): BoqRowCalculationResult {
  const mode = input.measurementMode || 'shorthand';
  const len = parseMeasurement(input.lengthInput || '0', mode);
  const wh = parseMeasurement(input.widthHeightInput || '0', mode);
  const dep = parseMeasurement(input.depthInput || '0', mode);

  const qty = new Decimal(input.quantity ?? 1);
  if (qty.isNegative()) throw new MeasurementValidationError('Quantity cannot be negative.');

  let calculatedQty = new Decimal(0);

  if (input.manualOverrideQty !== undefined && input.manualOverrideQty !== null && String(input.manualOverrideQty).trim() !== '') {
    calculatedQty = new Decimal(input.manualOverrideQty);
    if (calculatedQty.isNegative()) throw new MeasurementValidationError('Override quantity cannot be negative.');
  } else if (input.customFormula && input.customFormula.trim()) {
    calculatedQty = evaluateBoqFormula(input.customFormula, {
      L: len.decimalFeet,
      W: wh.decimalFeet,
      H: wh.decimalFeet,
      D: dep.decimalFeet,
      Q: qty,
      L_in: len.totalInches,
      W_in: wh.totalInches,
      H_in: wh.totalInches,
      D_in: dep.totalInches,
    });
  } else {
    switch (input.calcMethod) {
      case 'face_area':
      case 'floor_area':
      case 'net_area':
        // (L_in * WH_in / 144) * Qty
        calculatedQty = len.totalInches.times(wh.totalInches).div(144).times(qty);
        break;
      case 'running_feet':
        calculatedQty = len.totalInches.div(12).times(qty);
        break;
      case 'cubic_feet':
        calculatedQty = len.totalInches.times(wh.totalInches).times(dep.totalInches).div(1728).times(qty);
        break;
      case 'surface_area': {
        const lw = len.totalInches.times(wh.totalInches);
        const lh = len.totalInches.times(dep.totalInches);
        const whArea = wh.totalInches.times(dep.totalInches);
        calculatedQty = lw.plus(lh).plus(whArea).times(2).div(144).times(qty);
        break;
      }
      case 'number':
      case 'set':
        calculatedQty = qty;
        break;
      case 'lump_sum':
        calculatedQty = new Decimal(1);
        break;
      default:
        calculatedQty = len.totalInches.times(wh.totalInches).div(144).times(qty);
    }
  }

  const rawDeduction = new Decimal(input.deductionQty || 0);
  if (rawDeduction.isNegative()) throw new MeasurementValidationError('Deduction cannot be negative.');
  const deduction = input.deductionScope === 'per_item' ? rawDeduction.times(qty) : rawDeduction;
  if (deduction.gt(calculatedQty)) {
    throw new MeasurementValidationError(
      `Deduction quantity (${deduction.toFixed(2)}) cannot exceed gross calculated quantity (${calculatedQty.toFixed(2)}).`
    );
  }

  const netQty = calculatedQty.minus(deduction);
  const roundingInc = new Decimal(input.billingRoundingIncrement || 0);
  const billedQty = roundUpToIncrement(netQty, roundingInc);

  const wastagePct = new Decimal(input.wastagePct || 0);
  if (wastagePct.isNegative()) throw new MeasurementValidationError('Wastage percentage cannot be negative.');

  const costingMode: CostingMode = input.costingMode === 'all_inclusive' ? 'all_inclusive' : 'detailed';
  const materialRate = new Decimal(input.materialRate || 0);
  const labourRate = new Decimal(input.labourRate || 0);
  const sellingRate = new Decimal(input.sellingRate || 0);
  if (materialRate.isNegative() || labourRate.isNegative() || sellingRate.isNegative()) {
    throw new MeasurementValidationError('Rates cannot be negative.');
  }

  // Wastage applies ONLY to material consumption, never labour or client selling quantity
  const wastageFactor = new Decimal(1).plus(wastagePct.div(100));
  let costRate: Decimal;
  let totalMaterialCostWithWastage: Decimal;
  let totalLabourCost: Decimal;

  if (costingMode === 'all_inclusive') {
    const compositeRate = new Decimal(
      input.allInclusiveRate !== undefined && input.allInclusiveRate !== '' ? input.allInclusiveRate : materialRate
    );
    if (compositeRate.isNegative()) throw new MeasurementValidationError('All-inclusive rate cannot be negative.');
    costRate = compositeRate.times(wastageFactor);
    totalMaterialCostWithWastage = netQty.times(costRate).toDecimalPlaces(2);
    totalLabourCost = new Decimal(0);
  } else {
    const effectiveMaterialRate = materialRate.times(wastageFactor);
    costRate = effectiveMaterialRate.plus(labourRate);
    totalMaterialCostWithWastage = netQty.times(effectiveMaterialRate).toDecimalPlaces(2);
    totalLabourCost = netQty.times(labourRate).toDecimalPlaces(2);
  }

  const totalCost = totalMaterialCostWithWastage.plus(totalLabourCost).toDecimalPlaces(2);

  // Client billing uses unrounded netQty (or configured billing rounding) * sellingRate, rounded only at billing total
  const totalAmount = billedQty.times(sellingRate).toDecimalPlaces(2);
  const profit = totalAmount.minus(totalCost).toDecimalPlaces(2);
  const marginPct = totalAmount.gt(0) ? profit.div(totalAmount).times(100).toDecimalPlaces(2) : new Decimal(0);
  const marginDisplay = totalAmount.gt(0) ? `${marginPct.toFixed(2)}%` : 'N/A';
  const markupDisplay = totalCost.gt(0)
    ? `${profit.div(totalCost).times(100).toDecimalPlaces(2).toFixed(2)}%`
    : 'N/A';

  return {
    lengthInches: len.totalInches,
    widthHeightInches: wh.totalInches,
    depthInches: dep.totalInches,
    lengthPreview: len.architecturalDisplay,
    widthHeightPreview: wh.architecturalDisplay,
    depthPreview: dep.architecturalDisplay,
    calculatedQty,
    deductionQty: deduction,
    netQty,
    billedQty,
    costingMode,
    costRate: costRate.toDecimalPlaces(2),
    totalMaterialCostWithWastage,
    totalLabourCost,
    totalCost,
    totalAmount,
    profit,
    marginPct,
    marginDisplay,
    markupDisplay,
  };
}

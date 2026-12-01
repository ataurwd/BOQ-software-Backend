import {
  calculateBoqRow,
  CalcMethod,
  MeasurementMode,
  CostingMode,
  DeductionScope,
} from '../../utils/measurement.ts';

function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

/**
 * Parse feet-and-inches shorthand matching the Studio Matra architectural BOQ format
 * (e.g. "5.5" = 5 ft 5 in, "5.12" = 6 ft, inches clamped between 0 and 12).
 */
export function parseArchitecturalFeetInches(val: unknown): number {
  if (val === undefined || val === null) return 0;
  const str = String(val).trim();
  if (!str) return 0;

  if (str.includes('.')) {
    const [feetStr, inchStr = ''] = str.split('.', 2);
    const feet = parseFloat(feetStr) || 0;
    if (!inchStr.trim()) return feet;
    let inches = parseFloat(inchStr) || 0;
    if (inches > 12) inches = 12;
    if (inches < 0) inches = 0;
    return feet + inches / 12;
  }

  return parseFloat(str) || 0;
}

export function computeDiscountAndGrandTotal(
  subtotal: number,
  rawType?: string,
  rawValue?: number | string
) {
  const numSub = Number(subtotal);
  const cleanSub = Number.isFinite(numSub) ? Math.max(0, round2(numSub)) : 0;
  const discountType = rawType === 'percentage' || rawType === 'percent' ? 'percentage' : 'fixed';
  const rawNum = Number(rawValue);
  let discountValue = Number.isFinite(rawNum) ? Math.max(0, rawNum) : 0;
  if (discountType === 'percentage' && discountValue > 100) {
    discountValue = 100;
  }

  let discountAmount = 0;
  if (discountValue > 0) {
    discountAmount =
      discountType === 'percentage'
        ? Math.min(cleanSub, round2((cleanSub * discountValue) / 100))
        : Math.min(cleanSub, round2(discountValue));
  }

  const grandTotal = Math.max(0, round2(cleanSub - discountAmount));
  return {
    subtotal: cleanSub,
    discountType,
    discountValue: round2(discountValue),
    discountAmount,
    grandTotal,
  };
}

export interface SaveItemsInput {
  items: Array<Record<string, any>>;
  companyId: string;
  boqVersionId: string;
  measurementMode: string;
  roundingInc?: string;
}

/**
 * Normalize and authoritatively calculate both section headers and line items for persistence.
 */
export function buildComputedBoqItems({
  items,
  companyId,
  boqVersionId,
  measurementMode,
  roundingInc = '0',
}: SaveItemsInput) {
  if (items.length > 500) {
    throw new Error('A single BOQ version cannot exceed 500 rows.');
  }
  const computedRows: Array<Record<string, any>> = [];
  let sumCost = 0;
  let sumAmount = 0;
  let sortIdx = 0;
  let currentSectionTitle = 'General';

  for (let i = 0; i < items.length; i++) {
    const row = items[i] || {};
    const isSection = Boolean(row.isSection || row.is_section);
    const titleText = String(row.itemName ?? row.item_name ?? row.description ?? '').trim();

    if (!titleText && isSection) continue;
    sortIdx += 1;

    if (isSection) {
      currentSectionTitle = titleText;
      computedRows.push({
        companyId,
        boqVersionId,
        isSection: true,
        slNumber: sortIdx,
        itemCode: String(row.itemCode || `SEC-${String(sortIdx).padStart(2, '0')}`),
        workCategory: 'Section',
        location: titleText,
        description: titleText,
        itemDescription: '',
        materialSpec: '',
        calcMethod: 'section',
        lengthInput: '0',
        widthHeightInput: '0',
        depthInput: '0',
        quantity: '1',
        unit: 'section',
        calculatedQty: '0',
        deductionQty: '0',
        deductionScope: 'total_line',
        netQty: '0',
        wastagePct: '0',
        costingMode: 'detailed',
        allInclusiveRate: '0',
        materialRate: '0',
        labourRate: '0',
        costRate: '0',
        sellingRate: '0',
        totalCost: '0',
        totalAmount: '0',
        profit: '0',
        isManualOverride: false,
        overrideReason: '',
        customFormula: '',
        remarks: '',
        sortOrder: sortIdx,
      });
      continue;
    }

    const isArchitectural =
      row.editorMode === 'architectural' ||
      row.itemName !== undefined ||
      row.itemDescription !== undefined ||
      row.materialSpec !== undefined ||
      row.height !== undefined ||
      row.width !== undefined ||
      row.sqft !== undefined ||
      row.totalPrice !== undefined;

    if (isArchitectural && row.editorMode !== 'engineering') {
      const rawHeight = String(row.lengthInput ?? row.height ?? '0').trim() || '0';
      const rawWidth = String(row.widthHeightInput ?? row.width ?? '0').trim() || '0';
      const hFt = parseArchitecturalFeetInches(rawHeight);
      const wFt = parseArchitecturalFeetInches(rawWidth);
      const qty = Math.max(1, Number(row.quantity ?? 1) || 1);
      const rate = Math.max(0, Number(row.rate ?? row.sellingRate ?? 0) || 0);

      let sqft = 0;
      if (hFt > 0 && wFt > 0) {
        sqft = round2(hFt * wFt * qty);
      } else if (Number(row.sqft) > 0) {
        sqft = round2(Number(row.sqft));
      } else {
        sqft = round2(qty);
      }

      let lineTotal = 0;
      if (sqft > 0 && rate > 0) {
        lineTotal = round2(sqft * rate);
      } else if (Number(row.totalPrice ?? row.totalAmount) > 0) {
        lineTotal = round2(Number(row.totalPrice ?? row.totalAmount));
      }

      const matRate = Math.max(0, Number(row.materialRate ?? 0) || 0);
      const labRate = Math.max(0, Number(row.labourRate ?? 0) || 0);
      const allInclRate = Math.max(0, Number(row.allInclusiveRate ?? 0) || 0);
      const costingMode: CostingMode = row.costingMode === 'all_inclusive' ? 'all_inclusive' : 'detailed';
      const costRate = costingMode === 'all_inclusive' ? allInclRate : matRate + labRate;
      const totalCost = costRate > 0 ? round2(sqft * costRate) : Math.max(0, round2(Number(row.totalCost) || 0));
      const profit = round2(lineTotal - totalCost);

      sumCost += totalCost;
      sumAmount += lineTotal;

      computedRows.push({
        companyId,
        boqVersionId,
        isSection: false,
        slNumber: sortIdx,
        itemCode: String(row.itemCode || `ITM-${String(sortIdx).padStart(2, '0')}`),
        workCategory: String(row.workCategory || 'Interior Work'),
        location: String(row.location || currentSectionTitle || 'General'),
        description: titleText || 'Interior specification',
        itemDescription: String(row.itemDescription ?? row.item_description ?? ''),
        materialSpec: String(row.materialSpec ?? row.material_spec ?? ''),
        calcMethod: String(row.calcMethod || 'face_area'),
        lengthInput: rawHeight,
        widthHeightInput: rawWidth,
        depthInput: String(row.depthInput ?? '0'),
        quantity: String(qty),
        unit: String(row.unit || 'SFT'),
        calculatedQty: sqft.toFixed(6),
        deductionQty: '0',
        deductionScope: 'total_line',
        netQty: sqft.toFixed(6),
        wastagePct: String(row.wastagePct ?? 0),
        costingMode,
        allInclusiveRate: String(allInclRate),
        materialRate: String(matRate),
        labourRate: String(labRate),
        costRate: costRate.toFixed(4),
        sellingRate: String(rate),
        totalCost: totalCost.toFixed(4),
        totalAmount: lineTotal.toFixed(4),
        profit: profit.toFixed(4),
        isManualOverride: Boolean(row.isManualOverride),
        overrideReason: String(row.overrideReason || ''),
        customFormula: String(row.customFormula || ''),
        remarks: String(row.remarks || ''),
        sortOrder: sortIdx,
      });
      continue;
    }

    if (row.isManualOverride && !String(row.overrideReason || '').trim()) {
      throw new Error(`Row #${i + 1} (${row.itemCode || row.description}) requires an override explanation.`);
    }

    const costingMode: CostingMode = row.costingMode === 'all_inclusive' ? 'all_inclusive' : 'detailed';
    const deductionScope: DeductionScope = row.deductionScope === 'per_item' ? 'per_item' : 'total_line';

    const calc = calculateBoqRow({
      calcMethod: (row.calcMethod || 'face_area') as CalcMethod,
      measurementMode: (row.measurementMode || measurementMode || 'shorthand') as MeasurementMode,
      lengthInput: String(row.lengthInput ?? '0'),
      widthHeightInput: String(row.widthHeightInput ?? '0'),
      depthInput: String(row.depthInput ?? '0'),
      quantity: row.quantity ?? 1,
      deductionQty: row.deductionQty ?? 0,
      deductionScope,
      wastagePct: row.wastagePct ?? 0,
      costingMode,
      allInclusiveRate: row.allInclusiveRate ?? 0,
      materialRate: row.materialRate ?? 0,
      labourRate: row.labourRate ?? 0,
      sellingRate: row.sellingRate ?? 0,
      billingRoundingIncrement: roundingInc,
      customFormula: row.customFormula || '',
      manualOverrideQty: row.isManualOverride ? row.manualQty ?? row.calculatedQty : null,
    });

    sumCost += calc.totalCost.toNumber();
    sumAmount += calc.totalAmount.toNumber();

    computedRows.push({
      companyId,
      boqVersionId,
      isSection: false,
      slNumber: sortIdx,
      itemCode: String(row.itemCode || `ITM-${String(sortIdx).padStart(2, '0')}`),
      workCategory: String(row.workCategory || 'Interior Work'),
      location: String(row.location || currentSectionTitle || 'General'),
      description: String(row.description || 'Interior specification'),
      itemDescription: String(row.itemDescription || ''),
      materialSpec: String(row.materialSpec || ''),
      calcMethod: String(row.calcMethod || 'face_area'),
      lengthInput: String(row.lengthInput ?? '0'),
      widthHeightInput: String(row.widthHeightInput ?? '0'),
      depthInput: String(row.depthInput ?? '0'),
      quantity: String(row.quantity ?? 1),
      unit: String(row.unit || 'SFT'),
      calculatedQty: calc.calculatedQty.toFixed(6),
      deductionQty: calc.deductionQty.toFixed(6),
      deductionScope,
      netQty: calc.netQty.toFixed(6),
      wastagePct: String(row.wastagePct ?? 0),
      costingMode,
      allInclusiveRate: String(row.allInclusiveRate ?? 0),
      materialRate: String(row.materialRate ?? 0),
      labourRate: String(row.labourRate ?? 0),
      costRate: calc.costRate.toFixed(4),
      sellingRate: String(row.sellingRate ?? 0),
      totalCost: calc.totalCost.toFixed(4),
      totalAmount: calc.totalAmount.toFixed(4),
      profit: calc.profit.toFixed(4),
      isManualOverride: Boolean(row.isManualOverride),
      overrideReason: String(row.overrideReason || ''),
      customFormula: String(row.customFormula || ''),
      remarks: String(row.remarks || ''),
      sortOrder: sortIdx,
    });
  }

  return {
    computedRows,
    sumCost: round2(sumCost),
    sumAmount: round2(sumAmount),
  };
}

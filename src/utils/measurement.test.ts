import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseFeetInches,
  parseMeasurement,
  calculateBoqRow,
  evaluateBoqFormula,
  serializeMeasurementResult,
  MeasurementValidationError,
} from './measurement.ts';

test('parseFeetInches returns exact BigInt inches for valid Bangladeshi shorthand strings', () => {
  assert.equal(parseFeetInches('9.4'), 112n);
  assert.equal(parseFeetInches('5.11'), 71n);
  assert.equal(parseFeetInches('9.10'), 118n);
  assert.equal(parseFeetInches('9.1'), 109n);
  assert.equal(parseFeetInches('9.01'), 109n);
  assert.equal(parseFeetInches('9.11'), 119n);
  assert.equal(parseFeetInches('10'), 120n);
  assert.equal(parseFeetInches('0'), 0n);
});

test('parseFeetInches rejects invalid inches (>11), negative, empty, >2 inch digits, and malformed strings', () => {
  assert.throws(() => parseFeetInches('9.12'), MeasurementValidationError);
  assert.throws(() => parseFeetInches('-9.4'), MeasurementValidationError);
  assert.throws(() => parseFeetInches('9.4.2'), MeasurementValidationError);
  assert.throws(() => parseFeetInches('9.123'), MeasurementValidationError);
  assert.throws(() => parseFeetInches('9.abc'), MeasurementValidationError);
  assert.throws(() => parseFeetInches(''), MeasurementValidationError);
  assert.throws(() => parseFeetInches('   '), MeasurementValidationError);
});

test('parseMeasurement delegates shorthand to BigInt engine accurately', () => {
  assert.equal(parseMeasurement('9.4', 'shorthand').totalInches.toNumber(), 112);
  assert.equal(parseMeasurement('5.11', 'shorthand').totalInches.toNumber(), 71);
  assert.equal(parseMeasurement('9.10', 'shorthand').totalInches.toNumber(), 118);
  assert.equal(parseMeasurement('9.01', 'shorthand').totalInches.toNumber(), 109);
  assert.throws(() => parseMeasurement('9.12', 'shorthand'), MeasurementValidationError);
  assert.throws(() => parseMeasurement('-4.5', 'shorthand'), MeasurementValidationError);
});

test('Cabinet face area 9.4 x 5.11 computes exact unrounded SFT and BDT 82,833.33', () => {
  const row = calculateBoqRow({
    calcMethod: 'face_area',
    measurementMode: 'shorthand',
    lengthInput: '9.4',
    widthHeightInput: '5.11',
    quantity: 1,
    materialRate: 850,
    labourRate: 300,
    sellingRate: 1500,
    wastagePct: 0,
  });

  assert.equal(row.lengthInches.toNumber(), 112);
  assert.equal(row.widthHeightInches.toNumber(), 71);
  assert.equal(Number(row.calculatedQty.toFixed(6)), 55.222222);
  assert.equal(row.totalAmount.toNumber(), 82833.33);
});

test('Standard acceptance measurements: 10.6 x 8.0 = 84 SFT and 6.6 x 4.6 = 29.25 SFT', () => {
  const r1 = calculateBoqRow({
    calcMethod: 'face_area',
    measurementMode: 'shorthand',
    lengthInput: '10.6',
    widthHeightInput: '8.0',
    quantity: 1,
    materialRate: 500,
    labourRate: 200,
    sellingRate: 1000,
  });
  assert.equal(r1.calculatedQty.toNumber(), 84);
  assert.equal(r1.totalAmount.toNumber(), 84000);

  const r2 = calculateBoqRow({
    calcMethod: 'face_area',
    measurementMode: 'shorthand',
    lengthInput: '6.6',
    widthHeightInput: '4.6',
    quantity: 1,
    materialRate: 500,
    labourRate: 200,
    sellingRate: 1000,
  });
  assert.equal(r2.calculatedQty.toNumber(), 29.25);
  assert.equal(r2.totalAmount.toNumber(), 29250);
});

test('Deductions enforce per_item vs total_line scope and reject deduction > gross quantity', () => {
  const perItem = calculateBoqRow({
    calcMethod: 'face_area',
    measurementMode: 'shorthand',
    lengthInput: '10.0',
    widthHeightInput: '10.0',
    quantity: 2,
    deductionQty: 10,
    deductionScope: 'per_item',
    materialRate: 100,
    labourRate: 50,
    sellingRate: 200,
  });
  assert.equal(perItem.calculatedQty.toNumber(), 200);
  assert.equal(perItem.deductionQty.toNumber(), 20);
  assert.equal(perItem.netQty.toNumber(), 180);

  assert.throws(
    () =>
      calculateBoqRow({
        calcMethod: 'face_area',
        measurementMode: 'shorthand',
        lengthInput: '10.0',
        widthHeightInput: '5.0',
        quantity: 1,
        deductionQty: 60, // > 50 SFT gross!
        materialRate: 100,
        labourRate: 50,
        sellingRate: 200,
      }),
    MeasurementValidationError
  );
});

test('Costing modes isolate detailed material+labour vs all-inclusive composite rate and return N/A on 0 denominator', () => {
  const allIncl = calculateBoqRow({
    calcMethod: 'face_area',
    measurementMode: 'shorthand',
    lengthInput: '10.0',
    widthHeightInput: '10.0',
    quantity: 1,
    costingMode: 'all_inclusive',
    allInclusiveRate: 1100,
    materialRate: 850,
    labourRate: 300, // must NOT be added in all_inclusive mode
    sellingRate: 0,
    wastagePct: 0,
  });
  assert.equal(allIncl.costRate.toNumber(), 1100);
  assert.equal(allIncl.totalLabourCost.toNumber(), 0);
  assert.equal(allIncl.totalCost.toNumber(), 110000);
  assert.equal(allIncl.marginDisplay, 'N/A');

  const zeroCost = calculateBoqRow({
    calcMethod: 'number',
    measurementMode: 'shorthand',
    lengthInput: '0',
    widthHeightInput: '0',
    quantity: 5,
    materialRate: 0,
    labourRate: 0,
    sellingRate: 500,
  });
  assert.equal(zeroCost.markupDisplay, 'N/A');
  assert.equal(zeroCost.marginDisplay, '100.00%');
});

test('Supports architectural, fractional, separate, metric modes, wastage isolation, and BigInt serialization', () => {
  const arch = parseMeasurement("9'-4 1/2\"", 'architectural');
  assert.equal(arch.totalInches.toNumber(), 112.5);

  const uni = parseMeasurement('9′-4½″', 'architectural');
  assert.equal(uni.totalInches.toNumber(), 112.5);

  const sep = parseMeasurement({ feet: 9, inches: 4, fraction: '1/2' }, 'separate');
  assert.equal(sep.totalInches.toNumber(), 112.5);

  const mm = parseMeasurement('304.8', 'mm');
  assert.equal(Number(mm.totalInches.toFixed(2)), 12);

  // Wastage affects internal material cost ONLY, not labour and not client billing
  const withWastage = calculateBoqRow({
    calcMethod: 'floor_area',
    measurementMode: 'shorthand',
    lengthInput: '10.0',
    widthHeightInput: '10.0',
    quantity: 2,
    deductionQty: 20, // Net 180 SFT
    wastagePct: 10, // +10% on materialRate only
    materialRate: 100,
    labourRate: 50,
    sellingRate: 250,
  });
  assert.equal(withWastage.calculatedQty.toNumber(), 200);
  assert.equal(withWastage.netQty.toNumber(), 180);
  assert.equal(withWastage.totalCost.toNumber(), 28800);
  assert.equal(withWastage.totalAmount.toNumber(), 45000);

  const serialized = serializeMeasurementResult({ inches: parseFeetInches('9.4'), row: withWastage }) as any;
  assert.equal(serialized.inches, '112');
  assert.equal(serialized.row.totalAmount, '45000');
});

test('Custom safe expression parser evaluates arithmetic without eval', () => {
  const val = evaluateBoqFormula('(L * H * Q) - 12', { L: 10, H: 8, Q: 2 });
  assert.equal(val.toNumber(), 148);
  assert.throws(() => evaluateBoqFormula('L / 0', { L: 10 }), MeasurementValidationError);
});

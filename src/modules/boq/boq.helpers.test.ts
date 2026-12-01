import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseArchitecturalFeetInches,
  computeDiscountAndGrandTotal,
  buildComputedBoqItems,
} from './boq.helpers.ts';

test('parseArchitecturalFeetInches converts feet.inch and clamps inches at 12', () => {
  assert.equal(parseArchitecturalFeetInches('5'), 5);
  assert.ok(Math.abs(parseArchitecturalFeetInches('5.6') - 5.5) < 1e-6);
  assert.equal(parseArchitecturalFeetInches('5.12'), 6);
  assert.equal(parseArchitecturalFeetInches('5.15'), 6);
  assert.equal(parseArchitecturalFeetInches('0'), 0);
});

test('computeDiscountAndGrandTotal calculates fixed and percentage discounts safely', () => {
  const pct = computeDiscountAndGrandTotal(100000, 'percentage', 10);
  assert.equal(pct.discountAmount, 10000);
  assert.equal(pct.grandTotal, 90000);

  const fixed = computeDiscountAndGrandTotal(50000, 'fixed', 60000);
  assert.equal(fixed.discountAmount, 50000);
  assert.equal(fixed.grandTotal, 0);
});

test('buildComputedBoqItems handles section headers, dimension rows, and fixed lump-sum rows', () => {
  const { computedRows, sumAmount } = buildComputedBoqItems({
    companyId: 'comp-1',
    boqVersionId: 'ver-1',
    measurementMode: 'shorthand',
    items: [
      { isSection: true, itemName: 'Child Room' },
      {
        isSection: false,
        itemName: 'Master Bed Cabinet',
        itemDescription: "Size 5'6\" x 6'",
        materialSpec: '18mm Gorjon Board',
        height: '5.6',
        width: '6',
        quantity: 1,
        rate: 1000,
      },
      {
        isSection: false,
        itemName: 'Site Supervision',
        height: '0',
        width: '0',
        quantity: 1,
        sqft: 0,
        rate: 0,
        totalPrice: 25000,
      },
    ],
  });

  assert.equal(computedRows.length, 3);
  assert.equal(computedRows[0].isSection, true);
  assert.equal(computedRows[0].description, 'Child Room');
  assert.equal(computedRows[0].totalAmount, '0');

  assert.equal(computedRows[1].isSection, false);
  assert.equal(Number(computedRows[1].netQty), 33);
  assert.equal(Number(computedRows[1].totalAmount), 33000);
  assert.equal(computedRows[1].location, 'Child Room');

  assert.equal(Number(computedRows[2].totalAmount), 25000);
  assert.equal(sumAmount, 58000);
});

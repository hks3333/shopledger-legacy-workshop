var test = require('node:test');
var assert = require('node:assert/strict');
var pricing = require('../lib/pricing');
var orders = require('../lib/orders');
var invoice = require('../lib/invoice');
var reports = require('../lib/reports');

function createOrder(items, coupon) {
  var db = { nextOrderId: 1, orders: [] };
  var totals = pricing.computeTotals(items, coupon);
  return orders.add(db, {
    date: '15/10/2021',
    items: items,
    coupon: coupon,
    subtotal: totals.subtotal,
    discount: totals.discount,
    tax: totals.tax,
    total: totals.total
  });
}

function mixedRateItems() {
  return [
    { id: 1, name: 'Rice', sku: 'RICE', hsn: '1006', price: 500, qty: 2 },
    { id: 2, name: 'Ghee', sku: 'GHEE', hsn: '0405', price: 1000, qty: 1 }
  ];
}

test('checkout applies a capped coupon before computing GST by HSN', function () {
  var totals = pricing.computeTotals(mixedRateItems(), 'SAVE10');

  assert.deepEqual(totals, {
    subtotal: 2000,
    discount: 150,
    taxable: 1850,
    tax: 157.25,
    cgst: 78.63,
    sgst: 78.62,
    total: 2007.25,
    lines: [
      {
        id: 1, name: 'Rice', hsn: '1006', gstPercent: 5,
        gross: 1000, discount: 75, taxable: 925, tax: 46.25, net: 971.25
      },
      {
        id: 2, name: 'Ghee', hsn: '0405', gstPercent: 12,
        gross: 1000, discount: 75, taxable: 925, tax: 111, net: 1036
      }
    ]
  });
});

test('invoice prints the billed total and discounted GST for a mixed-rate sale', function () {
  var order = createOrder(mixedRateItems(), 'SAVE10');
  var html = invoice.render(order);

  assert.match(html, /Invoice Total<\/td><td class="r">₹2007\.25/);
  assert.match(html, /CGST \+ SGST \(Total GST\)<\/td><td class="r">₹157\.25/);
  assert.match(html, /5%<\/td><td class="r">₹46\.25/);
  assert.match(html, /12%<\/td><td class="r">₹111\.00/);
  assert.doesNotMatch(html, /Accountant Reconciliation Notice/);
});

test('invoice figures use HSN rates and the capped checkout discount', function () {
  var order = createOrder(mixedRateItems(), 'SAVE10');
  var figures = invoice.computeInvoiceFigures(order);

  assert.deepEqual(figures, {
    subtotal: 2000,
    discount: 150,
    tax: 157.25,
    cgst: 78.63,
    sgst: 78.62,
    total: 2007.25,
    rows: [
      { name: 'Rice', sku: 'RICE', hsn: '1006', qty: 2, price: 500, gstPercent: 5, line: 1000, lineTax: 46.25 },
      { name: 'Ghee', sku: 'GHEE', hsn: '0405', qty: 1, price: 1000, gstPercent: 12, line: 1000, lineTax: 111 }
    ]
  });
  assert.equal(order.tax, 157.25);
  assert.equal(order.total, 2007.25);
});

test('invoice applies a valid flat coupon before calculating GST', function () {
  var order = createOrder([{ hsn: '0902', price: 300, qty: 1 }], 'FLAT50');
  var figures = invoice.computeInvoiceFigures(order);

  assert.equal(order.discount, 50);
  assert.equal(order.tax, 45);
  assert.equal(order.total, 295);
  assert.equal(figures.discount, 50);
  assert.equal(figures.tax, 45);
  assert.equal(figures.total, 295);
});

test('invoice sums rounded line taxes like checkout', function () {
  var order = createOrder([
    { hsn: '0902', price: 0.03, qty: 1 },
    { hsn: '0901', price: 0.03, qty: 1 }
  ]);
  var figures = invoice.computeInvoiceFigures(order);

  assert.equal(order.tax, 0.02);
  assert.equal(order.total, 0.08);
  assert.deepEqual(figures.rows.map(function (row) { return row.lineTax; }), [0.01, 0.01]);
  assert.equal(figures.tax, 0.02);
  assert.equal(figures.cgst, 0.01);
  assert.equal(figures.sgst, 0.01);
  assert.equal(figures.total, 0.08);
});

test('printable invoice warns when a historical ledger total differs from current pricing', function () {
  var order = createOrder(mixedRateItems(), 'SAVE10');
  order.total = 2124;

  assert.match(invoice.render(order), /Invoice computed total \(₹2007\.25\) differs from Order Ledger recorded total \(₹2124\.00\) by -₹116\.75/);
});

test('reconciliation flags historical differences and skips cancelled orders', function () {
  var order = createOrder(mixedRateItems(), 'SAVE10');
  order.tax = 360;
  order.total = 2124;
  var cancelled = Object.assign({}, order, { id: 2, status: 'cancelled' });

  assert.deepEqual(reports.getGstReconciliation({ orders: [order, cancelled] }), {
    totalChecked: 1,
    mismatchCount: 1,
    totalDelta: 116.75,
    rows: [{
      orderId: 1,
      date: '15/10/2021',
      customer: 'Walk-in',
      coupon: 'SAVE10',
      ledgerSubtotal: 2000,
      ledgerDiscount: 150,
      ledgerTax: 360,
      ledgerTotal: 2124,
      invoiceDiscount: 150,
      invoiceTax: 157.25,
      invoiceTotal: 2007.25,
      delta: -116.75,
      matched: false
    }]
  });
});

test('reconciliation matches an undiscounted 18% sale and the invoice shows no warning', function () {
  var order = createOrder([{ hsn: '0902', price: 100, qty: 1 }]);
  var result = reports.getGstReconciliation({ orders: [order] });

  assert.equal(order.total, 118);
  assert.equal(result.totalChecked, 1);
  assert.equal(result.mismatchCount, 0);
  assert.equal(result.rows[0].matched, true);
  assert.doesNotMatch(invoice.render(order), /Accountant Reconciliation Notice/);
});

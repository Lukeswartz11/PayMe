import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseReceipt, receiptScanImage } from './receipt-scan.js';

test('receipt scan uses the grand total instead of subtotal, tax, tender or change', () => {
  assert.deepEqual(parseReceipt([
    'SALES RECEIPT',
    '123 MAIN STREET',
    'NORTH MARKET',
    'SUB TOTAL $1,240.00',
    'TAX $5.67',
    'GRAND TOTAL',
    '$1,245.67',
    'CASH TENDERED $1,250.00',
    'CHANGE $4.33',
  ].join('\n')), { merchant: 'NORTH MARKET', amount: 1245.67 });
});

test('receipt scan leaves uncertain values blank and rejects invalid image data', () => {
  assert.deepEqual(parseReceipt('Receipt\nSubtotal $10.00\nTax $1.00\nCash Tendered $20.00'), {
    merchant: null,
    amount: null,
  });
  assert.equal(receiptScanImage('https://example.com/receipt.jpg'), null);
  assert.equal(receiptScanImage('data:image/jpeg;base64,YQ=='), null);
});

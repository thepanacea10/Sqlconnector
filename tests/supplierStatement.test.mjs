import assert from 'node:assert/strict';
import test from 'node:test';
import { supplierStatementQuery, supplierStatementRows } from '../backend/profiles/almohasebProfile.js';

const movement = (refNo, balanceAmount, visible, sortOrder = 1, period = 0) => ({
  refNo, balanceAmount, visible, sortOrder, period, date: '2026-12-05'
});

test('the query keeps every allocation in the group and scopes both sources', () => {
  const query = supplierStatementQuery(true);
  assert.match(query, /mr.Account_No IN \(7, 8, 11, 12, 24\)/);
  assert.match(query, /ov.Account_No IN \(7, 8, 11, 12, 24\)/);
  assert.match(query, /MAX\(CASE WHEN ISNULL\(linkedInvoice.Case_Invoice, 0\)/);
  assert.match(query, /-SUM\(ISNULL\(ov.Value_paid, 0\)\)/);
  assert.match(query, /ORDER BY movements.supplierId, movements.\[date\], movements.sortOrder, movements.refNo/);
  assert.match(query, /DATEADD\(DAY, 1, CONVERT\(DATETIME, @dateTo, 120\)\)/);
});

test('a partially visible payment appears once with its full amount', () => {
  const movements = [
    movement(1, -500, 0), movement(2, 150, 1, 2),
    movement(3, -200, 1), movement(4, 50, 1, 2)
  ];
  const rows = supplierStatementRows(movements);
  assert.deepEqual(rows.map(r => r.runningBalance), [-500, -550, -350]);
  assert.equal(rows.at(-1).debit, 150);
  assert.equal(supplierStatementRows(movements, { showArchived: true }).length, 4);
});

test('entirely hidden activity returns a non-clickable balance row', () => {
  const rows = supplierStatementRows([movement(1, -200, 0), movement(2, 50, 0, 2)]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].rowType, 'balance');
  assert.equal(rows[0].refNo, null);
  assert.equal(rows[0].runningBalance, -150);
  assert.deepEqual(supplierStatementRows([]), []);
});

test('period carries prior movements, includes hidden amounts and excludes later activity', () => {
  const dateRange = { toDate: new Date(2026, 11, 12) };
  const rows = supplierStatementRows([
    movement(1, -8000, 0, 1, -1), movement(2, 1000, 1, 2, -1),
    movement(3, 2000, 1, 2), movement(4, -500, 0), movement(5, 1000, 1, 2, 1)
  ], { dateRange });
  assert.deepEqual(rows.map(r => r.openingBalance), [-7000, -7000]);
  assert.deepEqual(rows.map(r => r.runningBalance), [-5500, -5000]);
  assert.equal(rows[0].rowType, 'balance');
});

test('the 250-row limit applies after calculating balances', () => {
  const rows = supplierStatementRows(Array.from({ length: 300 }, (_, i) => movement(i, -1, 1)));
  assert.equal(rows.length, 250);
  assert.equal(rows[0].runningBalance, -300);
  assert.equal(rows.at(-1).runningBalance, -51);
});

// Supply account IDs locally for an opt-in read-only check.
const audited = (process.env.SUPPLIER_STATEMENT_TEST_IDS || '').split(',').filter(Boolean).map(Number);
test('audited accounts: both views agree with supplierBalanceApply', {
  skip: process.env.SUPPLIER_STATEMENT_READONLY_TEST !== '1' || !audited.length
}, async () => {
  await import('dotenv/config');
  const { executeReadonlyQuery, closePool } = await import('../backend/db.js');
  const { getSupplierDiagnostics, getSupplierStatement } = await import('../backend/profiles/almohasebProfile.js');
  try {
    const { recordset: [target] } = await executeReadonlyQuery('SELECT @@SERVERNAME AS host, DB_NAME() AS db');
    assert.equal(target.host, process.env.SUPPLIER_STATEMENT_TEST_SERVER);
    assert.equal(target.db, 'AlmohasebSQL');
    for (const id of audited) {
      const { calculatedBalance } = await getSupplierDiagnostics(id);
      for (const showArchived of [false, true]) {
        const rows = await getSupplierStatement(id, { showArchived });
        assert.ok(Math.abs(rows[0].runningBalance - calculatedBalance) < 0.0005, String(id));
        assert.equal(new Set(rows.map(r => r.rowType + ':' + r.refNo)).size, rows.length);
      }
    }
  } finally {
    await closePool();
  }
});

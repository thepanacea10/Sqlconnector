import assert from 'node:assert/strict';
import fs from 'node:fs';
import { randomBytes, randomUUID } from 'node:crypto';
import express from 'express';
import { sql } from '../backend/db.js';
import { createSettlementService, normalizeSettlement, matchesSettlementRetry, receiptDocument } from '../backend/supplierSettlements.js';
import { createSettlementSecurity, hashSettlementSecret } from '../backend/supplierSettlementSecurity.js';
import { createSupplierSettlementRouter } from '../backend/routes/supplierSettlementRoutes.js';
import { receiptHtml } from '../backend/supplierSettlementReceipt.js';

if (!process.argv.includes('--sandbox-only')) throw Error('Explicit sandbox-only test mode required.');
const pool = await new sql.ConnectionPool({ server: '127.0.0.1', database: 'TeryaqSupplierPaymentSandbox',
  connectionString: 'Driver={SQL Server};Server=127.0.0.1\\SQLEXPRESS;Database=TeryaqSupplierPaymentSandbox;Trusted_Connection=Yes;',
  options: { trustedConnection: true }, requestTimeout: 20000 }).connect();
const actor = { key: 'full-clone-local-test', userNo: 2, cashBookNo: 675, computerName: 'RECEIPT-ROLLBACK-ONLY' };
const checks = [];
const pass = label => { checks.push(label); console.log('PASS', label); };
let server;
try {
  const service = createSettlementService(pool, actor);
  const preserved = async () => (await pool.request().query(`SELECT COUNT(*) AS n,MAX(Outstandingvalues_No) maximum,SUM(CONVERT(DECIMAL(28,4),Value_paid)) total FROM dbo.The_Outstandingvalues;
    SELECT Movementrestrictions_No,Case_Invoice FROM dbo.The_Movementrestrictions WHERE Person_No=9 ORDER BY Movementrestrictions_No;
    SELECT RequestId,BodyHash,Receipt,State FROM flow_settlements.Batches ORDER BY RequestId`)).recordsets;
  const before = await preserved();
  const original = JSON.parse(fs.readFileSync(new URL('../../audit-snapshots/full-supplier-compatibility-test.json', import.meta.url), 'utf8'));
  for (const note of ['', '   ', 'ملاحظة خاصة']) {
    const body = { ...original.request, requestId: randomUUID(), amount: '0.0001', allocations: [{ movementNo: 128596, amount: '0.0001' }], note };
    const expected = note.trim() || 'سداد Flow';
    assert.equal(normalizeSettlement(body).note, expected);
    const rollback = createSettlementService(pool, actor, { onStage: async (stage, receipt, request) => {
      if (stage !== 'beforeCommit') return;
      const native = (await request().input('id', sql.Int, receipt.allocations[0].paymentId).query('SELECT Comment FROM dbo.The_Outstandingvalues WHERE Outstandingvalues_No=@id')).recordset[0];
      assert.equal(native.Comment, expected); assert.equal(receipt.note, expected);
      const immutable = (await request().input('id', sql.VarChar(36), body.requestId).query('SELECT Receipt FROM flow_settlements.Batches WHERE RequestId=@id')).recordset[0];
      const stored = receiptDocument(JSON.parse(immutable.Receipt));
      assert.equal(stored.note, expected); assert.equal(stored.amount, '0.0001');
      assert.equal(stored.allocatedRemainingAfter, '33.1499'); assert.equal(stored.supplierRemainingAfter, '2568.2499');
      throw Object.assign(Error('Deliberate rollback before commit'), { code: 'RECEIPT_TEST_ROLLBACK' });
    } });
    await assert.rejects(() => rollback.post(body), error => error.code === 'RECEIPT_TEST_ROLLBACK');
    assert.deepEqual(await preserved(), before);
  }
  pass('Blank/whitespace notes default in actual sandbox SQL and receipt; edited notes preserved; all rolled back');
  await service.post(original.request); await service.post(original.request);
  assert.deepEqual(await preserved(), before);
  pass('Repeated committed request returns original payment IDs with no added rows');
  const receipt = await service.getReceipt(original.request.requestId);
  assert.deepEqual(receipt.allocations.map(row => row.paymentId), [167505, 167506]);
  assert.equal(receipt.allocatedRemainingAfter, '2016.1500'); assert.equal(receipt.supplierRemainingAfter, null);
  assert.equal('stored' in receipt.allocations[0], false);
  const history = await service.listReceipts(9, 1, 1);
  assert.equal(history.pageSize, 1); assert.ok(history.total >= 1);
  assert.ok(history.rows.some(row => row.requestId === original.request.requestId));
  assert.equal((await service.listReceipts(9, 2, 1)).rows.length, 0);
  await assert.rejects(() => service.listReceipts(9, 0), error => error.code === 'INVALID_PAGINATION');
  pass('Persistent protected receipt retrieval, supplier scoping, projection and SQL-2008 pagination');
  const html = receiptHtml(receipt, '');
  assert.ok(html.includes('dir="rtl"')); assert.ok(html.includes('167505')); assert.ok(html.includes('167506'));
  assert.ok(!html.includes('2016.1500')); assert.ok(html.includes('غير محفوظ'));
  const encoded = receiptHtml({ ...receipt, note: '<script>alert(1)</script>' }, '');
  assert.ok(encoded.includes('&lt;script&gt;')); assert.ok(!encoded.includes('<script>'));
  pass('Receipt uses committed real allocations, labels historical remaining amounts, escapes text and does not invent missing supplier balance');
  let secret = randomBytes(24).toString('hex');
  const origin = 'http://127.0.0.1:5199';
  const security = createSettlementSecurity({ hash: hashSettlementSecret(secret), origin, secureCookie: false });
  const app = express();
  app.use('/api/supplier-settlements', createSupplierSettlementRouter({ enabled: true, service, security, origin,
    renderPdf: async () => { throw Object.assign(Error('تعذر إنشاء PDF؛ لا تكرر السداد.'), { statusCode: 503, code: 'PDF_UNAVAILABLE' }); } }));
  server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const url = `http://127.0.0.1:${server.address().port}/api/supplier-settlements`;
  for (const path of ['/payment-methods', '/suppliers/9/payments', `/payments/${receipt.requestId}/receipt.pdf`]) assert.equal((await fetch(url + path)).status, 401);
  const login = await fetch(url + '/login', { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ secret }) });
  secret = ''; const session = await login.json(); const cookie = login.headers.get('set-cookie').split(';')[0];
  const headers = { Cookie: cookie, Origin: origin, 'x-settlement-csrf': session.csrf, 'Content-Type': 'application/json' };
  assert.equal((await (await fetch(url + '/payment-methods', { headers })).json()).methods.length, 1);
  const failure = await fetch(url + `/payments/${receipt.requestId}/receipt.pdf`, { headers }); assert.equal(failure.status, 503);
  assert.equal((await failure.json()).code, 'PDF_UNAVAILABLE');
  assert.equal((await fetch(url + `/payments/${receipt.requestId}`, { headers })).status, 200);
  const retry = await fetch(url + '/payments', { method: 'POST', headers, body: JSON.stringify(original.request) });
  assert.equal(retry.status, 200); assert.equal((await retry.json()).receipt.receiptNumber, 167505);
  assert.deepEqual(await preserved(), before);
  pass('Unauthorized history/PDF blocked; PDF failure leaves receipt intact; post retry returns saved receipt without duplicate');
  // A unit replay check against the actual production batch, with SELECT only.
  if (process.argv.includes('--production-readonly-replay')) {
    const { productionReadSettings } = await import('../backend/supplierSettlementProduction.js');
    const { buildSqlConfig } = await import('../backend/db.js');
    let live;
    try {
      live = await new sql.ConnectionPool(buildSqlConfig(await productionReadSettings())).connect();
      const batch = (await live.request().query('SELECT TOP(1) ActorKey,BodyHash,Receipt FROM [TeryaqFlowIntegration].flow_settlements.Batches ORDER BY CreatedAt DESC')).recordset[0];
      const stored = JSON.parse(batch.Receipt);
      const body = { requestId: stored.requestId, supplierId: stored.supplierId, amount: stored.amount, date: stored.date, note: stored.note,
        paymentType: 'cash', allocations: stored.allocations.map(row => ({ movementNo: row.movementNo, amount: row.amount })) };
      assert.equal(matchesSettlementRetry(batch, batch.ActorKey, normalizeSettlement(body), body.note), true);
      assert.equal(matchesSettlementRetry(batch, batch.ActorKey, normalizeSettlement({ ...body, note: 'different' }), 'different'), false);
      assert.equal(matchesSettlementRetry(batch, 'different-actor', normalizeSettlement(body), body.note), false);
      assert.equal(JSON.stringify(receiptDocument(stored).note), JSON.stringify(stored.note));
      pass('Actual production blank-note batch remains retry-compatible and unchanged (SELECT only; no POST)');
    } finally { await live?.close(); }
  }
  fs.writeFileSync(new URL('../../audit-snapshots/supplier-receipt-tests.json', import.meta.url), JSON.stringify({ passed: true, checks, productionPaymentExecuted: false }, null, 2));
} finally { server?.closeAllConnections(); if (server) await new Promise(resolve => server.close(resolve)); await pool.close(); }

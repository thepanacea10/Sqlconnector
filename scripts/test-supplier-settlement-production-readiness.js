import assert from 'node:assert/strict';
import fs from 'node:fs';
import { randomBytes, randomUUID } from 'node:crypto';
import express from 'express';
import { sql } from '../backend/db.js';
import { assertProductionSettlement, openProductionSettlement, PRODUCTION_SETTLEMENT } from '../backend/supplierSettlementProduction.js';
import { createSettlementService, moneyUnits, moneyText, normalizeSettlement, assertSandbox } from '../backend/supplierSettlements.js';
import { createSupplierSettlementRouter, configuredSupplierSettlementRouter } from '../backend/routes/supplierSettlementRoutes.js';
import { createSettlementSecurity, hashSettlementSecret } from '../backend/supplierSettlementSecurity.js';

if (!process.argv.includes('--unit') && !process.argv.includes('--full-clone')) throw Error('Use --unit or --full-clone; no production connection is permitted.');
const checks = [];
const pass = name => { checks.push(name); console.log('PASS', name); };
const rejectCode = (action, code) => assert.rejects(action, error => error.code === code);
const integrationGuid = randomUUID();
const identity = { databaseName: PRODUCTION_SETTLEMENT.database, serverName: PRODUCTION_SETTLEMENT.server,
  databaseGuid: PRODUCTION_SETTLEMENT.databaseGuid, activeTriggers: 0, nativeWriteTables: 2,
  isSysadmin: 0, isDbOwner: 0, canDeletePayments: 0, canEditPayments: 0, canDeleteInvoices: 0, integrationId: 20 };
Object.assign(identity, { canViewDefinition: 1, canInsertPayments: 1, canUpdateCase: 1, paymentIdentity: 1, paymentMoneyColumns: 1 });
const guard = { Marker: PRODUCTION_SETTLEMENT.marker, Enabled: true, TargetServer: identity.serverName,
  TargetDatabase: identity.databaseName, targetGuid: identity.databaseGuid, registeredIntegrationGuid: integrationGuid,
  actualIntegrationGuid: integrationGuid, nativeLedgerTables: 2, ledgerTriggers: 0, SchemaVersion: 1, AccountNo: 7, UserNo: 2, CashBookNo: 3 };
// Metadata-only unit doubles: these never open a SQL connection or simulate money.
const metadataRequest = (first = {}, second = {}, third = {}) => {
  let n = 0;
  const records = [{ ...identity, ...first }, { ...guard, ...second }, { isDbOwner: 0, canEditBatches: 0, canDeleteBatches: 0, canChangeGuard: 0, canViewDefinition: 1, canInsertBatches: 1, ...third }];
  return { query: async query => { assert.ok(!/\b(INSERT|UPDATE|DELETE)\s+(dbo\.|\[TeryaqFlowIntegration\])/i.test(query)); return { recordset: [records[n++]] }; } };
};
await assertProductionSettlement(metadataRequest(), integrationGuid);
for (const first of [{ databaseName: 'TeryaqSupplierPaymentSandbox' }, { serverName: 'OTHER\\SQLEXPRESS' },
  { databaseGuid: randomUUID() }, { activeTriggers: 1 }, { nativeWriteTables: 1 }]) {
  await rejectCode(() => assertProductionSettlement(metadataRequest(first), integrationGuid), 'PRODUCTION_IDENTITY_MISMATCH');
}
pass('Production gate rejects sandbox, wrong server/GUID, triggers and non-native tables');
for (const first of [{ isSysadmin: 1 }, { isDbOwner: 1 }, { canDeletePayments: 1 }, { canEditPayments: 1 }, { canDeleteInvoices: 1 }]) {
  await rejectCode(() => assertProductionSettlement(metadataRequest(first), integrationGuid), 'FINANCIAL_LOGIN_TOO_PRIVILEGED');
}
await rejectCode(() => assertProductionSettlement(metadataRequest({ integrationId: null }), integrationGuid), 'INTEGRATION_NOT_APPROVED');
await rejectCode(() => assertProductionSettlement(metadataRequest({ canViewDefinition: 0 }), integrationGuid), 'METADATA_VISIBILITY_REQUIRED');
await rejectCode(() => assertProductionSettlement(metadataRequest({ canInsertPayments: 0 }), integrationGuid), 'FINANCIAL_PERMISSIONS_REQUIRED');
for (const second of [{ Enabled: false }, { CashBookNo: 675 }, { UserNo: 45 }, { AccountNo: 3 },
  { actualIntegrationGuid: randomUUID() }, { registeredIntegrationGuid: randomUUID() }, { nativeLedgerTables: 1 }, { ledgerTriggers: 1 }]) {
  await rejectCode(() => assertProductionSettlement(metadataRequest({}, second), integrationGuid), 'PRODUCTION_GUARD_NOT_APPROVED');
}
await rejectCode(() => assertProductionSettlement(metadataRequest({}, {}, { canEditBatches: 1 }), integrationGuid), 'FINANCIAL_LOGIN_TOO_PRIVILEGED');
await rejectCode(() => assertProductionSettlement(metadataRequest(), ''), 'INTEGRATION_IDENTITY_REQUIRED');
await rejectCode(() => openProductionSettlement({}), 'PRODUCTION_DISABLED');
await rejectCode(() => openProductionSettlement({ SUPPLIER_SETTLEMENT_MODE: 'production', SUPPLIER_SETTLEMENT_ENABLE_PRODUCTION: '1' }), 'FINANCIAL_CONFIGURATION_REQUIRED');
assert.throws(() => createSettlementService({}, { key: 'unit', computerName: 'unit', userNo: 2, cashBookNo: 675 }, { production: true }), error => error.code === 'OPERATOR_MAPPING');
pass('Unapproved integration, excessive permissions and sandbox operator mapping fail closed');
const disabledRouter = await configuredSupplierSettlementRouter({ SUPPLIER_SETTLEMENT_MODE: 'production' });
const app = express(); app.use('/api/supplier-settlements', disabledRouter);
let server = await new Promise((resolve, reject) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); s.on('error', reject); });
try {
  const url = `http://127.0.0.1:${server.address().port}/api/supplier-settlements`;
  const caps = await (await fetch(url + '/capabilities')).json();
  assert.equal(caps.mode, 'disabled'); assert.equal(caps.productionSaving, false);
  assert.equal((await fetch(url + '/payments', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status, 503);
} finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); server = null; }
pass('Unconfigured production route remains disabled without taking down the HTTP app');
assert.equal(moneyUnits('643.94'), moneyUnits('643.9400'));
assert.equal(moneyText(moneyUnits('0.0001') + moneyUnits('1.9999')), '2.0000');
assert.throws(() => moneyUnits('1.00001'));
pass('SQL-money equality, four-decimal fractions and excess precision validation');

if (process.argv.includes('--full-clone')) {
  const database = 'TeryaqSupplierPaymentSandbox';
  const pool = await new sql.ConnectionPool({ server: '127.0.0.1', database,
    connectionString: `Driver={SQL Server};Server=127.0.0.1\\SQLEXPRESS;Database=${database};Trusted_Connection=Yes;`,
    options: { trustedConnection: true }, connectionTimeout: 5000, requestTimeout: 20000 }).connect();
  try {
    const actual = (await pool.request().query("SELECT CONVERT(NVARCHAR(128),SERVERPROPERTY('ServerName')) AS serverName,DB_NAME() AS db,(SELECT CONVERT(VARCHAR(36),database_guid) FROM sys.database_recovery_status WHERE database_id=DB_ID()) AS guid")).recordset[0];
    assert.deepEqual(actual, { serverName: 'DESKTOP-3KO7FP8\\SQLEXPRESS', db: database, guid: 'DF414638-FAEF-465E-8F65-A86FA55A9A6B' });
    await assertSandbox(pool.request());
    assert.equal((await pool.request().query("SELECT HAS_PERMS_BY_NAME('dbo.The_Movementrestrictions','OBJECT','UPDATE','Case_Invoice','COLUMN') AS permissionCheck")).recordset[0].permissionCheck, 1);
    const actor = { key: 'full-clone-local-test', userNo: 2, cashBookNo: 675, computerName: 'FULL-CLONE-ROLLBACK-TEST' };
    const service = createSettlementService(pool, actor);
    const snapshot = async () => (await pool.request().query(`SELECT COUNT(*) AS n,MAX(Outstandingvalues_No) AS maximum,SUM(CONVERT(DECIMAL(28,4),Value_paid)) AS total FROM dbo.The_Outstandingvalues;
      SELECT Movementrestrictions_No,Case_Invoice FROM dbo.The_Movementrestrictions WHERE Person_No=9 ORDER BY Movementrestrictions_No;
      SELECT RequestId,State FROM flow_settlements.Batches ORDER BY RequestId`)).recordsets;
    const before = await snapshot();
    const data = await service.getInvoices(9);
    const rows = data.rows.filter(r => !r.caseInvoice && !r.closeInvoice && !r.invalidUnits && !r.invalidLinks && !r.remaining.startsWith('-') && moneyUnits(r.remaining) > 0n);
    assert.ok(rows.length > 1);
    const totalPositive = rows.reduce((sum, row) => sum + moneyUnits(row.remaining), 0n);
    assert.ok(totalPositive > moneyUnits(data.netRemaining), 'Expected retained historical overpayments in the full clone');
    const body = allocations => ({ requestId: randomUUID(), supplierId: 9, amount: moneyText(allocations.reduce((s, r) => s + moneyUnits(r.amount), 0n)),
      date: new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Tripoli', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date()),
      note: 'ROLLBACK-ONLY TEST', paymentType: 'cash', allocations });
    await rejectCode(() => service.post(body(rows.map(r => ({ movementNo: r.movementNo, amount: r.remaining })))), 'DEBT_CHANGED');
    pass('Historical invoice overpayments participate in the full supplier net-debt limit');
    const selected = rows.filter(r => [128596, 147683].includes(r.movementNo));
    assert.equal(selected.length, 2);
    for (const allocations of [
      [{ movementNo: selected[0].movementNo, amount: '0.0001' }],
      [{ movementNo: selected[0].movementNo, amount: selected[0].remaining }],
      [{ movementNo: selected[0].movementNo, amount: '1.0000' }, { movementNo: selected[1].movementNo, amount: '2.0000' }],
    ]) {
      const rollbackService = createSettlementService(pool, actor, { onStage: async (stage, receipt, request) => {
        if (stage !== 'beforeCommit') return;
        let root;
        for (const allocation of receipt.allocations) {
          assert.equal(allocation.stored.Value_paid, -Number(allocation.amount));
          assert.equal(allocation.stored.Account_No, 7);
          root ??= allocation.paymentId;
          assert.equal(allocation.docKind, root === allocation.paymentId ? '0' : String(root));
          const mr = (await request().input('m', sql.Int, allocation.movementNo).query('SELECT Case_Invoice FROM dbo.The_Movementrestrictions WHERE Movementrestrictions_No=@m')).recordset[0];
          assert.equal(mr.Case_Invoice, moneyUnits(allocation.remainingAfter) === 0n);
        }
        throw Object.assign(new Error('Deliberate test failure before commit'), { code: 'TEST_ROLLBACK' });
      } });
      await rejectCode(() => rollbackService.post(body(allocations)), 'TEST_ROLLBACK');
      assert.deepEqual(await snapshot(), before);
    }
    pass('Real full-clone partial/full/multi-invoice INSERT and Case_Invoice changes roll back atomically, retaining baseline rows');
    const original = JSON.parse(fs.readFileSync(new URL('../../audit-snapshots/full-supplier-compatibility-test.json', import.meta.url), 'utf8'));
    const replay = await service.post(original.request);
    assert.equal(replay.replayed, true);
    assert.deepEqual(replay.allocations.map(x => x.paymentId), [167505, 167506]);
    assert.equal((await service.getReceipt(original.request.requestId)).requestId, original.request.requestId);
    await rejectCode(() => service.post({ ...original.request, note: 'different intention' }), 'IDEMPOTENCY_CONFLICT');
    pass('Previously committed durable request replays after process restart; changed payload is rejected');
    await rejectCode(() => service.post({ ...body([{ movementNo: 1, amount: '1' }]), supplierId: 634 }), 'DEBT_CHANGED');
    assert.throws(() => normalizeSettlement({ ...original.request, cashBookNo: 3 }));
    assert.throws(() => normalizeSettlement({ ...original.request, paymentType: 'bank' }));
    await rejectCode(() => createSettlementService(pool, { ...actor, cashBookNo: 3 }, { production: true, integrationGuid }).getInvoices(9), 'PRODUCTION_IDENTITY_MISMATCH');
    pass('Customer-side movement, client-selected cashbook, bank payment and production-on-clone targeting are rejected');
    let secret = randomBytes(24).toString('hex');
    let clock = Date.now();
    const origin = 'http://127.0.0.1:5199';
    const security = createSettlementSecurity({ hash: hashSettlementSecret(secret), origin, secureCookie: false, clock: () => clock });
    const app = express(); app.use('/api/supplier-settlements', createSupplierSettlementRouter({ enabled: true, security, service, origin }));
    server = await new Promise((resolve, reject) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); s.on('error', reject); });
    try {
      const url = `http://127.0.0.1:${server.address().port}/api/supplier-settlements`;
      assert.equal((await fetch(url + '/suppliers/9/invoices')).status, 401);
      assert.equal((await fetch(url + '/payments', { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: '{}' })).status, 401);
      const login = await fetch(url + '/login', { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ secret }) });
      assert.equal(login.status, 200);
      const session = await login.json();
      assert.ok(login.headers.get('set-cookie').includes('HttpOnly'));
      const cookie = login.headers.get('set-cookie').split(';')[0];
      const headers = { Origin: origin, Cookie: cookie, 'x-settlement-csrf': session.csrf, 'Content-Type': 'application/json' };
      assert.equal((await fetch(url + '/suppliers/9/invoices', { headers })).status, 200);
      assert.equal((await fetch(url + '/payments', { method: 'POST', headers: { ...headers, 'x-settlement-csrf': '' }, body: '{}' })).status, 403);
      assert.equal((await fetch(url + '/payments', { method: 'POST', headers: { ...headers, Origin: 'https://other.invalid' }, body: '{}' })).status, 403);
      for (const method of ['DELETE', 'PATCH', 'PUT']) assert.equal((await fetch(url + '/payments/' + original.request.requestId, { method, headers, body: '{}' })).status, 405);
      for (const suffix of ['cancel', 'restore-sandbox']) assert.equal((await fetch(url + '/payments/' + original.request.requestId + '/' + suffix, { method: 'POST', headers, body: '{}' })).status, 405);
      const expiryLogin = await fetch(url + '/login', { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ secret }) });
      secret = '';
      assert.equal(expiryLogin.status, 200);
      const expiryCookie = expiryLogin.headers.get('set-cookie').split(';')[0];
      assert.equal((await fetch(url + '/logout', { method: 'POST', headers, body: '{}' })).status, 200);
      assert.equal((await fetch(url + '/suppliers/9/invoices', { headers })).status, 401);
      for (let n = 0; n < 5; n++) assert.equal((await fetch(url + '/login', { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: '{}' })).status, 401);
      assert.equal((await fetch(url + '/login', { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: '{}' })).status, 429);
      for (let n = 0; n < 60; n++) assert.equal((await fetch(url + '/unimplemented-test-path', { headers: { Cookie: expiryCookie } })).status, 404);
      assert.equal((await fetch(url + '/unimplemented-test-path', { headers: { Cookie: expiryCookie } })).status, 429);
      clock += 31 * 24 * 60 * 60000;
      assert.equal((await fetch(url + '/suppliers/9/invoices', { headers: { Cookie: expiryCookie } })).status, 401);
      assert.deepEqual(await snapshot(), before);
      pass('Real HTTP session, CSRF, exact Origin, logout/expiry and brute-force checks; edit/delete/cancel remain forbidden');
    } finally { secret = ''; server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); server = null; }
    console.log(JSON.stringify({ database, preservedSupplier9NetRemaining: data.netRemaining, preservedInvoice61: selected[0].remaining, preservedInvoice66: selected[1].remaining,
      productionDml: false, nativeDesktopConcurrency: 'NOT_TESTED', integrationCrossDatabaseCommit: 'PENDING_APPROVAL' }));
  } finally { await pool.close(); }
}
console.log(JSON.stringify({ passedGroups: checks.length, checks }));

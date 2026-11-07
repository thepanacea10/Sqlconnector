import 'dotenv/config';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { randomBytes, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { hostname } from 'node:os';
import express from 'express';
import { sql, buildSqlConfig, executeReadonlyQuery, closePool } from '../backend/db.js';
import { getConnectionSettings } from '../backend/configStore.js';
import { assertSandbox, createSettlementService, moneyUnits, normalizeSettlement, SANDBOX_DATABASE, SANDBOX_MARKER } from '../backend/supplierSettlements.js';
import { createSettlementSecurity, hashSettlementSecret } from '../backend/supplierSettlementSecurity.js';
import { createSupplierSettlementRouter } from '../backend/routes/supplierSettlementRoutes.js';
import { validateReadonlyQuery } from '../backend/queryGuard.js';

if (!process.argv.includes('--sandbox-only')) throw Error('Explicit --sandbox-only is required.');
const root = 'E:/Test_Almohaseb_Old/audit-snapshots';
const baseline = path.join(root, 'supplier-634-payment-before-2026-11-01T23-53-29-449Z');
const nativeAfter = path.join(root, 'supplier-634-payment-after-2026-11-01T23-56-59-669Z');
const read = (folder, name) => JSON.parse(gunzipSync(fs.readFileSync(path.join(folder, `${name}.json.gz`)))).rows;
const columns = read(baseline, 'schema');
const tables = ['The_Persons', 'The_Account', 'The_Movementrestrictions', 'The_Details', 'The_Units', 'The_Outstandingvalues'];
const actor = { key: 'local-sandbox-accountant', userNo: 2, cashBookNo: 3, computerName: hostname() };
const checks = [];
const report = { database: SANDBOX_DATABASE, baseline, productionWrites: false, checks, startedUtc: new Date().toISOString() };
const settings = await getConnectionSettings();
let admin, pool, server;
const pass = name => { checks.push({ name, passed: true }); console.log('PASS', name); };
const quote = s => `[${s.replaceAll(']', ']]')}]`;

function sqlType(c) {
  if (['nvarchar', 'varchar'].includes(c.dataType)) return `${c.dataType}(${c.max_length === -1 ? 'MAX' : c.max_length / (c.dataType === 'nvarchar' ? 2 : 1)})`;
  if (['decimal', 'numeric'].includes(c.dataType)) return `${c.dataType}(${c.precision},${c.scale})`;
  return c.dataType;
}

function inputType(c) {
  return { int: sql.Int, smallint: sql.SmallInt, bit: sql.Bit, real: sql.Real, float: sql.Float, money: sql.Money, datetime: sql.DateTime,
    nvarchar: sql.NVarChar(c.max_length === -1 ? sql.MAX : c.max_length / 2), varchar: sql.VarChar(c.max_length === -1 ? sql.MAX : c.max_length) }[c.dataType];
}

async function seed(table, rows) {
  if (!rows.length) return;
  const cols = columns.filter(c => c.tableName === table && Object.hasOwn(rows[0], c.name));
  for (let offset = 0; offset < rows.length; offset += 40) {
    const request = pool.request();
    const values = rows.slice(offset, offset + 40).map((row, n) => `(${cols.map((c, k) => {
      const key = `p${n}_${k}`;
      const v = c.dataType === 'datetime' && row[c.name] ? new Date(row[c.name]).toISOString().slice(0, 23) : row[c.name];
      request.input(key, c.dataType === 'datetime' ? sql.VarChar(23) : inputType(c), v ?? null);
      return c.dataType === 'datetime' ? `CONVERT(DATETIME,@${key},126)` : `@${key}`;
    }).join(',')})`);
    await request.query(`SET IDENTITY_INSERT dbo.${quote(table)} ON;
      INSERT dbo.${quote(table)} (${cols.map(c => quote(c.name)).join(',')}) VALUES ${values.join(',')};
      SET IDENTITY_INSERT dbo.${quote(table)} OFF;`);
  }
}

let fixturePersons;
async function resetFixture() {
  await assertSandbox(pool.request());
  const nativeTables = (await pool.request().query("SELECT COUNT(*) AS n FROM sys.tables WHERE schema_id=SCHEMA_ID('dbo')")).recordset[0].n;
  assert.equal(nativeTables, tables.length, 'Refusing to reset a full restored database; fixture cleanup is only for the six-table test database.');
  await pool.request().batch(`DELETE flow_settlements.Batches;
    DELETE dbo.The_Outstandingvalues; DELETE dbo.The_Details; DELETE dbo.The_Movementrestrictions;
    DELETE dbo.The_Units; DELETE dbo.The_Account; DELETE dbo.The_Persons;`);
  await seed('The_Persons', fixturePersons);
  for (const [t, f] of [['The_Account', 'accounts'], ['The_Movementrestrictions', 'supplier_movements'], ['The_Details', 'supplier_details'], ['The_Units', 'supplier_units'], ['The_Outstandingvalues', 'supplier_payments']]) await seed(t, read(baseline, f));
  for (const r of read(baseline, 'identities_end').filter(r => tables.includes(r.tableName))) {
    await pool.request().batch(`DBCC CHECKIDENT ('dbo.${r.tableName}', RESEED, ${Number(r.last_value)}) WITH NO_INFOMSGS`);
  }
}

const payload = (amount = '100.0000', allocations = [{ movementNo: 149758, amount }]) => ({ requestId: randomUUID(), supplierId: 634, amount, date: '2026-10-25', paymentType: 'cash', note: '', allocations });
const paymentCount = async () => (await pool.request().query('SELECT COUNT(*) AS n FROM dbo.The_Outstandingvalues')).recordset[0].n;
const expectReject = async (fn, code) => assert.rejects(fn, e => e.code === code);

try {
  fixturePersons = (await executeReadonlyQuery('SELECT Person_No,Person_Name,Person_Kind,Person_Status FROM dbo.The_Persons WHERE Person_No IN (2,3,634)')).recordset;
  assert.equal(fixturePersons.find(r => r.Person_No === actor.userNo)?.Person_Kind, 1);
  assert.equal(fixturePersons.find(r => r.Person_No === actor.cashBookNo)?.Person_Kind, 10);
  // The production connection above is SELECT-only. DDL below uses master solely
  // to create the named sandbox; every subsequent write uses that sandbox pool.
  admin = await new sql.ConnectionPool(buildSqlConfig({ ...settings, database: 'master' })).connect();
  const exists = (await admin.request().input('name', sql.NVarChar(128), SANDBOX_DATABASE).query('SELECT DB_ID(@name) AS id')).recordset[0].id;
  if (!exists) await admin.request().batch(`CREATE DATABASE [${SANDBOX_DATABASE}]`);
  await admin.close(); admin = null;
  pool = await new sql.ConnectionPool(buildSqlConfig({ ...settings, database: SANDBOX_DATABASE })).connect();
  assert.equal((await pool.request().query('SELECT DB_NAME() AS name')).recordset[0].name, SANDBOX_DATABASE);
  const guard = (await pool.request().query("SELECT OBJECT_ID('flow_settlements.EnvironmentGuard') AS id")).recordset[0].id;
  if (!guard) {
    if (exists) throw Error('Existing database has no sandbox marker; refusing to modify it.');
    await pool.request().batch('CREATE SCHEMA flow_settlements');
    await pool.request().batch(`CREATE TABLE flow_settlements.EnvironmentGuard (id INT NOT NULL PRIMARY KEY, marker VARCHAR(80) NOT NULL);
      INSERT flow_settlements.EnvironmentGuard VALUES (1,'${SANDBOX_MARKER}');
      CREATE TABLE flow_settlements.Batches (
        RequestId VARCHAR(36) NOT NULL PRIMARY KEY, BodyHash CHAR(64) NOT NULL, ActorKey NVARCHAR(80) NOT NULL,
        PersonNo INT NOT NULL, UserNo INT NOT NULL, CashBookNo INT NOT NULL, State VARCHAR(20) NOT NULL,
        Receipt NVARCHAR(MAX) NOT NULL, CreatedAt DATETIME NOT NULL,
        RestoredAt DATETIME NULL, RestoreReason NVARCHAR(200) NULL, RestoredBy NVARCHAR(80) NULL,
        CONSTRAINT CK_SettlementState CHECK (State IN ('posted','restored')));`);
    for (const table of tables) {
      const defs = columns.filter(c => c.tableName === table).map(c => `${quote(c.name)} ${sqlType(c)}${c.is_identity ? ' IDENTITY(1,1) PRIMARY KEY' : ''} ${c.is_nullable ? 'NULL' : 'NOT NULL'}`);
      await pool.request().batch(`CREATE TABLE dbo.${quote(table)} (${defs.join(',')})`);
    }
    for (const fk of read(baseline, 'foreign_keys').filter(r => tables.includes(r.sourceTable) && tables.includes(r.targetTable))) {
      await pool.request().batch(`ALTER TABLE dbo.${quote(fk.sourceTable)} ADD CONSTRAINT ${quote(fk.name)} FOREIGN KEY (${quote(fk.sourceColumn)}) REFERENCES dbo.${quote(fk.targetTable)} (${quote(fk.targetColumn)})`);
    }
  }
  await assertSandbox(pool.request());
  await resetFixture();
  const service = createSettlementService(pool, actor);
  const invoices = (await service.getInvoices(634)).rows;
  const original = read(baseline, 'supplier_invoice_balances');
  for (const r of invoices) assert.equal(Number(r.total).toFixed(4), Number(original.find(x => x.Movementrestrictions_No === r.movementNo).invoiceTotal).toFixed(4));
  pass('Real supplier fixture and native invoice formula agree at SQL money precision');
  assert.equal(moneyUnits('643.9400'), moneyUnits('643.94'));
  assert.equal(moneyUnits('0.0001'), 1n);
  assert.throws(() => moneyUnits('0.00001'));
  assert.throws(() => normalizeSettlement({ ...payload(), amount: '-1' }));
  pass('Exact equality, fractional precision and invalid input');

  const native = await service.post(payload('10000', [{ movementNo: 149758, amount: '1576' }, { movementNo: 142422, amount: '8424' }]));
  const nativeRows = read(nativeAfter, 'supplier_payments').filter(r => r.Outstandingvalues_No > 155890);
  for (const [i, allocation] of native.allocations.entries()) {
    const actual = allocation.stored, expected = nativeRows[i];
    for (const field of ['Movementrestrictions_No', 'Value_paid', 'Person_No', 'Account_No', 'Type_Payment', 'Doc_No', 'Doc_Exp', 'Doc_Side', 'User_No', 'CashBook_No', 'Comment']) assert.equal(actual[field], expected[field]);
    assert.equal(actual.Date_paid.toISOString(), expected.Date_paid);
    assert.equal(actual.Doc_Kind, i === 0 ? '0' : String(native.allocations[0].paymentId));
  }
  assert.equal(native.allocations[0].remainingAfter, '0.0000');
  assert.equal(native.allocations[1].remainingAfter, '4827.5500');
  const nativeInvoices = (await service.getInvoices(634)).rows;
  for (const r of read(nativeAfter, 'supplier_movements')) assert.equal(nativeInvoices.find(x => x.movementNo === r.Movementrestrictions_No).caseInvoice, r.Case_Invoice);
  const afterBalance = Number(read(nativeAfter, 'supplier_balance')[0].flowSupplierBalance).toFixed(4);
  assert.equal((-nativeInvoices.reduce((sum, r) => sum + Number(r.remaining), 0)).toFixed(4), afterBalance);
  assert.equal((await service.getReceipt(native.requestId)).requestId, native.requestId);
  report.nativeComparison = { total: native.amount, allocations: native.allocations.map(r => ({ movementNo: r.movementNo, amount: r.amount, paymentId: r.paymentId, docKind: r.docKind, remainingAfter: r.remainingAfter })) };
  pass('Two-invoice payment matches captured Almohaseb cash operation and Doc_Kind relationship');
  await service.restoreSandbox(native.requestId, 'Restore captured native-operation experiment');
  assert.equal(await paymentCount(), 1);
  assert.equal((await service.getInvoices(634)).rows.find(r => r.movementNo === 149758).caseInvoice, false);
  const retained = (await pool.request().query('SELECT State,Receipt,RestoreReason FROM flow_settlements.Batches')).recordset[0];
  assert.equal(retained.State, 'restored'); assert.ok(retained.Receipt.includes(native.requestId)); assert.ok(retained.RestoreReason);
  pass('Sandbox restoration preserves original receipt and reason and restores balance/Case_Invoice');

  await resetFixture();
  const partial = await service.post(payload('100.0001'));
  assert.equal(partial.allocations[0].remainingAfter, '1475.9999');
  assert.equal((await service.getInvoices(634)).rows.find(r => r.movementNo === 149758).caseInvoice, false);
  const full = await service.post(payload('1475.9999'));
  assert.equal(full.allocations[0].remainingAfter, '0.0000');
  assert.equal((await service.getInvoices(634)).rows.find(r => r.movementNo === 149758).caseInvoice, true);
  await expectReject(() => service.post(payload('0.0001')), 'INVOICE_CHANGED');
  await expectReject(() => service.restoreSandbox(partial.requestId, 'Later payment must block restoration'), 'RESTORE_CONFLICT');
  pass('Partial, final completion, zero remaining and unsafe restoration rejection');

  await resetFixture();
  const repeated = payload();
  const clickResults = await Promise.allSettled(Array.from({ length: 4 }, () => service.post(repeated)));
  const retry = await createSettlementService(pool, actor).post(repeated);
  assert.equal(retry.replayed, true); assert.equal(await paymentCount(), 2);
  const childReplay=execFileSync(process.execPath,['--input-type=module','-e',`
    import 'dotenv/config'; import fs from 'node:fs';
    import {sql,buildSqlConfig} from './backend/db.js'; import {getConnectionSettings} from './backend/configStore.js';
    import {SANDBOX_DATABASE,createSettlementService} from './backend/supplierSettlements.js';
    const data=JSON.parse(fs.readFileSync(0,'utf8'));
    const p=await new sql.ConnectionPool(buildSqlConfig({...await getConnectionSettings(),database:SANDBOX_DATABASE})).connect();
    try {const result=await createSettlementService(p,data.actor).post(data.body);console.log(JSON.stringify({replayed:result.replayed,id:result.requestId}));}finally{await p.close();}
  `],{input:JSON.stringify({actor,body:repeated}),encoding:'utf8',timeout:30000});
  assert.deepEqual(JSON.parse(childReplay),{replayed:true,id:repeated.requestId});
  assert.equal(await paymentCount(),2);
  assert.ok(clickResults.some(r => r.status === 'fulfilled'));
  await expectReject(() => service.post({ ...repeated, note: 'different payload' }), 'IDEMPOTENCY_CONFLICT');
  await expectReject(() => createSettlementService(pool, { ...actor, key: 'different-operator' }).post(repeated), 'IDEMPOTENCY_CONFLICT');
  pass('Repeated clicks, restarted service, durable replay and changed-payload/operator rejection');

  await resetFixture();
  const concurrent = await Promise.allSettled([service.post(payload('1000')), service.post(payload('1000'))]);
  assert.equal(concurrent.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(await paymentCount(), 2);
  assert.equal((await service.getInvoices(634)).rows.find(r => r.movementNo === 149758).remaining, '576.0000');
  pass('Concurrent different requests cannot overpay the same invoice');

  await resetFixture();
  const failBody = payload('10000', [{ movementNo: 149758, amount: '1576' }, { movementNo: 142422, amount: '8424' }]);
  await assert.rejects(() => createSettlementService(pool, actor, { onStage: async stage => { if (stage === 'afterInsert') throw Error('Injected transaction failure'); } }).post(failBody));
  assert.equal(await paymentCount(), 1);
  assert.equal((await pool.request().query('SELECT COUNT(*) AS n FROM flow_settlements.Batches')).recordset[0].n, 0);
  assert.equal((await service.getInvoices(634)).rows.find(r => r.movementNo === 149758).caseInvoice, false);
  await service.post(failBody); assert.equal(await paymentCount(), 3);
  pass('Failure midway rolls back payment, Case_Invoice and idempotency; retry posts once');

  await resetFixture();
  await pool.request().batch('ALTER TABLE dbo.The_Outstandingvalues ADD CONSTRAINT CK_TestInjectedFailure CHECK (Value_paid<>-8424)');
  try { await assert.rejects(() => service.post(failBody)); }
  finally { await pool.request().batch('ALTER TABLE dbo.The_Outstandingvalues DROP CONSTRAINT CK_TestInjectedFailure'); }
  assert.equal(await paymentCount(),1);
  assert.equal((await service.getInvoices(634)).rows.find(r=>r.movementNo===149758).caseInvoice,false);
  assert.equal((await pool.request().query('SELECT COUNT(*) AS n FROM flow_settlements.Batches')).recordset[0].n,0);
  await assert.rejects(() => createSettlementService(pool,actor,{onStage:async stage=>{if(stage==='beforeCommit')throw Error('Injected failure after durable receipt insertion');}}).post(failBody));
  assert.equal(await paymentCount(),1);
  assert.equal((await pool.request().query('SELECT COUNT(*) AS n FROM flow_settlements.Batches')).recordset[0].n,0);
  pass('Real SQL constraint failure on second allocation and precommit audit failure roll back all effects');

  await resetFixture();
  const lostResponse = payload();
  await assert.rejects(() => createSettlementService(pool, actor, { onStage: async stage => { if (stage === 'afterCommit') throw Error('Injected lost commit response'); } }).post(lostResponse));
  const recovered = await createSettlementService(pool, actor).post(lostResponse);
  assert.equal(recovered.replayed, true); assert.equal(await paymentCount(), 2);
  pass('Lost response after commit recovers original durable receipt without a second payment');

  await resetFixture();
  await expectReject(() => createSettlementService(pool, { ...actor, cashBookNo: 634 }).post(payload()), 'OPERATOR_MAPPING');
  await expectReject(() => service.post({ ...payload(), supplierId: 3 }), 'INVOICE_CHANGED');
  await expectReject(() => service.post({ ...payload(), userNo: 2 }), 'INVALID_INPUT');
  await expectReject(() => service.post({ ...payload(), paymentType: 'bank' }), 'INVALID_INPUT');
  await expectReject(() => service.post(payload('1', [{ movementNo: 142625, amount: '1' }])), 'INVOICE_CHANGED');
  await pool.request().query('UPDATE dbo.The_Movementrestrictions SET Account_No=8 WHERE Movementrestrictions_No=149758');
  await expectReject(() => service.post(payload()), 'UNSUPPORTED_LEDGER');
  await pool.request().query('UPDATE dbo.The_Movementrestrictions SET Account_No=7 WHERE Movementrestrictions_No=149758');
  assert.throws(() => validateReadonlyQuery('INSERT dbo.The_Outstandingvalues DEFAULT VALUES'));
  await expectReject(() => createSettlementService({ config: { database: 'AlmohasebSQL' } }, actor).post(payload()), 'PRODUCTION_DISABLED');
  assert.equal(await paymentCount(), 1);
  pass('Untrusted mapping, wrong supplier, client actor override, noncash and closed-invoice rejection; SELECT guard unchanged');

  const secret = randomBytes(32).toString('hex');
  const origin = 'http://127.0.0.1:5199';
  let securityTime = Date.now();
  const security = createSettlementSecurity({ hash: hashSettlementSecret(secret), origin, secureCookie: false, clock: () => securityTime });
  const app = express();
  app.use('/api/supplier-settlements', createSupplierSettlementRouter({ enabled: true, security, service, origin }));
  app.use('/disabled', createSupplierSettlementRouter());
  server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}/api/supplier-settlements`;
  const http = (url, method = 'GET', body, headers = {}) => fetch(base + url, { method, headers: { 'Content-Type': 'application/json', Origin: origin, ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  const preflight=await fetch(base+'/payments',{method:'OPTIONS',headers:{Origin:origin,'Access-Control-Request-Method':'POST','Access-Control-Request-Headers':'content-type,x-settlement-csrf'}});
  assert.equal(preflight.status,204);assert.equal(preflight.headers.get('access-control-allow-origin'),origin);assert.equal(preflight.headers.get('access-control-allow-credentials'),'true');
  assert.equal((await http('/payments', 'POST', payload())).status, 401);
  assert.equal((await http('/payments/00000000-0000-4000-8000-000000000000')).status, 401);
  assert.equal((await http('/suppliers/634/invoices')).status, 401);
  assert.equal((await http('/login', 'POST', { secret: 'incorrect-test-password' })).status, 401);
  assert.equal((await http('/login', 'POST', { secret }, { Origin: 'https://untrusted.invalid' })).status, 403);
  const login = await http('/login', 'POST', { secret });
  assert.equal(login.status, 200);
  const cookieHeader = login.headers.get('set-cookie');
  assert.ok(cookieHeader.includes('HttpOnly')); assert.ok(cookieHeader.includes('SameSite=Strict'));
  const auth = await login.json(), headers = { Cookie: cookieHeader.split(';')[0], 'x-settlement-csrf': auth.csrf };
  assert.equal((await (await http('/session', 'GET', undefined, headers)).json()).authenticated, true);
  assert.equal((await http('/payments', 'POST', payload(), { Cookie: headers.Cookie })).status, 403);
  assert.equal((await http('/payments', 'POST', payload(), headers)).status, 200);
  for (let n = 0; n < 65; n++) await http('/suppliers/634/invoices', 'GET', undefined, headers);
  assert.equal((await http('/suppliers/634/invoices', 'GET', undefined, headers)).status, 429);
  securityTime += 60000;
  assert.equal((await http('/logout', 'POST', {}, headers)).status, 200);
  assert.equal((await http('/payments', 'POST', payload(), headers)).status, 401);
  assert.equal((await fetch(base.replace('/api/supplier-settlements', '/disabled/payments'), { method: 'POST' })).status, 503);
  for (let n = 0; n < 5; n++) assert.equal((await http('/login', 'POST', { secret: 'incorrect-test-password' })).status, 401);
  assert.equal((await http('/login', 'POST', { secret })).status, 429);
  securityTime += 16 * 60000;
  const freshLogin = await http('/login', 'POST', { secret });
  assert.equal(freshLogin.status, 200);
  const expiredCookie = freshLogin.headers.get('set-cookie').split(';')[0];
  securityTime += 31 * 24 * 60 * 60000;
  assert.equal((await (await http('/session', 'GET', undefined, { Cookie: expiredCookie })).json()).authenticated, false);
  assert.equal((await http('/suppliers/634/invoices', 'GET', undefined, { Cookie: expiredCookie })).status, 401);
  pass('Real HTTP authorization, origin, CSRF, session/logout, login rate limit and disabled-production gate');
  await resetFixture();
  pass('Sandbox financial fixture restored after tests; no production DML or permissions modified');
  report.completedUtc = new Date().toISOString(); report.passed = true;
} catch (error) {
  report.passed = false; report.error = error.message; console.error(error); process.exitCode = 1;
} finally {
  fs.mkdirSync(root, { recursive: true });
  const reportPath = path.join(root, `supplier-settlement-tests-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2)); console.log('REPORT', reportPath);
  if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
  if (pool) await pool.close(); if (admin) await admin.close(); await closePool();
}

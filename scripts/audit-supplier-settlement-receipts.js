import 'dotenv/config';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { sql, buildSqlConfig } from '../backend/db.js';
import { productionReadSettings } from '../backend/supplierSettlementProduction.js';

const phase = process.argv.includes('--after') ? 'after' : 'before';
const reportPath = new URL(`../../audit-snapshots/supplier-receipt-production-${phase}.json`, import.meta.url);
if (phase === 'before' && fs.existsSync(reportPath)) throw Error('The original audit snapshot must not be overwritten.');
const queries = {
  identity: `SELECT GETDATE() capturedAt,DB_NAME() databaseName,CONVERT(NVARCHAR(128),SERVERPROPERTY('ServerName')) serverName`,
  batches: `SELECT RequestId,ActorKey,PersonNo,UserNo,CashBookNo,State,CreatedAt,Receipt FROM [TeryaqFlowIntegration].flow_settlements.Batches ORDER BY CreatedAt DESC,RequestId`,
  methods: `SELECT ov.Type_Payment,ov.Account_No,a.Account_Name,ov.CashBook_No,cp.Person_Name cashbookName,COUNT(*) AS [rows],MIN(ov.Date_paid) firstDate,MAX(ov.Date_paid) lastDate,SUM(CONVERT(DECIMAL(28,4),ov.Value_paid)) signedTotal
    FROM dbo.The_Outstandingvalues ov LEFT JOIN dbo.The_Account a ON a.Account_No=ov.Account_No
    LEFT JOIN dbo.The_Persons cp ON cp.Person_No=ov.CashBook_No WHERE ov.Account_No=7
    GROUP BY ov.Type_Payment,ov.Account_No,a.Account_Name,ov.CashBook_No,cp.Person_Name ORDER BY COUNT(*) DESC`,
};
let pool;
try {
  pool = await new sql.ConnectionPool(buildSqlConfig(await productionReadSettings())).connect();
  const report = { readOnly: true, queries };
  for (const [name, query] of Object.entries(queries)) report[name] = (await pool.request().query(query)).recordset;
  report.batches = report.batches.map(row => ({ ...row, Receipt: JSON.parse(row.Receipt) }));
  const before = phase === 'after' ? JSON.parse(fs.readFileSync(new URL('../../audit-snapshots/supplier-receipt-production-before.json', import.meta.url), 'utf8')) : null;
  const latest = before?.batches[0] || report.batches[0];
  if (!latest) throw Error('No confirmed production payment exists to audit.');
  const ids = latest.Receipt.allocations.map(row => row.paymentId);
  assert.ok(ids.length && ids.every(Number.isInteger));
  report.queries.latestNative = `SELECT ov.*,mr.Purchase_invoice,mr.Movementrestrictions_Date invoiceDate,mr.Case_Invoice,mr.Close_Invoice,p.Person_Name supplierName,a.Account_Name
    FROM dbo.The_Outstandingvalues ov LEFT JOIN dbo.The_Movementrestrictions mr ON mr.Movementrestrictions_No=ov.Movementrestrictions_No
    LEFT JOIN dbo.The_Persons p ON p.Person_No=ov.Person_No LEFT JOIN dbo.The_Account a ON a.Account_No=ov.Account_No
    WHERE ov.Outstandingvalues_No IN(${ids.join(',')}) ORDER BY ov.Outstandingvalues_No`;
  report.latestNative = (await pool.request().query(report.queries.latestNative)).recordset;
  const movements = latest.Receipt.allocations.map(row => row.movementNo);
  assert.ok(movements.every(Number.isInteger));
  report.queries.invoiceBalances = `SELECT mr.Movementrestrictions_No,mr.Purchase_invoice,mr.Case_Invoice,
    CONVERT(VARCHAR(40),CAST(t.total AS DECIMAL(19,4))) originalTotal,
    CONVERT(VARCHAR(40),CAST(p.paid AS DECIMAL(19,4))) totalPaid,
    CONVERT(VARCHAR(40),CAST(t.total AS DECIMAL(19,4))-CAST(p.paid AS DECIMAL(19,4))) remaining
    FROM dbo.The_Movementrestrictions mr OUTER APPLY(SELECT SUM(ISNULL(d.Charge_Value,0)/CASE WHEN ISNULL(u.factor,0)=0 THEN 1 ELSE u.factor END*ISNULL(d.Item_Quntity,0)) total
      FROM dbo.The_Details d LEFT JOIN(SELECT Item_No,MAX(Unit_OldQuantity) factor FROM dbo.The_Units GROUP BY Item_No) u ON u.Item_No=d.Item_No WHERE d.Movementrestrictions_No=mr.Movementrestrictions_No) t
    OUTER APPLY(SELECT SUM(ABS(ISNULL(ov.Value_paid,0))) paid FROM dbo.The_Outstandingvalues ov WHERE ov.Movementrestrictions_No=mr.Movementrestrictions_No) p
    WHERE mr.Account_No=7 AND mr.Movementrestrictions_No IN(${movements.join(',')})`;
  report.invoiceBalances = (await pool.request().query(report.queries.invoiceBalances)).recordset;
  report.supplierHistory = (await pool.request().input('person', sql.Int, latest.PersonNo).query('SELECT * FROM dbo.The_Outstandingvalues WHERE Person_No=@person ORDER BY Outstandingvalues_No')).recordset;
  report.historicalMaxId = before?.historicalMaxId || Math.max(...report.supplierHistory.map(row => row.Outstandingvalues_No));
  report.historicalHash = createHash('sha256').update(JSON.stringify(report.supplierHistory.filter(row => row.Outstandingvalues_No <= report.historicalMaxId))).digest('hex');
  for (const allocation of latest.Receipt.allocations) {
    const native = report.latestNative.find(row => row.Outstandingvalues_No === allocation.paymentId);
    assert.ok(native);
    assert.equal(native.Value_paid, -Number(allocation.amount));
    assert.equal(native.Movementrestrictions_No, allocation.movementNo);
    assert.equal(native.Person_No, latest.PersonNo);
    assert.equal(native.Account_No, 7);
    assert.equal(native.User_No, 2);
    assert.equal(native.CashBook_No, 3);
    assert.equal(JSON.stringify(Object.fromEntries(Object.keys(allocation.stored).map(key => [key, native[key]]))), JSON.stringify(allocation.stored));
  }
  report.receiptMatchesNative = true;
  if (before) {
    assert.equal(report.historicalHash, before.historicalHash);
    for (const batch of before.batches) assert.deepEqual(JSON.parse(JSON.stringify(report.batches.find(row => row.RequestId === batch.RequestId))), batch);
    report.oldNativeRowsAndReceiptsUnchanged = true;
  }
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ identity: report.identity, batches: report.batches, latestNative: report.latestNative, invoiceBalances: report.invoiceBalances, methods: report.methods,
    historicalRows: report.supplierHistory.length, receiptMatchesNative: true, oldNativeRowsAndReceiptsUnchanged: report.oldNativeRowsAndReceiptsUnchanged }, null, 2));
} finally { await pool?.close(); }

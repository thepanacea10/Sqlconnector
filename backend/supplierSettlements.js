import { createHash } from 'node:crypto';
import { sql, buildSqlConfig } from './db.js';
import { getConnectionSettings } from './configStore.js';
import { assertProductionSettlement, productionReadSettings, PRODUCTION_BATCHES, PRODUCTION_SETTLEMENT } from './supplierSettlementProduction.js';

export const SANDBOX_DATABASE = 'TeryaqSupplierPaymentSandbox';
export const SANDBOX_MARKER = 'supplier-settlement-sandbox-v1';
export const DEFAULT_SETTLEMENT_NOTE = 'سداد Flow';
// Only this mapping has production approval. A shared cashbook does not make other methods cash.
export const APPROVED_SETTLEMENT_METHODS = Object.freeze([
  Object.freeze({ id: 'cash', label: 'نقداً', typePayment: 'نقداً', accountNo: 7, cashBookNo: 3 }),
]);

export function settlementError(code, message, statusCode = 409) {
  return Object.assign(new Error(message), { code, statusCode });
}

export function moneyUnits(value) {
  if (typeof value !== 'string' || !/^\d{1,10}(\.\d{1,4})?$/.test(value)) {
    throw settlementError('INVALID_MONEY', 'أدخل مبلغًا صحيحًا بدقة لا تتجاوز أربع منازل.', 400);
  }
  const [whole, fraction = ''] = value.split('.');
  return BigInt(whole) * 10000n + BigInt(fraction.padEnd(4, '0'));
}

export function moneyText(units) {
  const negative = units < 0n;
  const abs = negative ? -units : units;
  return `${negative ? '-' : ''}${abs / 10000n}.${String(abs % 10000n).padStart(4, '0')}`;
}

function signedMoneyUnits(value) {
  return value?.startsWith('-') ? -moneyUnits(value.slice(1)) : moneyUnits(value);
}

function invoiceNetRemaining(rows) {
  if (rows.some(row => row.invalidUnits || row.invalidLinks || typeof row.remaining !== 'string')) {
    throw settlementError('UNSUPPORTED_LEDGER', 'تعذر إثبات صافي المديونية بسبب بيانات وحدات أو روابط غير صالحة.');
  }
  return rows.reduce((total, row) => total + signedMoneyUnits(row.remaining), 0n);
}

function positiveId(value) {
  if (!Number.isInteger(value) || value <= 0 || value > 2147483647) {
    throw settlementError('INVALID_ID', 'معرف غير صالح.', 400);
  }
  return value;
}

export function normalizeSettlement(input) {
  if (!input || Object.keys(input).some(k => !['requestId', 'supplierId', 'amount', 'date', 'note', 'paymentType', 'allocations'].includes(k))) {
    throw settlementError('INVALID_INPUT', 'حقول السداد غير صالحة.', 400);
  }
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(input.requestId || '')) {
    throw settlementError('INVALID_REQUEST_ID', 'معرف إعادة المحاولة غير صالح.', 400);
  }
  if (input.paymentType !== 'cash' || !/^\d{4}-\d{2}-\d{2}$/.test(input.date || '') ||
      !Number.isFinite(Date.parse(`${input.date}T00:00:00Z`)) || new Date(`${input.date}T00:00:00Z`).toISOString().slice(0, 10) !== input.date || input.date < '1753-01-01' ||
      typeof input.note !== 'string' || input.note.length > 200 || !Array.isArray(input.allocations) || !input.allocations.length || input.allocations.length > 100) {
    throw settlementError('INVALID_INPUT', 'تحقق من التاريخ والملاحظة واختيار الفواتير. السداد النقدي فقط متاح.', 400);
  }
  const allocations = input.allocations.map(row => {
    if (!row || Object.keys(row).some(k => !['movementNo', 'amount'].includes(k)) || moneyUnits(row.amount) <= 0n) {
      throw settlementError('INVALID_ALLOCATION', 'اختر مبلغًا موجبًا لكل فاتورة.', 400);
    }
    return { movementNo: positiveId(row.movementNo), amount: moneyText(moneyUnits(row.amount)) };
  });
  if (new Set(allocations.map(r => r.movementNo)).size !== allocations.length) {
    throw settlementError('DUPLICATE_INVOICE', 'الفاتورة مكررة في التخصيص.', 400);
  }
  const total = allocations.reduce((s, r) => s + moneyUnits(r.amount), 0n);
  if (total <= 0n || total !== moneyUnits(input.amount)) {
    throw settlementError('ALLOCATION_TOTAL', 'يجب أن يساوي مجموع التخصيصات مبلغ السداد.', 400);
  }
  return { requestId: input.requestId.toLowerCase(), supplierId: positiveId(input.supplierId), amount: moneyText(total), date: input.date, note: input.note.trim() || DEFAULT_SETTLEMENT_NOTE, paymentType: 'cash', allocations };
}

export function receiptDocument(receipt) {
  const allocations = receipt.allocations.map(row => ({ movementNo: row.movementNo, invoiceNo: row.invoiceNo,
    paymentId: row.paymentId, amount: row.amount, remainingAfter: row.remainingAfter }));
  const methods = new Set(receipt.allocations.map(row => row.stored?.Type_Payment).filter(Boolean));
  return { requestId: receipt.requestId, state: receipt.state, mode: receipt.mode, supplierId: receipt.supplierId,
    supplierName: receipt.supplierName, amount: receipt.amount, date: receipt.date, note: receipt.note,
    userName: receipt.userName, cashBookName: receipt.cashBookName, recordedAt: receipt.recordedAt,
    receiptNumber: allocations[0]?.paymentId, paymentMethod: receipt.paymentMethod || (methods.size === 1 ? [...methods][0] : null),
    supplierRemainingAfter: receipt.supplierRemainingAfter ?? null,
    allocatedRemainingAfter: allocations.every(row => typeof row.remainingAfter === 'string')
      ? moneyText(allocations.reduce((sum, row) => sum + signedMoneyUnits(row.remainingAfter), 0n)) : null, allocations };
}

export function matchesSettlementRetry(existing, actorKey, normalized, originalNote) {
  if (existing.ActorKey !== actorKey) return false;
  const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
  if (existing.BodyHash === hash(normalized)) return true;
  return originalNote.trim() === '' && existing.BodyHash === hash({ ...normalized, note: '' }) && JSON.parse(existing.Receipt).note === '';
}

export async function assertSandbox(request) {
  const result = await request.query(`SELECT DB_NAME() AS databaseName,
    (SELECT marker FROM flow_settlements.EnvironmentGuard WHERE id = 1) AS marker,
    (SELECT COUNT(*) FROM sys.triggers WHERE is_disabled = 0 AND parent_id IN
      (OBJECT_ID('dbo.The_Outstandingvalues'), OBJECT_ID('dbo.The_Movementrestrictions'))) AS activeTriggers,
    (SELECT COUNT(*) FROM sys.tables WHERE schema_id=SCHEMA_ID('dbo') AND name IN
      ('The_Outstandingvalues','The_Movementrestrictions')) AS nativeWriteTables`);
  const row = result.recordset[0];
  if (row?.databaseName !== SANDBOX_DATABASE || row.marker !== SANDBOX_MARKER || row.activeTriggers !== 0 || row.nativeWriteTables !== 2) {
    throw settlementError('PRODUCTION_DISABLED', 'الحفظ متاح لقاعدة الاختبار المعتمدة فقط.', 503);
  }
}

export async function openSettlementSandbox() {
  if (process.env.SUPPLIER_SETTLEMENT_MODE !== 'sandbox') {
    throw settlementError('PRODUCTION_DISABLED', 'حفظ الإنتاج غير مفعّل.', 503);
  }
  const settings = await getConnectionSettings();
  const pool = await new sql.ConnectionPool(buildSqlConfig({ ...settings, database: SANDBOX_DATABASE })).connect();
  try { await assertSandbox(pool.request()); return pool; }
  catch (error) { await pool.close(); throw error; }
}

// The aggregate follows the existing supplier invoice formula. Convert only the final
// result to SQL money precision; allocations and persisted payments use exact 1/10000 units.
const invoiceQuery = lock => `SELECT mr.Movementrestrictions_No AS movementNo, mr.Purchase_invoice AS invoiceNo,
  mr.Movementrestrictions_Date AS [date], mr.Case_Invoice AS caseInvoice, mr.Close_Invoice AS closeInvoice,
  CONVERT(VARCHAR(40), CAST(t.total AS DECIMAL(19,4))) AS total,
  CONVERT(VARCHAR(40), CAST(ISNULL(p.paid,0) AS DECIMAL(19,4))) AS paid,
  CONVERT(VARCHAR(40), CAST(t.total AS DECIMAL(19,4)) - CAST(ISNULL(p.paid,0) AS DECIMAL(19,4))) AS remaining,
  t.invalidUnits, p.invalidLinks
  FROM dbo.The_Movementrestrictions mr ${lock ? 'WITH (UPDLOCK,HOLDLOCK)' : ''}
  OUTER APPLY (SELECT SUM(ISNULL(d.Charge_Value,0) / CASE WHEN ISNULL(u.factor,0)=0 THEN 1 ELSE u.factor END * ISNULL(d.Item_Quntity,0)) AS total,
    SUM(CASE WHEN ISNULL(u.factor,0)<=0 THEN 1 ELSE 0 END) AS invalidUnits
    FROM dbo.The_Details d ${lock ? 'WITH (HOLDLOCK)' : ''}
    LEFT JOIN (SELECT Item_No,MAX(Unit_OldQuantity) AS factor FROM dbo.The_Units ${lock ? 'WITH (HOLDLOCK)' : ''} GROUP BY Item_No) u ON u.Item_No=d.Item_No
    WHERE d.Movementrestrictions_No=mr.Movementrestrictions_No) t
  OUTER APPLY (SELECT SUM(ABS(ISNULL(ov.Value_paid,0))) AS paid,
    SUM(CASE WHEN ISNULL(ov.Account_No,0)<>7 OR ISNULL(ov.Person_No,0)<>@supplierId OR ov.Value_paid>0 THEN 1 ELSE 0 END) AS invalidLinks
    FROM dbo.The_Outstandingvalues ov ${lock ? 'WITH (UPDLOCK,HOLDLOCK)' : ''}
    WHERE ov.Movementrestrictions_No=mr.Movementrestrictions_No) p
  WHERE mr.Person_No=@supplierId AND mr.Account_No=7 ORDER BY mr.Movementrestrictions_No`;

const paymentColumns = 'Movementrestrictions_No,Value_paid,Date_paid,Type_Payment,User_No,Person_No,Account_No,Item_Add,Doc_No,Doc_Kind,Doc_Exp,Doc_Side,Computer_Name,Comment,CashBook_No';

export function createSettlementService(pool, actor, { onStage = async () => {}, production = false, integrationGuid } = {}) {
  if (!actor?.key || actor.key.length > 80 || !actor.computerName || actor.computerName.length > 255) throw new Error('A server-configured operator mapping is required.');
  positiveId(actor.userNo); positiveId(actor.cashBookNo);
  if (production && (actor.userNo !== PRODUCTION_SETTLEMENT.userNo || actor.cashBookNo !== PRODUCTION_SETTLEMENT.cashBookNo)) {
    throw settlementError('OPERATOR_MAPPING', 'قيم مستخدم وخزينة الإنتاج لا تطابق الربط المعتمد.', 503);
  }
  const mode = production ? 'production' : 'sandbox';
  const batches = production ? PRODUCTION_BATCHES : 'flow_settlements.Batches';
  const batchKey = production ? 'TargetDatabaseGuid=CONVERT(UNIQUEIDENTIFIER,@targetGuid) AND RequestId=@id' : 'RequestId=@id';
  const assertEnvironment = async request => {
    if (!production) return assertSandbox(request);
    await productionReadSettings();
    return assertProductionSettlement(request, integrationGuid);
  };
  const scoped = request => production ? request.input('targetGuid', sql.VarChar(36), PRODUCTION_SETTLEMENT.databaseGuid) : request;

  async function validateActor(request) {
    const r = await request.input('userNo', sql.Int, actor.userNo).input('cashBookNo', sql.Int, actor.cashBookNo).query(`SELECT
      (SELECT Person_Name FROM dbo.The_Persons WITH (HOLDLOCK) WHERE Person_No=@userNo AND Person_Kind IN (1,2) AND Person_Status=0) AS userName,
      (SELECT Person_Name FROM dbo.The_Persons WITH (HOLDLOCK) WHERE Person_No=@cashBookNo AND Person_Kind=10 AND Person_Status=0) AS cashBookName,
      (SELECT Account_kind FROM dbo.The_Account WITH (HOLDLOCK) WHERE Account_No=7) AS purchaseSign`);
    if (!r.recordset[0]?.userName || !r.recordset[0]?.cashBookName || r.recordset[0]?.purchaseSign !== -1) throw settlementError('OPERATOR_MAPPING', 'ربط المستخدم أو الخزينة أو حساب المشتريات غير صالح.', 403);
    return r.recordset[0];
  }

  async function requireSupportedLedger(request, supplierId, lock = false) {
    const hint = lock ? 'WITH (UPDLOCK,HOLDLOCK)' : '';
    const unsupported = (await request.input('supplierId', sql.Int, supplierId).query(`SELECT
      (SELECT COUNT(*) FROM dbo.The_Movementrestrictions ${hint} WHERE Person_No=@supplierId AND Account_No IN (8,11,12,24))
      + (SELECT COUNT(*) FROM dbo.The_Outstandingvalues ov ${hint} WHERE ov.Person_No=@supplierId AND
        (ov.Account_No IN (8,11,12,24) OR (ov.Account_No=7 AND (ov.Value_paid IS NULL OR ov.Value_paid>=0 OR NOT EXISTS
          (SELECT 1 FROM dbo.The_Movementrestrictions mr WHERE mr.Movementrestrictions_No=ov.Movementrestrictions_No AND mr.Person_No=@supplierId AND mr.Account_No=7))))) AS n`)).recordset[0].n;
    if (unsupported) throw settlementError('UNSUPPORTED_LEDGER', 'حساب المورد يحتوي حركات خارج نطاق المرحلة النقدية المعتمدة ويحتاج مراجعة محاسبية.');
  }

  async function getInvoices(supplierId) {
    positiveId(supplierId);
    await assertEnvironment(pool.request());
    const names = await validateActor(pool.request());
    await requireSupportedLedger(pool.request(), supplierId);
    const rows = (await pool.request().input('supplierId', sql.Int, supplierId).query(invoiceQuery(false))).recordset;
    return { mode, ...names, netRemaining: moneyText(invoiceNetRemaining(rows)), rows };
  }

  async function getReceipt(requestId) {
    if (!/^[0-9a-f-]{36}$/i.test(requestId || '')) throw settlementError('INVALID_REQUEST_ID', 'معرف الطلب غير صالح.', 400);
    await assertEnvironment(pool.request());
    await validateActor(pool.request());
    const row = (await scoped(pool.request()).input('id', sql.VarChar(36), requestId).input('actor', sql.NVarChar(80), actor.key)
      .query(`SELECT Receipt,State FROM ${batches} WHERE ${batchKey} AND ActorKey=@actor`)).recordset[0];
    if (!row) throw settlementError('RECEIPT_NOT_FOUND', 'لم تتأكد نتيجة الطلب السابق. راجع العملية قبل إنشاء سداد آخر.', 404);
    return receiptDocument({ ...JSON.parse(row.Receipt), state: row.State });
  }

  async function findReceiptByPayment(paymentId, supplierId) {
    positiveId(paymentId); positiveId(supplierId);
    await assertEnvironment(pool.request());
    await validateActor(pool.request());
    // SQL Server 2008 has no JSON functions; scan paged immutable receipts for this supplier only.
    for (let offset = 0; ; offset += 20) {
      const rows = (await scoped(pool.request()).input('person', sql.Int, supplierId).input('actor', sql.NVarChar(80), actor.key)
        .input('start', sql.Int, offset + 1).input('end', sql.Int, offset + 20).query(`
          SELECT Receipt,State FROM (SELECT Receipt,State,ROW_NUMBER() OVER(ORDER BY CreatedAt DESC,RequestId DESC) AS rn
          FROM ${batches} WHERE PersonNo=@person AND ActorKey=@actor${production ? ' AND TargetDatabaseGuid=CONVERT(UNIQUEIDENTIFIER,@targetGuid)' : ''}) r
          WHERE rn BETWEEN @start AND @end ORDER BY rn`)).recordset;
      for (const row of rows) {
        const receipt = receiptDocument({ ...JSON.parse(row.Receipt), state: row.State });
        if (receipt.state === 'posted' && receipt.allocations.some(allocation => allocation.paymentId === paymentId)) return receipt;
      }
      if (rows.length < 20) return null;
    }
  }

  async function listReceipts(supplierId, page = 1, pageSize = 10) {
    positiveId(supplierId);
    if (!Number.isInteger(page) || page < 1 || page > 100000 || !Number.isInteger(pageSize) || pageSize < 1 || pageSize > 20) {
      throw settlementError('INVALID_PAGINATION', 'خيارات صفحات الإيصالات غير صالحة.', 400);
    }
    await assertEnvironment(pool.request());
    await validateActor(pool.request());
    const result = await scoped(pool.request()).input('person', sql.Int, supplierId).input('actor', sql.NVarChar(80), actor.key)
      .input('start', sql.Int, (page - 1) * pageSize + 1).input('end', sql.Int, page * pageSize).query(`
      SELECT COUNT(*) AS total FROM ${batches} WHERE PersonNo=@person AND ActorKey=@actor${production ? ' AND TargetDatabaseGuid=CONVERT(UNIQUEIDENTIFIER,@targetGuid)' : ''};
      SELECT Receipt,State FROM (SELECT Receipt,State,ROW_NUMBER() OVER(ORDER BY CreatedAt DESC,RequestId DESC) AS rn
        FROM ${batches} WHERE PersonNo=@person AND ActorKey=@actor${production ? ' AND TargetDatabaseGuid=CONVERT(UNIQUEIDENTIFIER,@targetGuid)' : ''}) r
      WHERE rn BETWEEN @start AND @end ORDER BY rn`);
    return { page, pageSize, total: result.recordsets[0][0].total, rows: result.recordsets[1].map(row => {
      const receipt = receiptDocument({ ...JSON.parse(row.Receipt), state: row.State });
      return { requestId: receipt.requestId, receiptNumber: receipt.receiptNumber, amount: receipt.amount, date: receipt.date, state: receipt.state, paymentMethod: receipt.paymentMethod };
    }) };
  }

  async function transact(work) {
    if (pool.config.database !== (production ? PRODUCTION_SETTLEMENT.database : SANDBOX_DATABASE)) {
      throw settlementError('PRODUCTION_DISABLED', 'قاعدة الحفظ لا تطابق البيئة المعتمدة.', 503);
    }
    const tx = new sql.Transaction(pool);
    let committed = false;
    try {
      await tx.begin(sql.ISOLATION_LEVEL.SERIALIZABLE);
      await new sql.Request(tx).batch('SET XACT_ABORT ON; SET LOCK_TIMEOUT 15000;');
      await assertEnvironment(new sql.Request(tx));
      const value = await work(() => scoped(new sql.Request(tx)));
      await tx.commit(); committed = true;
      await onStage('afterCommit', value);
      return value;
    } catch (error) {
      if (!committed) { try { await tx.rollback(); } catch { /* SQL may already have rolled back a deadlock. */ } }
      if ([1205, 1222].includes(error.number) || error.code === 'ETIMEOUT') throw settlementError('RETRY_SAME_KEY', 'تعذر تأكيد النتيجة. أعد المحاولة بنفس معرف الطلب.', 409);
      throw error;
    }
  }

  async function post(input) {
    const body = normalizeSettlement(input);
    const hash = createHash('sha256').update(JSON.stringify(body)).digest('hex');
    return transact(async request => {
      const existing = (await request().input('id', sql.VarChar(36), body.requestId).query(`SELECT * FROM ${batches} WITH (UPDLOCK,HOLDLOCK) WHERE ${batchKey}`)).recordset[0];
      if (existing) {
        // Preserve retries for blank-note payments committed before the default changed.
        if (!matchesSettlementRetry(existing, actor.key, body, input.note)) throw settlementError('IDEMPOTENCY_CONFLICT', 'معرف الطلب مستخدم لعملية مختلفة.');
        return { ...JSON.parse(existing.Receipt), state: existing.State, replayed: true };
      }
      const names = await validateActor(request());
      const supplier = (await request().input('supplierId', sql.Int, body.supplierId).query('SELECT Person_Name FROM dbo.The_Persons WITH (UPDLOCK,HOLDLOCK) WHERE Person_No=@supplierId')).recordset[0];
      if (!supplier) throw settlementError('SUPPLIER_NOT_FOUND', 'المورد غير موجود.', 404);
      await requireSupportedLedger(request(), body.supplierId, true);
      const rows = (await request().input('supplierId', sql.Int, body.supplierId).query(invoiceQuery(true))).recordset;
      const netRemaining = invoiceNetRemaining(rows);
      if (moneyUnits(body.amount) > netRemaining) throw settlementError('DEBT_CHANGED', 'مبلغ السداد يتجاوز صافي المديونية بعد احتساب جميع سدادات المشتريات.');
      const clock = (await request().query('SELECT GETDATE() AS recordedAt')).recordset[0].recordedAt;
      const receipt = { requestId: body.requestId, mode, state: 'posted', supplierId: body.supplierId, supplierName: supplier.Person_Name, amount: body.amount, date: body.date, note: body.note,
        paymentMethod: APPROVED_SETTLEMENT_METHODS[0].typePayment, supplierRemainingAfter: moneyText(netRemaining - moneyUnits(body.amount)),
        userNo: actor.userNo, cashBookNo: actor.cashBookNo, actorKey: actor.key, ...names, recordedAt: clock.toISOString(), allocations: [] };
      let rootId = null;
      for (const allocation of body.allocations) {
        const row = rows.find(r => r.movementNo === allocation.movementNo);
        if (!row || row.closeInvoice || row.caseInvoice || row.invalidUnits || row.invalidLinks || !row.remaining || row.remaining.startsWith('-') || moneyUnits(row.remaining) < moneyUnits(allocation.amount)) {
          throw settlementError('INVOICE_CHANGED', 'الفاتورة غير مؤهلة أو تغير المتبقي. حدّث المعاينة.');
        }
        const paid = await request().input('movement', sql.Int, row.movementNo).input('amount', sql.VarChar(40), allocation.amount)
          .input('date', sql.VarChar(8), body.date.replaceAll('-', '')).input('user', sql.Int, actor.userNo)
          .input('person', sql.Int, body.supplierId).input('clock', sql.VarChar(23), clock.toISOString().slice(0, 23))
          .input('root', sql.NVarChar(30), rootId === null ? '0' : String(rootId))
          .input('computer', sql.NVarChar(255), actor.computerName).input('comment', sql.NVarChar(200), body.note)
          .input('cash', sql.Int, actor.cashBookNo).query(`INSERT dbo.The_Outstandingvalues (${paymentColumns})
            OUTPUT INSERTED.Outstandingvalues_No
            VALUES (@movement,-CAST(@amount AS MONEY),CONVERT(DATETIME,@date,112),N'نقداً',@user,@person,7,CONVERT(DATETIME,@clock,126),N'0',@root,N'0',N'0',@computer,@comment,@cash)`);
        const id = paid.recordset[0].Outstandingvalues_No;
        if (rootId === null) rootId = id;
        const remainingAfter = moneyText(moneyUnits(row.remaining) - moneyUnits(allocation.amount));
        await request().input('movement', sql.Int, row.movementNo).input('complete', sql.Bit, moneyUnits(remainingAfter) === 0n).query('UPDATE dbo.The_Movementrestrictions SET Case_Invoice=@complete WHERE Movementrestrictions_No=@movement');
        const stored = (await request().input('id', sql.Int, id).query('SELECT * FROM dbo.The_Outstandingvalues WHERE Outstandingvalues_No=@id')).recordset[0];
        receipt.allocations.push({ ...allocation, paymentId: id, docKind: id === rootId ? '0' : String(rootId), invoiceNo: row.invoiceNo, invoiceTotal: row.total, paidBefore: row.paid, remainingBefore: row.remaining, remainingAfter, originalCaseInvoice: row.caseInvoice, stored });
        await onStage('afterInsert', receipt);
      }
      await request().input('id', sql.VarChar(36), body.requestId).input('hash', sql.Char(64), hash).input('actor', sql.NVarChar(80), actor.key)
        .input('person', sql.Int, body.supplierId).input('user', sql.Int, actor.userNo).input('cash', sql.Int, actor.cashBookNo)
        .input('receipt', sql.NVarChar(sql.MAX), JSON.stringify(receipt)).query(`INSERT ${batches}
          (${production ? 'TargetDatabaseGuid,' : ''}RequestId,BodyHash,ActorKey,PersonNo,UserNo,CashBookNo,State,Receipt,CreatedAt)
          VALUES (${production ? 'CONVERT(UNIQUEIDENTIFIER,@targetGuid),' : ''}@id,@hash,@actor,@person,@user,@cash,'posted',@receipt,GETDATE())`);
      await onStage('beforeCommit', receipt, request);
      return receipt;
    });
  }

  // Sandbox restoration only, NOT a proposed Almohaseb accounting cancellation.
  // Keep the original receipt permanently; refuse restoration after intervening edits.
  async function restoreSandbox(requestId, reason) {
    if (production) throw settlementError('CANCELLATION_DISABLED', 'الإلغاء المحاسبي غير مفعّل.', 405);
    if (typeof reason !== 'string' || !reason.trim() || reason.length > 200) throw settlementError('REASON_REQUIRED', 'سبب التراجع مطلوب.', 400);
    return transact(async request => {
      await validateActor(request());
      const batch = (await request().input('id', sql.VarChar(36), requestId).query('SELECT * FROM flow_settlements.Batches WITH (UPDLOCK,HOLDLOCK) WHERE RequestId=@id')).recordset[0];
      if (!batch || batch.ActorKey !== actor.key) throw settlementError('NOT_FOUND', 'العملية غير موجودة.', 404);
      if (batch.State === 'restored') return { requestId, state: 'restored', replayed: true };
      const receipt = JSON.parse(batch.Receipt);
      await request().input('id', sql.Int, receipt.supplierId).query('SELECT Person_No FROM dbo.The_Persons WITH (UPDLOCK,HOLDLOCK) WHERE Person_No=@id');
      const rows = (await request().input('supplierId', sql.Int, receipt.supplierId).query(invoiceQuery(true))).recordset;
      for (const allocation of receipt.allocations) {
        const row = rows.find(r => r.movementNo === allocation.movementNo);
        const stored = (await request().input('id', sql.Int, allocation.paymentId).query('SELECT * FROM dbo.The_Outstandingvalues WITH (UPDLOCK,HOLDLOCK) WHERE Outstandingvalues_No=@id')).recordset[0];
        const later = (await request().input('movement', sql.Int, allocation.movementNo).input('id', sql.Int, allocation.paymentId).query('SELECT COUNT(*) AS n FROM dbo.The_Outstandingvalues WITH (UPDLOCK,HOLDLOCK) WHERE Movementrestrictions_No=@movement AND Outstandingvalues_No>@id')).recordset[0].n;
        if (!row || row.closeInvoice || row.invalidLinks || row.total !== allocation.invoiceTotal || row.remaining !== allocation.remainingAfter || row.caseInvoice !== (moneyUnits(allocation.remainingAfter) === 0n) || later || JSON.stringify(stored) !== JSON.stringify(allocation.stored)) {
          throw settlementError('RESTORE_CONFLICT', 'توجد تغييرات لاحقة؛ التراجع التلقائي ممنوع.');
        }
        await request().input('id', sql.Int, allocation.paymentId).query('DELETE dbo.The_Outstandingvalues WHERE Outstandingvalues_No=@id');
        await request().input('id', sql.Int, allocation.movementNo).input('original', sql.Bit, allocation.originalCaseInvoice).query('UPDATE dbo.The_Movementrestrictions SET Case_Invoice=@original WHERE Movementrestrictions_No=@id');
      }
      await request().input('id', sql.VarChar(36), requestId).input('reason', sql.NVarChar(200), reason.trim()).input('actor', sql.NVarChar(80), actor.key)
        .query("UPDATE flow_settlements.Batches SET State='restored',RestoredAt=GETDATE(),RestoreReason=@reason,RestoredBy=@actor WHERE RequestId=@id");
      return { requestId, state: 'restored' };
    });
  }
  return { getInvoices, getReceipt, findReceiptByPayment, listReceipts, post, restoreSandbox };
}

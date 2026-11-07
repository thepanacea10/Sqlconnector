import { sql, buildSqlConfig } from './db.js';
import { getConnectionSettings } from './configStore.js';

// Verified against the live accounting database by SELECT on 2026-11-04.
// A restored copy, renamed database or different cashbook must never pass this gate.
export const PRODUCTION_SETTLEMENT = Object.freeze({
  server: 'DESKTOP-7GFVGFG\\SQLEXPRESS', database: 'AlmohasebSQL',
  databaseGuid: '5F3D2840-5C21-4D7D-B0ED-8A2BE4B0AE69',
  integrationDatabase: 'TeryaqFlowIntegration', marker: 'supplier-cash-settlement-production-v1',
  userNo: 2, cashBookNo: 3, accountNo: 7,
});
export const PRODUCTION_BATCHES = '[TeryaqFlowIntegration].[flow_settlements].[Batches]';
const guidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const equal = (a, b) => typeof a === 'string' && a.toUpperCase() === b.toUpperCase();
const refuse = code => Object.assign(new Error('الحفظ المالي غير جاهز؛ يلزم استكمال إعداد التفويض وحارس الإنتاج المعتمد.'), { code, statusCode: 503 });

export async function productionReadSettings() {
  const settings = await getConnectionSettings();
  if (!settings || !equal(settings.server, PRODUCTION_SETTLEMENT.server) || !equal(settings.database, PRODUCTION_SETTLEMENT.database)) {
    throw refuse('READ_WRITE_SOURCE_MISMATCH');
  }
  return settings;
}

export async function assertProductionSettlement(request, integrationGuid) {
  if (!guidPattern.test(integrationGuid || '')) throw refuse('INTEGRATION_IDENTITY_REQUIRED');
  const identity = (await request.query(`SELECT DB_NAME() AS databaseName,
    CONVERT(NVARCHAR(128),SERVERPROPERTY('ServerName')) AS serverName,
    (SELECT CONVERT(VARCHAR(36),database_guid) FROM sys.database_recovery_status WHERE database_id=DB_ID()) AS databaseGuid,
    (SELECT COUNT(*) FROM sys.triggers WHERE is_disabled=0 AND parent_id IN
      (OBJECT_ID('dbo.The_Outstandingvalues'),OBJECT_ID('dbo.The_Movementrestrictions'))) AS activeTriggers,
    (SELECT COUNT(*) FROM sys.tables WHERE schema_id=SCHEMA_ID('dbo') AND name IN
      ('The_Outstandingvalues','The_Movementrestrictions')) AS nativeWriteTables,
    IS_SRVROLEMEMBER('sysadmin') AS isSysadmin,IS_MEMBER('db_owner') AS isDbOwner,
    HAS_PERMS_BY_NAME(DB_NAME(),'DATABASE','VIEW DEFINITION') AS canViewDefinition,
    COLUMNPROPERTY(OBJECT_ID('dbo.The_Outstandingvalues'),'Outstandingvalues_No','IsIdentity') AS paymentIdentity,
    (SELECT COUNT(*) FROM sys.columns WHERE object_id=OBJECT_ID('dbo.The_Outstandingvalues')
      AND name='Value_paid' AND system_type_id=60) AS paymentMoneyColumns,
    HAS_PERMS_BY_NAME('dbo.The_Outstandingvalues','OBJECT','INSERT') AS canInsertPayments,
    HAS_PERMS_BY_NAME('dbo.The_Movementrestrictions','OBJECT','UPDATE','Case_Invoice','COLUMN') AS canUpdateCase,
    HAS_PERMS_BY_NAME('dbo.The_Outstandingvalues','OBJECT','DELETE') AS canDeletePayments,
    HAS_PERMS_BY_NAME('dbo.The_Outstandingvalues','OBJECT','UPDATE') AS canEditPayments,
    HAS_PERMS_BY_NAME('dbo.The_Movementrestrictions','OBJECT','DELETE') AS canDeleteInvoices,
    DB_ID('TeryaqFlowIntegration') AS integrationId`)).recordset[0];
  if (!identity || !equal(identity.databaseName, PRODUCTION_SETTLEMENT.database) ||
      !equal(identity.serverName, PRODUCTION_SETTLEMENT.server) ||
      !equal(identity.databaseGuid, PRODUCTION_SETTLEMENT.databaseGuid) ||
      identity.activeTriggers !== 0 || identity.nativeWriteTables !== 2 || identity.paymentIdentity !== 1 || identity.paymentMoneyColumns !== 1) throw refuse('PRODUCTION_IDENTITY_MISMATCH');
  if (identity.canViewDefinition !== 1) throw refuse('METADATA_VISIBILITY_REQUIRED');
  if (identity.canInsertPayments !== 1 || identity.canUpdateCase !== 1) throw refuse('FINANCIAL_PERMISSIONS_REQUIRED');
  if (identity.isSysadmin !== 0 || identity.isDbOwner !== 0 || identity.canDeletePayments !== 0 ||
      identity.canEditPayments !== 0 || identity.canDeleteInvoices !== 0) throw refuse('FINANCIAL_LOGIN_TOO_PRIVILEGED');
  if (!identity.integrationId) throw refuse('INTEGRATION_NOT_APPROVED');
  const guard = (await request.query(`SELECT g.Marker,g.Enabled,g.TargetServer,g.TargetDatabase,
    CONVERT(VARCHAR(36),g.TargetDatabaseGuid) AS targetGuid,
    CONVERT(VARCHAR(36),g.IntegrationDatabaseGuid) AS registeredIntegrationGuid,
    g.AccountNo,g.UserNo,g.CashBookNo,g.SchemaVersion,
    (SELECT CONVERT(VARCHAR(36),database_guid) FROM sys.database_recovery_status
      WHERE database_id=DB_ID('TeryaqFlowIntegration')) AS actualIntegrationGuid,
    (SELECT COUNT(*) FROM [TeryaqFlowIntegration].sys.tables t
      JOIN [TeryaqFlowIntegration].sys.schemas s ON s.schema_id=t.schema_id
      WHERE s.name='flow_settlements' AND t.name IN('EnvironmentGuard','Batches')) AS nativeLedgerTables,
    (SELECT COUNT(*) FROM [TeryaqFlowIntegration].sys.triggers tr
      JOIN [TeryaqFlowIntegration].sys.tables t ON t.object_id=tr.parent_id
      JOIN [TeryaqFlowIntegration].sys.schemas s ON s.schema_id=t.schema_id
      WHERE s.name='flow_settlements' AND t.name IN('EnvironmentGuard','Batches') AND tr.is_disabled=0) AS ledgerTriggers
    FROM [TeryaqFlowIntegration].[flow_settlements].[EnvironmentGuard] g WITH(HOLDLOCK) WHERE g.Id=1`)).recordset[0];
  if (!guard || guard.Marker !== PRODUCTION_SETTLEMENT.marker || guard.Enabled !== true ||
      !equal(guard.TargetServer, PRODUCTION_SETTLEMENT.server) || !equal(guard.TargetDatabase, PRODUCTION_SETTLEMENT.database) ||
      !equal(guard.targetGuid, PRODUCTION_SETTLEMENT.databaseGuid) || !equal(guard.registeredIntegrationGuid, integrationGuid) ||
      !equal(guard.actualIntegrationGuid, integrationGuid) || guard.nativeLedgerTables !== 2 || guard.ledgerTriggers !== 0 || guard.SchemaVersion !== 1 ||
      guard.AccountNo !== 7 || guard.UserNo !== 2 || guard.CashBookNo !== 3) throw refuse('PRODUCTION_GUARD_NOT_APPROVED');
  const permissions = (await request.query(`EXEC [TeryaqFlowIntegration].sys.sp_executesql N'SELECT
    IS_MEMBER(''db_owner'') AS isDbOwner,
    HAS_PERMS_BY_NAME(DB_NAME(),''DATABASE'',''VIEW DEFINITION'') AS canViewDefinition,
    HAS_PERMS_BY_NAME(''flow_settlements.Batches'',''OBJECT'',''INSERT'') AS canInsertBatches,
    HAS_PERMS_BY_NAME(''flow_settlements.Batches'',''OBJECT'',''UPDATE'') AS canEditBatches,
    HAS_PERMS_BY_NAME(''flow_settlements.Batches'',''OBJECT'',''DELETE'') AS canDeleteBatches,
    HAS_PERMS_BY_NAME(''flow_settlements.EnvironmentGuard'',''OBJECT'',''UPDATE'') AS canChangeGuard'`)).recordset[0];
  if (!permissions || permissions.isDbOwner !== 0 || permissions.canEditBatches !== 0 ||
      permissions.canDeleteBatches !== 0 || permissions.canChangeGuard !== 0) throw refuse('FINANCIAL_LOGIN_TOO_PRIVILEGED');
  if (permissions.canViewDefinition !== 1 || permissions.canInsertBatches !== 1) throw refuse('FINANCIAL_PERMISSIONS_REQUIRED');
}

export async function openProductionSettlement(env = process.env) {
  if (env.SUPPLIER_SETTLEMENT_MODE !== 'production' || env.SUPPLIER_SETTLEMENT_ENABLE_PRODUCTION !== '1') throw refuse('PRODUCTION_DISABLED');
  if (!env.SUPPLIER_SETTLEMENT_SQL_USER || !env.SUPPLIER_SETTLEMENT_SQL_PASSWORD ||
      !guidPattern.test(env.SUPPLIER_SETTLEMENT_INTEGRATION_GUID || '')) throw refuse('FINANCIAL_CONFIGURATION_REQUIRED');
  const settings = await productionReadSettings();
  if (equal(env.SUPPLIER_SETTLEMENT_SQL_USER, settings.user)) throw refuse('SEPARATE_FINANCIAL_LOGIN_REQUIRED');
  // Dedicated pool and credential: never reuse or expand the public SELECT pool.
  const config = buildSqlConfig({ ...settings, user: env.SUPPLIER_SETTLEMENT_SQL_USER, password: env.SUPPLIER_SETTLEMENT_SQL_PASSWORD });
  config.requestTimeout = 20000;
  const pool = await new sql.ConnectionPool(config).connect();
  try { await assertProductionSettlement(pool.request(), env.SUPPLIER_SETTLEMENT_INTEGRATION_GUID); return pool; }
  catch (error) { await pool.close(); throw error; }
}

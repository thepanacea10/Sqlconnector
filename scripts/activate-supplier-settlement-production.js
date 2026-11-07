import 'dotenv/config';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { sql, buildSqlConfig } from '../backend/db.js';
import { productionReadSettings, openProductionSettlement, PRODUCTION_SETTLEMENT as target } from '../backend/supplierSettlementProduction.js';
import { createSettlementService } from '../backend/supplierSettlements.js';

if (!process.argv.includes('--activate-approved')) throw Error('Explicit approved activation is required. No financial payment is executed by this script.');
const names = ['SUPPLIER_SETTLEMENT_MODE','SUPPLIER_SETTLEMENT_ENABLE_PRODUCTION','SUPPLIER_SETTLEMENT_ORIGIN','SUPPLIER_SETTLEMENT_ADMIN_HASH',
  'SUPPLIER_SETTLEMENT_OPERATOR','SUPPLIER_SETTLEMENT_SQL_USER','SUPPLIER_SETTLEMENT_SQL_PASSWORD','SUPPLIER_SETTLEMENT_INTEGRATION_GUID'];
const login = 'teryaq_supplier_cash_writer';
const report = { productionPaymentsExecuted:0, nativeAccountingRowsChanged:0, stage:'authorization' };
const fail = code => Object.assign(new Error(code), { code });
function readUser() {
  const script = `$o=@{};foreach($n in @(${names.map(n=>`'${n}'`).join(',')})){$v=[Environment]::GetEnvironmentVariable($n,'User');if(-not [string]::IsNullOrWhiteSpace($v)){$o[$n]=$v}};$o|ConvertTo-Json -Compress`;
  const child=spawnSync('powershell.exe',['-NoProfile','-Command',script],{windowsHide:true,encoding:'utf8',stdio:['ignore','pipe','pipe']});
  if(child.status!==0)throw fail('USER_CONFIGURATION_READ_FAILED');
  return JSON.parse(child.stdout.trim());
}
function writeUser(values) {
  if(Object.keys(values).some(n=>!names.includes(n)||n==='SUPPLIER_SETTLEMENT_ADMIN_HASH'))throw fail('CONFIGURATION_KEY_NOT_ALLOWED');
  const script=`$ErrorActionPreference='Stop';$o=[Console]::In.ReadToEnd()|ConvertFrom-Json;foreach($p in $o.PSObject.Properties){[Environment]::SetEnvironmentVariable($p.Name,[string]$p.Value,'User')};Write-Output 'SAVED'`;
  const child=spawnSync('powershell.exe',['-NoProfile','-Command',script],{input:JSON.stringify(values),windowsHide:true,encoding:'utf8',stdio:['pipe','pipe','pipe']});
  if(child.status!==0||child.stdout.trim()!=='SAVED')throw fail('USER_CONFIGURATION_WRITE_FAILED');
}
let admin,ledger,writer;
let guardEnabled=false,finished=false;
let configuration;
try {
  configuration=readUser();
  if(!/^scrypt:[a-f0-9]{32}:[a-f0-9]{64}$/.test(configuration.SUPPLIER_SETTLEMENT_ADMIN_HASH||''))throw fail('LOCAL_AUTHORIZATION_INPUT_REQUIRED');
  const localTest=JSON.parse(fs.readFileSync(new URL('../../audit-snapshots/financial-cross-database-test.json',import.meta.url),'utf8'));
  if(localTest.passed!==true||localTest.temporaryLoginRemoved!==true||localTest.productionTouched!==false)throw fail('CROSS_DATABASE_TEST_REQUIRED');
  const dotenvPath=new URL('../.env',import.meta.url);
  if(fs.readFileSync(dotenvPath,'utf8').split(/\r?\n/).some(line=>/^\s*(?:export\s+)?SUPPLIER_SETTLEMENT_\w+\s*=/.test(line)))throw fail('CONFLICTING_DOTENV_FINANCIAL_CONFIGURATION');
  report.stage='verified-production-identity';
  const settings=await productionReadSettings();
  admin=await new sql.ConnectionPool({...buildSqlConfig(settings),requestTimeout:120000}).connect();
  const actual=(await admin.request().query(`SELECT CONVERT(NVARCHAR(128),SERVERPROPERTY('ServerName')) serverName,DB_NAME() db,
    (SELECT CONVERT(VARCHAR(36),database_guid) FROM sys.database_recovery_status WHERE database_id=DB_ID()) guid,IS_SRVROLEMEMBER('sysadmin') admin`)).recordset[0];
  if(actual.serverName!==target.server||actual.db!==target.database||actual.guid!==target.databaseGuid||actual.admin!==1)throw fail('ADMIN_TARGET_MISMATCH');
  const actors=(await admin.request().query('SELECT Person_No,Person_Kind,Person_Status FROM dbo.The_Persons WHERE Person_No IN(2,3)')).recordset;
  if(!actors.some(r=>r.Person_No===2&&r.Person_Kind===1&&r.Person_Status===false)||!actors.some(r=>r.Person_No===3&&r.Person_Kind===10&&r.Person_Status===false))throw fail('PRODUCTION_OPERATOR_MAPPING_CHANGED');
  const backup=(await admin.request().query(`SELECT TOP(1) b.backup_finish_date,b.position,f.physical_device_name
    FROM msdb.dbo.backupset b JOIN msdb.dbo.backupmediafamily f ON f.media_set_id=b.media_set_id
    WHERE b.database_name='AlmohasebSQL' AND b.type='D' ORDER BY b.backup_finish_date DESC`)).recordset[0];
  if(!backup||!Number.isInteger(backup.position)||backup.position<1)throw fail('EXISTING_FULL_BACKUP_REQUIRED');
  report.stage='verify-existing-backup';
  await admin.request().input('file',sql.NVarChar(260),backup.physical_device_name).query(`RESTORE VERIFYONLY FROM DISK=@file WITH FILE=${backup.position}`);
  report.existingBackupVerified=true;report.existingBackupFinished=backup.backup_finish_date;
  const existingId=(await admin.request().query("SELECT DB_ID('TeryaqFlowIntegration') id")).recordset[0].id;
  report.stage='integration-schema';
  if(!existingId)await admin.request().batch('CREATE DATABASE [TeryaqFlowIntegration]');
  ledger=await new sql.ConnectionPool({...buildSqlConfig({...settings,database:target.integrationDatabase}),requestTimeout:30000}).connect();
  const integrationGuid=(await ledger.request().query("SELECT CONVERT(VARCHAR(36),database_guid) guid FROM sys.database_recovery_status WHERE database_id=DB_ID()")).recordset[0].guid;
  if(existingId){
    const known=(await ledger.request().query('SELECT Marker,TargetDatabaseGuid,IntegrationDatabaseGuid FROM flow_settlements.EnvironmentGuard WHERE Id=1')).recordset[0];
    if(known?.Marker!==target.marker||known.TargetDatabaseGuid.toUpperCase()!==target.databaseGuid||known.IntegrationDatabaseGuid.toUpperCase()!==integrationGuid.toUpperCase())throw fail('EXISTING_INTEGRATION_NOT_OWNED');
  }else{
    await ledger.request().batch('CREATE SCHEMA flow_settlements');
    await ledger.request().batch(`CREATE TABLE flow_settlements.EnvironmentGuard(Id INT NOT NULL PRIMARY KEY CHECK(Id=1),Marker VARCHAR(80) NOT NULL,
      Enabled BIT NOT NULL DEFAULT(0),TargetServer NVARCHAR(128) NOT NULL,TargetDatabase NVARCHAR(128) NOT NULL,
      TargetDatabaseGuid UNIQUEIDENTIFIER NOT NULL,IntegrationDatabaseGuid UNIQUEIDENTIFIER NOT NULL,
      AccountNo INT NOT NULL CHECK(AccountNo=7),UserNo INT NOT NULL CHECK(UserNo=2),CashBookNo INT NOT NULL CHECK(CashBookNo=3),SchemaVersion INT NOT NULL CHECK(SchemaVersion=1));
      CREATE TABLE flow_settlements.Batches(TargetDatabaseGuid UNIQUEIDENTIFIER NOT NULL,RequestId VARCHAR(36) NOT NULL,BodyHash CHAR(64) NOT NULL,
      ActorKey NVARCHAR(80) NOT NULL,PersonNo INT NOT NULL,UserNo INT NOT NULL CHECK(UserNo=2),CashBookNo INT NOT NULL CHECK(CashBookNo=3),
      State VARCHAR(20) NOT NULL CHECK(State='posted'),Receipt NVARCHAR(MAX) NOT NULL,CreatedAt DATETIME NOT NULL,PRIMARY KEY(TargetDatabaseGuid,RequestId));`);
    await ledger.request().input('marker',sql.VarChar(80),target.marker).input('server',sql.NVarChar(128),target.server)
      .input('database',sql.NVarChar(128),target.database).input('targetGuid',sql.VarChar(36),target.databaseGuid).input('integrationGuid',sql.VarChar(36),integrationGuid)
      .query(`INSERT flow_settlements.EnvironmentGuard VALUES(1,@marker,0,@server,@database,CONVERT(UNIQUEIDENTIFIER,@targetGuid),CONVERT(UNIQUEIDENTIFIER,@integrationGuid),7,2,3,1)`);
  }
  report.integrationCreated=!existingId;
  const knownLogin=(await admin.request().query(`SELECT SUSER_ID('${login}') id`)).recordset[0].id;
  if(knownLogin&&(configuration.SUPPLIER_SETTLEMENT_SQL_USER!==login||!configuration.SUPPLIER_SETTLEMENT_SQL_PASSWORD))throw fail('EXISTING_FINANCIAL_LOGIN_NOT_OWNED');
  if(!knownLogin){
    const password=randomBytes(32).toString('base64url')+'aA1!';
    // Stage secrets in HKCU first, with the financial namespace disabled. No secret is printed or passed as an argument.
    writeUser({SUPPLIER_SETTLEMENT_MODE:'disabled',SUPPLIER_SETTLEMENT_ENABLE_PRODUCTION:'0',SUPPLIER_SETTLEMENT_SQL_USER:login,
      SUPPLIER_SETTLEMENT_SQL_PASSWORD:password,SUPPLIER_SETTLEMENT_INTEGRATION_GUID:integrationGuid,
      SUPPLIER_SETTLEMENT_OPERATOR:'flow-authorized-accountant-user-2',SUPPLIER_SETTLEMENT_ORIGIN:'https://flow.altiryaq-pharma.com'});
    configuration=readUser();
    await admin.request().batch(`CREATE LOGIN [${login}] WITH PASSWORD=N'${password}',DEFAULT_DATABASE=[AlmohasebSQL],CHECK_POLICY=ON,CHECK_EXPIRATION=OFF`);
  }
  report.stage='restricted-permissions';
  await admin.request().batch(`IF USER_ID('${login}') IS NULL CREATE USER [${login}] FOR LOGIN [${login}];
    GRANT SELECT ON OBJECT::dbo.The_Persons TO [${login}];GRANT SELECT ON OBJECT::dbo.The_Account TO [${login}];
    GRANT SELECT ON OBJECT::dbo.The_Movementrestrictions TO [${login}];GRANT SELECT ON OBJECT::dbo.The_Details TO [${login}];
    GRANT SELECT ON OBJECT::dbo.The_Units TO [${login}];GRANT SELECT ON OBJECT::dbo.The_Outstandingvalues TO [${login}];
    GRANT INSERT ON OBJECT::dbo.The_Outstandingvalues TO [${login}];GRANT UPDATE ON OBJECT::dbo.The_Movementrestrictions (Case_Invoice) TO [${login}];
    GRANT VIEW DEFINITION TO [${login}];`);
  await ledger.request().batch(`IF USER_ID('${login}') IS NULL CREATE USER [${login}] FOR LOGIN [${login}];
    GRANT SELECT ON OBJECT::flow_settlements.EnvironmentGuard TO [${login}];GRANT SELECT,INSERT ON OBJECT::flow_settlements.Batches TO [${login}];
    GRANT VIEW DEFINITION TO [${login}];`);
  report.stage='production-read-only-readiness';
  await ledger.request().query('UPDATE flow_settlements.EnvironmentGuard SET Enabled=1 WHERE Id=1');guardEnabled=true;
  const effective={...process.env,...configuration,SUPPLIER_SETTLEMENT_MODE:'production',SUPPLIER_SETTLEMENT_ENABLE_PRODUCTION:'1',SUPPLIER_SETTLEMENT_INTEGRATION_GUID:integrationGuid};
  writer=await openProductionSettlement(effective);
  const service=createSettlementService(writer,{key:configuration.SUPPLIER_SETTLEMENT_OPERATOR,userNo:2,cashBookNo:3,computerName:'ACTIVATION-READ-ONLY'},{production:true,integrationGuid});
  const supplier=await service.getInvoices(634);
  report.supplier634Readiness={invoiceCount:supplier.rows.length,netRemaining:supplier.netRemaining,userName:supplier.userName,cashBookName:supplier.cashBookName};
  await writer.close();writer=null;
  // Existing native backup remains untouched; this new backup contains the integration schema/guard only.
  const directory=backup.physical_device_name.slice(0,Math.max(backup.physical_device_name.lastIndexOf('\\'),backup.physical_device_name.lastIndexOf('/'))+1);
  const integrationBackup=directory+'TeryaqFlowIntegration_'+Date.now()+'.bak';
  report.stage='initial-integration-backup';
  await ledger.request().input('file',sql.NVarChar(260),integrationBackup).query('BACKUP DATABASE [TeryaqFlowIntegration] TO DISK=@file WITH COPY_ONLY,CHECKSUM');
  report.initialIntegrationBackup=integrationBackup;
  writeUser({SUPPLIER_SETTLEMENT_INTEGRATION_GUID:integrationGuid,SUPPLIER_SETTLEMENT_ORIGIN:'https://flow.altiryaq-pharma.com',
    SUPPLIER_SETTLEMENT_OPERATOR:configuration.SUPPLIER_SETTLEMENT_OPERATOR,SUPPLIER_SETTLEMENT_SQL_USER:login,
    SUPPLIER_SETTLEMENT_MODE:'production',SUPPLIER_SETTLEMENT_ENABLE_PRODUCTION:'1'});
  report.stage='configured-awaiting-approved-restart';report.ready=true;finished=true;
}catch(error){
  report.ready=false;report.code=error.code||error.number||'ACTIVATION_NOT_READY';process.exitCode=1;
  if(guardEnabled&&!finished&&ledger){try{await ledger.request().query('UPDATE flow_settlements.EnvironmentGuard SET Enabled=0 WHERE Id=1')}catch{report.guardDisableNeedsReview=true}}
}finally{
  await writer?.close();await ledger?.close();await admin?.close();configuration=null;
  fs.writeFileSync(new URL('../../audit-snapshots/supplier-production-activation.json',import.meta.url),JSON.stringify(report,null,2));
  console.log(JSON.stringify(report));
}

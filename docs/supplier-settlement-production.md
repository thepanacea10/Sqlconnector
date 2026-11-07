# Supplier cash settlement: production proposal and activation gates

Status: implementation prepared, NOT deployed or enabled. No database, login,
permission, environment variable or integration row has been created/changed.
The full-clone desktop and native-program concurrency checks remain incomplete.

## Verified accounting target (SELECT, 2026-11-04)

- Server: `DESKTOP-7GFVGFG\SQLEXPRESS`.
- Database: `AlmohasebSQL`, database GUID
  `5F3D2840-5C21-4D7D-B0ED-8A2BE4B0AE69`.
- `User_No=2`: active manager, `Person_Kind=1`.
- `CashBook_No=3`: active main cashbook, `Person_Kind=10`.
- Account 7: purchases, `Account_kind=-1`.
- Native payments 155891/155892 for supplier 634 confirm negative amounts,
  invoice movement links, user 2, cashbook 3 and second Doc_Kind=155891.
- No enabled triggers on the two writable accounting tables were found.

The production path checks the actual server/database/GUID, native tables and
trigger state again, including inside every SERIALIZABLE transaction. It rejects
any other database, a restored copy, sandbox cashbook 675, customer invoice, or
changed operator mapping. No existing general-purpose SELECT guard is expanded.
Each protected production operation also rechecks the configured read source;
switching Flow's source cannot leave an old financial pool silently writable.

## Proposed integration database: approval required BEFORE creation

Name: **TeryaqFlowIntegration**, on the SAME SQL Server instance as AlmohasebSQL.
Schema: **flow_settlements**. The following is a reviewed-shape proposal only,
NOT an executed migration or permission grant. SQL Server 2008/R2 types are used.

```sql
CREATE TABLE flow_settlements.EnvironmentGuard (
  Id INT NOT NULL PRIMARY KEY CHECK (Id=1),
  Marker VARCHAR(80) NOT NULL,
  Enabled BIT NOT NULL DEFAULT (0),
  TargetServer NVARCHAR(128) NOT NULL,
  TargetDatabase NVARCHAR(128) NOT NULL,
  TargetDatabaseGuid UNIQUEIDENTIFIER NOT NULL,
  IntegrationDatabaseGuid UNIQUEIDENTIFIER NOT NULL,
  AccountNo INT NOT NULL CHECK (AccountNo=7),
  UserNo INT NOT NULL CHECK (UserNo=2),
  CashBookNo INT NOT NULL CHECK (CashBookNo=3),
  SchemaVersion INT NOT NULL CHECK (SchemaVersion=1)
);
CREATE TABLE flow_settlements.Batches (
  TargetDatabaseGuid UNIQUEIDENTIFIER NOT NULL,
  RequestId VARCHAR(36) NOT NULL,
  BodyHash CHAR(64) NOT NULL,
  ActorKey NVARCHAR(80) NOT NULL,
  PersonNo INT NOT NULL,
  UserNo INT NOT NULL CHECK (UserNo=2),
  CashBookNo INT NOT NULL CHECK (CashBookNo=3),
  State VARCHAR(20) NOT NULL CHECK (State='posted'),
  Receipt NVARCHAR(MAX) NOT NULL,
  CreatedAt DATETIME NOT NULL,
  PRIMARY KEY (TargetDatabaseGuid,RequestId)
);
```

Only a DBA provisions the guard, using the verified production identity,
marker `supplier-cash-settlement-production-v1`, and the actual newly created
integration database GUID. Enabled starts at 0. No API can change it. Approval
of this proposal does not itself create these objects or authorize a payment.

Durable idempotency lives in Batches, NOT browser storage or process memory.
The transaction on AlmohasebSQL inserts the payments, updates Case_Invoice and
inserts the fully qualified integration Batches row before one commit on the
same physical SQL connection/instance. Never use a separate audit connection
or an after-commit write. A duplicate request recovers the immutable receipt;
changed payload/operator is rejected. No production ledger delete/edit exists.

DBA must approve coordinated backup/recovery of BOTH databases. Independent
point-in-time restoration can separate payments and receipts; do not enable
after any restore until the identity gates and ledger reconcile. The integration
GUID must also be pinned in the server-side configuration, never auto-adopted.

## Proposed least-privilege financial login (approval required)

Create a dedicated login such as `teryaq_supplier_cash_writer` and mapped users
in both databases, separate from the existing public read login. Do NOT grant
sysadmin, db_owner, db_datawriter, CONTROL, ALTER, CREATE, or account-management
permissions. The implementation rejects broad edit/delete permissions.

AlmohasebSQL:
- SELECT: The_Persons, The_Account, The_Movementrestrictions, The_Details,
  The_Units, The_Outstandingvalues.
- INSERT: The_Outstandingvalues ONLY.
- UPDATE: Case_Invoice column of The_Movementrestrictions ONLY.
- No UPDATE/DELETE on payments, no INSERT/DELETE on invoices, no other DML.
- VIEW DEFINITION in this database for the native-table/trigger/identity checks;
  the DBA must verify GUID visibility under this exact login without granting
  unrestricted server-state or administrative access.

TeryaqFlowIntegration:
- SELECT: EnvironmentGuard and Batches.
- INSERT: Batches ONLY.
- No UPDATE/DELETE on either table and no guard modification permission.
- VIEW DEFINITION in this database for its GUID/native-table checks.

No grants have been applied. The exact login's permissions and atomic
cross-database commit/rollback must be tested before enabling the guard.

## Operational authorization (no general Flow login required)

Use a separate high-entropy accountant authorization secret, NOT Stock Check's
PIN. Provision its scrypt hash locally on the server; never put the secret/hash
in Git, chat, frontend JavaScript, browser storage, logs or URLs. Recommended
secret: password-manager-generated, at least 20 random characters. No real
credential has been selected/configured in this task.

The existing financial login form exchanges that secret for a server-side,
30-day device session. Cookie: host-only, HttpOnly, Secure (always in production),
SameSite=Strict, Path=/api/supplier-settlements. Every protected request checks
the session; POST additionally requires the exact configured Flow Origin and
a per-session CSRF token. Restart preserves sessions; logout revokes the device.
Only token digests, CSRF values and expiration dates are stored outside Git in
`%LOCALAPPDATA%\Teryaq\SupplierSettlementSessions\sessions.json`. This store
is authenticated with a key derived from the configured authorization hash and
origin; neither the hash nor raw cookie token is saved in it. Missing/unwritable
storage fails closed for new logins. Expired or tampered device sessions are not
accepted. Do not publish, copy into the repository or expose this private folder.
Rotate the
separate secret and restart via the approved safe backend launcher to revoke
all sessions; never change STOCK_CHECK_PIN_HASH for this purpose.

Receipt PDF download also supports a protected POST to the existing receipt.pdf
path. The only browser presentation input is a validated PNG/JPEG/WebP data URL
from local Flow print settings; never accept financial overrides or remote image
URLs. All amounts and the historical supplier-account remainder come from the
immutable committed receipt. The PDF embeds the locally bundled Cairo font.

Limits: 5 failed logins/15 minutes per socket peer, 60 authenticated requests
per minute/session. Forwarded IP headers are not trusted: behind a local
tunnel the login bucket is conservatively shared, potentially affecting all
operators. No Cloudflare or proxy configuration has been changed. ActorKey
records the server-configured authorized operator; this is one accountant
credential, NOT individual attribution for several people sharing a secret.

## Future server-only configuration (not set by this task)

- SUPPLIER_SETTLEMENT_MODE=production
- SUPPLIER_SETTLEMENT_ENABLE_PRODUCTION=1
- SUPPLIER_SETTLEMENT_ORIGIN=https://flow.altiryaq-pharma.com
- SUPPLIER_SETTLEMENT_ADMIN_HASH: locally generated scrypt hash
- SUPPLIER_SETTLEMENT_OPERATOR: stable authorized-accountant audit identifier
- SUPPLIER_SETTLEMENT_SQL_USER / SUPPLIER_SETTLEMENT_SQL_PASSWORD: dedicated login
- SUPPLIER_SETTLEMENT_INTEGRATION_GUID: approved integration database GUID

No configurable production cashbook fallback: 2/3 are fixed and checked against
the actual tables. No change is needed to the read connector credentials.
Missing/wrong configuration or guard disables only this namespace, not the
existing APIs. Never enable by merely changing the UI or supplying an Origin.

Approved activation persistence: the eight financial settings above are read
from Windows User Environment (HKCU) by `start-backend-production.ps1`, explicitly
injected into the child Node process, then removed/restored in the parent process.
The launcher rejects an incomplete production configuration BEFORE stopping the
old backend. It does not rely on a stale terminal inheriting newly set User values.
Do not duplicate financial settings in `.env`; activation refuses that conflict.
Stock Check's existing PIN-hash setting and its persistence are never changed.

`setup-supplier-settlement-authorization.ps1` asks twice using
Read-Host -AsSecureString and sends the temporary secret only through a hidden
child's stdin to the existing scrypt helper. It persists only the financial hash,
never the plaintext secret. No hash is printed or passed as an argument.
`scripts/activate-supplier-settlement-production.js --activate-approved` requires
that local setup, verified non-production cross-database tests, and a verified
existing full backup before provisioning the approved integration schema and
least-privilege login. It generates the SQL login password locally and stores it
in HKCU through private stdin, not source/arguments/logs. The script performs
SELECT-only production readiness checks; it never creates a financial payment.
Neither setup script restarts services. A service restart is a separate step.

## Scope and limitations

Only explicit positive allocations to that person's Account_No=7 invoices,
cash only, exact SQL money precision (four decimals). No inferred distribution.
The complete purchase net remaining is also checked so older invoice overpayments
cannot be ignored when imposing the maximum new payment. Closed/settled invoices,
invalid unit factors/links, and over-allocation are rejected. Suppliers with
returns, opening-credit or expense movements (8/11/12/24), or ambiguous/positive
purchase payment links are blocked for accounting review in this first phase.
Mixed persons' sales/customer collections never become purchase allocations.

OUTPUT INSERTED obtains identities. The first payment has Doc_Kind=0 and later
allocations reference that identity. Case_Invoice is updated only from an exact
zero remaining. XACT_ABORT, SERIALIZABLE, locks and remaining recheck are used.
Native desktop writers can still behave differently on stale UI data: full
desktop/concurrent-native compatibility has NOT yet been proved.

PUT/PATCH/DELETE are unavailable; cancellation/restoration endpoints return 405.
Technical transaction rollback is not accounting cancellation. Test fixture
cleanup is sandbox-only and never available on the production service.

Browser retains only a pending request UUID (scoped by API, mode and supplier)
in sessionStorage to recover after reload; no secret, token, financial payload
or receipt is saved manually. On an uncertain reply reuse that UUID. Closing
the tab can lose this client reference: check the server ledger before issuing
a new payment. The operation cannot identify two separately authorized new UUIDs
as the same business intention; employee procedures remain necessary.

Before activation: approve/create integration objects and exact restricted login;
provision the accountant secret locally; test cross-database permissions and
atomicity on non-production data; complete native desktop/concurrency checks;
approve backup/recovery and deliberate production deployment. No test payment
on production is permitted by this task.

# Supplier cash settlement sandbox

The separately guarded production implementation is described in
`supplier-settlement-production.md`; it remains unconfigured and undeployed.
Nothing in this fixture procedure authorizes production schema creation.

Production saving is disabled. The only writable database is
`TeryaqSupplierPaymentSandbox`, with a required sandbox marker and no active
triggers on the two written Almohaseb tables. The general SELECT guard and
production read pool are unchanged. No production migration is supplied.

Run `node scripts/test-supplier-settlements.js --sandbox-only` locally. This
creates a separate, reduced-schema database using the captured supplier 634
baseline, native column types/identities and foreign keys between the copied
tables. It is not a full restored database or proof that Almohaseb's desktop
application can open this reduced fixture. Existing unmarked databases are
never overwritten. Only the named, marked sandbox is reset by this test.
Financial fixture rows are restored after successful tests; audit comparisons
are written outside Git under `E:/Test_Almohaseb_Old/audit-snapshots`.

## Restricted API (disabled by default)

Namespace: `/api/supplier-settlements`.
- GET `/capabilities`: explicitly reports `productionSaving:false`.
- POST `/login`, GET `/session`, POST `/logout`.
- GET `/suppliers/:id/invoices`: authenticated, complete Account_No=7 list.
- POST `/payments`: authenticated + exact Origin + per-session CSRF.
- GET `/payments/:requestId`: authenticated receipt recovery for the mapped operator.
- POST `/payments/:requestId/restore-sandbox`: returns 405 `CANCELLATION_DISABLED`.
  Physical fixture cleanup is not an accounting reversal and is not exposed.

Enabling a separate sandbox runtime requires process-local configuration:
`SUPPLIER_SETTLEMENT_MODE=sandbox`, `SUPPLIER_SETTLEMENT_ADMIN_HASH`,
`SUPPLIER_SETTLEMENT_ORIGIN`, `SUPPLIER_SETTLEMENT_OPERATOR`,
`SUPPLIER_SETTLEMENT_USER_NO`, `SUPPLIER_SETTLEMENT_CASHBOOK_NO`.
Hash with `hashSettlementSecret` server-side; never commit credentials or put
them in frontend JavaScript. This is separate from the Stock Check PIN.
Use HTTPS/Secure cookies outside the local automated test. Login limits are
5 failures/15 minutes/socket peer, session expiry 30 minutes, and authenticated
requests limited to 60/minute/session. Proxy deployment needs a trusted proxy
IP policy before activation. Credentialed CORS is limited to the one configured
Flow origin in this namespace, before the existing public read-only CORS middleware.

The server mapping resolves an active Person_Kind 1/2 operator and an active
Person_Kind 10 cashbook on each financial transaction. The client cannot choose
User_No, CashBook_No or account type. Operators need individually provisioned
credentials before live use; a shared public Flow session is not authorization.

Money inputs are decimal strings, at most four fractional digits (SQL money).
Allocations must explicitly name distinct purchase movements, positive amounts
and an exact total. No inferred FIFO/LIFO. Zero balances, closed invoices,
ambiguous links and invalid unit conversion are rejected. Existing invoice
valuation is normalized once to SQL money precision, not to the UI's 3 digits.
Suppliers with returns, opening/expense movements (8/11/12/24), or independent,
positive or ambiguous purchase payment links are rejected in this first phase;
their net liability is not guessed from purchase invoices alone.

Each payment uses one SERIALIZABLE transaction: lock idempotency key, supplier,
invoice/detail/unit data and payment ranges; recheck remaining; insert negative
payments with OUTPUT INSERTED identity; link additional allocations through
Doc_Kind=root identity; update Case_Invoice from completion; save the immutable
receipt/idempotency record in the same database transaction. Retry the SAME
request UUID after an uncertain network result. Never automatically use a new
UUID; changed payload/operator is rejected. Deadlocks return a retryable error.
Restarting the API loses login sessions but not payment idempotency.
The browser retains only the pending request UUID in sessionStorage, never the
credential, session token, financial payload or receipt. After navigation/reload
it recovers a committed receipt through the authenticated endpoint. If no
receipt can be established, it blocks a new payment pending manual review;
it does not guess that an interrupted operation failed.

## What restoration proves (and does not)

Technical failures before commit roll back all payment rows, invoice flags and
the idempotency record. Lost responses after commit replay the stored receipt.
The sandbox-only restoration removes only this batch's verified rows and
restores prior flags, preserving the original receipt, actor, reason and time
in the permanent audit ledger. It refuses later payments/edits on affected
invoices. Restored request UUIDs can never post again.

This is NOT an approved accounting reversal in Almohaseb. Native cancellation,
including its grouping, signs, cashbook and audit semantics, still needs a
desktop before/after capture. No invented compensating entry is supplied.

Before production: full isolated database restore and desktop comparison;
approved cancellation procedure; individually mapped accountant authorization;
least-privilege write credentials; backup/recovery and load/deadlock evaluation
with concurrent native Almohaseb writers; approved schema/idempotency deployment
plan; separate production enablement approval. Flow's financial save remains
disabled until these prerequisites are met.

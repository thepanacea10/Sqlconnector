# Supplier payment methods: SELECT evidence and release boundary

Captured from production on 2026-11-05. Full SELECT statements, native payment
rows, immutable receipts and exact native-field comparisons are in the local,
untracked audit artifacts `audit-snapshots/supplier-receipt-production-*.json`.
No accounting rows were written by this audit. The captured scope is supplier
payments with Account_No=7, not customer receipts or every menu option of the
desktop application.

| Type_Payment (exact stored text) | Account_No | CashBook_No | Observed rows | Release status |
| --- | ---: | ---: | ---: | --- |
| نقداً | 7 | 3 | 430 | Approved cash mapping; main cashbook |
| نقداً | 7 | NULL | 1734 | Historical only; do not substitute cashbook 3 |
| نقداً | 7 | 1 | 3 | Historical only; different cashbook |
| تحويل وحدة | 7 | 3 | 533 | Observed only; disabled |
| تحويل وحدة | 7 | 1 | 4 | Observed only; disabled |
| صك | 7 | 3 | 157 | Observed only; disabled |
| وان باي | 7 | 3 | 35 | Observed only; disabled |
| خصم مكتسب | 7 | NULL | 15 | Observed only; disabled |
| الجمهورية | 7 | 3 | 6 | Observed only; disabled |
| بطاقات | 7 | 3 | 1 | Observed only; disabled |

Counts are a snapshot, not application constants. Sharing CashBook_No=3 does
not prove cash equivalence or complete non-cash posting requirements. Only
`cash -> (Type_Payment=N'نقداً', Account_No=7, CashBook_No=3)` is published by
the protected methods endpoint in production. Other methods require a native
before/after accounting comparison, isolated clone tests and separate approval.
No existing payment label, cashbook or accounting definition is changed.

## Last confirmed Flow production payment

- Supplier Person_No=472; the exact source name is `+` (not renamed by Flow).
- Receipt/payment Outstandingvalues_No=156341, request
  `1510fd23-256f-4d5f-964a-3bc94e1ae008`.
- Date_paid=2026-11-05; invoice 19 / Movementrestrictions_No=141457.
- Original invoice=3957.1000; allocation=1000.0000; remaining=2957.1000.
- Value_paid=-1000.0000; Type_Payment=نقداً; Account_No=7; User_No=2;
  CashBook_No=3; Doc_Kind=0; Case_Invoice=false (partial payment).
- The historical receipt note is empty and its native Comment is `/`.
  Neither is rewritten. The new `سداد Flow` default applies to new payments only.
- The cashbook-linked disbursement is 1000.0000; no complete cashbox balance
  or separate cash-ledger write is inferred from this single row.

## Receipt retrieval and PDF

Protected receipt history uses ROW_NUMBER pagination compatible with SQL Server
2008/R2 and is scoped to supplier, actor and production database GUID. It lists
only Flow's committed integration records, not fabricated receipts for native
payments. The PDF endpoint reads the existing immutable receipt and never calls
the payment writer. The POST response also re-reads the record after commit.
Legacy receipts retain their notes and allocation snapshots. Their full supplier
balance at posting is not invented when it was not originally saved.

PDF rendering reuses installed Google Chrome, with a hidden isolated temporary
profile, no scripts or remote resources, the existing Flow icon, an A4 RTL
template, a 20-second render deadline and at most two concurrent renders. No new
package or persistent service is added. Temporary files live under the Windows
user's LocalAppData/Teryaq/SupplierReceipts and are removed after rendering.
If Chrome/the trusted logo is unavailable, the export fails honestly with 503;
the confirmed payment remains intact and can be downloaded again later.

Production SQL and payment permissions remain unchanged for this enhancement.
Tests that insert rows run exclusively on the guarded sandbox and roll back.

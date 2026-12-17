# @nde/gst-core

Node.js + MongoDB port of [resilient-tech/india-compliance](https://github.com/resilient-tech/india-compliance)
(ported from upstream v16.11.1, `version-16` branch, 18 Nov 2026).

Upstream is a Frappe/ERPNext app: ~57k lines of Python (excluding tests) and ~19k lines of JS,
hooked into ERPNext doctypes (Sales Invoice, Purchase Invoice, GL Entry, Address…). It cannot be
"converted" mechanically, because most of its code is overrides of ERPNext's own documents.
This package therefore ports it in layers: pure GST logic first (verified against upstream),
then the MongoDB data model, then features that plug into NDE Books' own invoice and ledger models.

## What is in this release (0.9.0)

Scope is **GST core only**: no Frappe runtime, no ERPNext. NDE Books (or any NDE product) sends
plain GST documents to this service; accounting stays in NDE Books.

| Module | Upstream source | Verified how |
|---|---|---|
| `src/constants` | `gst_india/constants/__init__.py` | generated from the Python module itself |
| `src/gstin.js`, `address.js`, `placeOfSupply.js`, `transaction.js` | `gst_india/utils/__init__.py` | 12,838 differential vectors |
| `src/util/rounding.js` | `frappe.utils.rounded` (legacy) as used by GST JSON | 10,040 vectors from Frappe's real function |
| `src/schema` | — (replaces ERPNext doctypes) | Ajv JSON Schema for the canonical GST document |
| `src/tax/engine.js` | new code (ERPNext's `taxes_and_totals` is not ported) | through the e-Invoice/e-Waybill golden payloads below |
| `src/einvoice/payload.js` | `utils/e_invoice.py` `EInvoiceData`, `utils/transaction_data.py` | 6 of 6 upstream golden payloads match exactly |
| `src/ewaybill/payload.js` | `utils/e_waybill.py` `EWaybillData` | 13 of 13 upstream golden payloads match exactly (generate, vehicle, transporter, extend, cancel) |
| `src/portal/crypto.js` | `utils/cryptography.py` | 200 vectors from upstream's own functions |
| `src/portal/client.js` | `api_classes/base.py`, `nic/auth.py`, `nic/e_invoice.py`, `nic/e_waybill.py` | against a local fake NIC server (not the real sandbox) |
| `src/portal/sessionStore.js` | `GST Credential` session fields | Valkey store tested with a fake client; encrypted at rest |
| `src/gstr1/sections/*` | `utils/gstr_1/sections/*.py` (12 sections) | 481 vectors + 500 `split()` vectors, key order included |
| `src/gstr1/books.js` | `gstr_1_data.py` categorisation + `gstr_1_books_map.py` | 150 vectors from the real Python classes |
| `src/gstr1/json.js` | `gstr_1_json_map.py`, `AggregateInvoices`, `normalize_data`, upload path of `gstr_1_export.py` | 150 upload-JSON vectors |
| `src/gstr1/docIssued.js` | `GSTR1DocumentIssuedSummary`, advances mapping (tables 13, 11A/11B) | 400 vectors from the real Python classes |
| `src/gstr2/*` | `utils/gstr_2/{gstr,gstr_2a,gstr_2b}.py`, `sections/*.py`, `get_inward_supply_filters` | upstream 2A/2B fixtures + 80 randomised returns, 2,405 transactions incl. identity filters |
| `src/gstr2/importer.js` | `save_gstr`, `create_inward_supply`, missing/rejected handling, IMS declaration preservation | tests on upstream fixtures (idempotent re-import, 2B drop-outs, rejected deletion, 2A deletions) |
| `src/gstr2/importer.js` amendment linking | `update_docs_for_amendment`, `ensure_valid_match`, `get_other_classification` | tests on upstream's 2B fixture (original <-> B2BA, match carried over) |
| `src/reconcile/fuzz.js` | RapidFuzz `ratio`, `partial_ratio`, `token_*`, `WRatio`, `extractOne` (MIT, ported from its pure-Python version) | 6,007 string pairs vs the C++ RapidFuzz upstream runs on |
| `src/reconcile/engine.js` | `purchase_reconciliation_tool/__init__.py` rules + `Reconciler` | 600 randomised cases, 1,748 matches vs upstream `Reconciler`; mutation-checked (fuzzy threshold, rounding tolerance, date window) |
| `src/reconcile/service.js` | purchase / inward-supply loading, match persistence, link / unlink / accept / ignore | end-to-end API test |
| `src/ims/ims.js` | `utils/gstr_2/ims.py` (6 categories), `update_action`, `get_data_for_upload`, `update_previous_ims_action` | 360 invoices vs upstream (download + upload mapping) + flow tests |
| `src/gstr3b/gstr3b.js` | `utils/gstr3b/*` (Purchase Invoice part), `GSTR3BReport.update_*_json`, `format_values` | 200 randomised months vs upstream, JSON incl. key order; mutation-checked |
| `src/tax/engine.js` (purchases) | `set_itc_classification`, `get_ineligibility_reason` | via GSTR-3B API test |
| `src/reports/reports.js` | `gst_tax_rate_wise_summary`, `hsn_wise_summary_of_outward/inward_supplies` (process_hsn_data); registers and e-Invoice summary are simpler listings | API tests; HSN report totals = GSTR-1 table 12 |
| `src/reports/booksCheck.js` | — (new: risk R9) | API test: mismatch blocks `strict` filing |
| `src/util/rounding.js` `pyRound` | Python `round()` | 4,006 vectors |
| `src/util/rounding.js` `pySum` | Python 3.12+ `sum()` (compensated) | 3,000 vectors — needed for bit-exact totals |
| `src/service/*` | — (replaces Frappe whitelisted methods) | HTTP tests on in-memory and Mongo repositories + fake NIC, incl. every e-Waybill action, GSTIN lookup (found / inactive / not registered), 502/503 mapping |
| `src/portal/returnsClient.js` | `api_classes/taxpayer_base.py`, `taxpayer_returns.py`: OTP session, GSTN encryption (app key, SEK, REK, HMAC, EVC sign), GSTR-1/2A/2B/3B/IMS endpoints, encrypted `.tar.gz` file downloads | against `test/helpers/mockGstn.js` (fake GSTN); tar parser also checked on archives made by Python's `tarfile` |
| `src/returns/portalFlows.js` | `download_gstr_2a/2b`, `download_ims_invoices`, IMS upload, GSTR-1 upload / status / proceed / file, `download_gstr1_json_data` | end-to-end API test on the fake GSTN |
| `src/gstr1/books.js` `processForQuarterly` | `GSTR1BooksData.process_for_quarterly` (QRMP) | 120 vectors from upstream |
| `src/gstr1/reconcile.js` | `ReconcileGSTR1` (books vs portal) | 300 vectors from upstream (1,142 mismatches, 504 missing in books, 740 missing on portal) |
| `src/itc/claimPeriod.js` | `utils/itc_claim.py` | 3,000 vectors from upstream + API test |
| `src/exports/*` | `gst_return_export/template_exporter.py`, `gstr_2_export.py` | cell-for-cell equal to upstream's golden GSTR-2B (7,076 cells) and GSTR-2A (2,765 cells) workbooks |
| `src/gstr1/summary.js` | `SummarizeGSTR1` | 60 vectors (books and reconcile data) |
| `src/exports/gstr1Excel.js` | `GovExcel` (Returns Offline Tool format, templates v2.0 / v2.1) | 60 workbooks produced by upstream's own code, cell for cell |
| `src/exports/gstr1BooksReconcileExcel.js` | `BooksExcel`, `ReconcileExcel`, `Worksheet.create` | 60 workbooks from upstream, cells + merged ranges (13,049 cells) |
| `src/exports/reconciliationExcel.js` | — (purchase reconciliation listing; not a port) | API test |
| GSTR-3B on the portal | upstream has the API calls only; flow here: save → view (incl. AUTOLIAB) → submit → offset → file (EVC) | fake-GSTN API test |
| ISD recipient invoices, ITC journals | `POST /adjustments`; GSTR-3B `get_base_isd_query` / `get_base_je_query` + conditions; ISD in reconciliation | 200 GSTR-3B vectors now include 456 ISD and 292 journal rows; API tests |
| Bill of Entry | `doc_type: 'bill_of_entry'` in GSTR-3B (import ITC) and reconciliation (IMPG/IMPGSEZ) | API test |
| `src/jobs/nightly.js` | — (nightly books check runner; Temporal wiring in `temporal/README.md`, not executed) | unit test |
| edge cases | upstream unit-test expectations from `test_e_invoice.py` (cess progressive rounding, all three nil/exempt treatments, dispatch + ship-to) and `test_e_waybill.py` (>250-line HSN grouping, validations) | `test/edge-cases.test.js`, `test/einvoice-golden.test.js` |
| `src/service/collections.js` | — | validators for what the code actually stores; the API suite re-runs on MongoRepository with them enforced. (The Phase-1 doctype-derived schemas are retired to `tools/frappe-doctype-schemas/`: they required fields the code never writes and would have rejected the first 2B import.) |
| `src/service/generation.js` | `handle_server_errors`, `retry_e_invoice_e_waybill_generation` | portal-down test: Auto-Retry, re-armed while still down, generated once back |
| `src/gstr1/filedSummary.js` | `sections/summary.py` (`to_canonical`, `to_overview`) | 300 vectors |
| `src/service/hsn.js` | HSN master seed + lookup (`get_hsn_code_list` behaviour) | contract test |

`npm test`: 157 tests (plus 42 API tests re-run on MongoRepository with its validators), about 50,000 upstream-derived vectors, 22 golden payloads, 2 golden workbooks and 180 workbooks generated by upstream's code, all passing (about 30 s).

What the tests do **not** prove yet: MongoRepository has only run on `test/helpers/fakeMongo.js` (a minimal stand-in for the driver), never on a real MongoDB/Percona server; the portal clients have only talked to `test/helpers/mockNic.js` and `test/helpers/mockGstn.js`, never to NIC, GSTN or a GSP sandbox; the Valkey session store has only run on a fake client; the tax engine has not yet been compared with real NDE Books invoices.

### HTTP API (mount behind NDE auth, which must set `req.orgId`)

| Method | Path | What it does |
|---|---|---|
| GET/PUT | `/settings` | org GST settings (secrets are rejected — keep them in the vault) |
| POST | `/calculate` | validate + compute GST, no storage |
| POST | `/documents` | validate + compute + store in `gst_transactions` (idempotent per org/type/number/FY) |
| GET | `/documents/:docType/:name` | stored computed document |
| POST | `/documents/:docType/:name/cancel` | mark cancelled (e-Invoice must be cancelled first) |
| GET | `/documents/:docType/:name/e-invoice/payload` | preview IRP JSON |
| POST | `/documents/:docType/:name/e-invoice` | generate IRN (duplicate IRN recovered) |
| POST | `/documents/:docType/:name/e-invoice/cancel` | cancel IRN |
| POST | `/documents/:docType/:name/e-waybill` | generate (by IRN when the invoice has one) |
| POST | `/documents/:docType/:name/e-waybill/{cancel,vehicle,transporter,extend}` | e-Waybill actions |
| GET | `/gstin/:gstin` | validate + portal lookup, cached in `gst_gstin` |
| GET/POST | `/returns/gstr1?gstin=&period=MMYYYY[&format=json][&filing_preference=Quarterly]` | GSTR-1 books data + upload JSON (incl. table 13); POST body may carry `advances_received` / `advances_adjusted` |
| POST | `/returns/gstr2a/import`, `/returns/gstr2b/import` | save a downloaded 2A/2B JSON into `gst_inward_supply` |
| GET | `/inward-supplies?gstin=&return_period_2b=&classification=` | list imported inward supplies |
| POST | `/reconciliation/run` `{company_gstin, from_date, to_date, gst_return}` | match purchases vs 2B/2A, return the reconciliation view |
| GET | `/reconciliation?company_gstin=&from_date=&to_date=` | matched pairs with differences, Only in Books, Only in 2A/2B |
| POST | `/reconciliation/link`, `/unlink`, `/action` | manual match, unmatch, Accept / Ignore / Pending |
| GET/POST | `/returns/gstr3b?gstin=&period=MMYYYY[&strict=1][&filter_by=ITC Claim Period]` | GSTR-3B JSON (POST to include advances) |
| POST | `/returns/gstr3b/filing-status` `{gstin, period, status}` | mark 3B filed (freezes ITC claim periods) |
| POST | `/portal/otp/request`, `/portal/otp/verify` `{gstin, otp}` | GST portal session (OTP to the registered mobile); any portal call without one answers 428 `OTP_REQUIRED` |
| GET | `/portal/filing-preference?gstin=&fy=` | monthly / quarterly (QRMP) |
| POST | `/portal/gstr2b/download`, `/portal/gstr2a/download` `{gstin, period}` | download into inward supplies |
| POST | `/portal/ims/download`, `/portal/ims/download/complete`, `/portal/ims/upload`; GET `/portal/ims/upload/status` | IMS round trip |
| POST | `/portal/gstr1/upload`, `/portal/gstr1/compare`, `/portal/gstr1/proceed`, `/portal/gstr1/file`; GET `/portal/gstr1/status` | GSTR-1 filing; upload and file need a passing books check |
| GET | `/exports/gstr2b?gstin=&periods=`, `/exports/gstr2a?...` | the portal's Excel formats |
| GET | `/exports/gstr1?gstin=&period=&type=gov\|books\|reconcile` | GSTR-1 workbooks |
| GET | `/exports/purchase-reconciliation?company_gstin=&from_date=&to_date=` | reconciliation workbook |
| POST | `/adjustments` | ISD recipient invoices and ITC reversal / reclaim journals |
| GET | `/hsn?q=` | HSN / SAC lookup (MongoRepository) |
| POST | `/portal/gstr3b/save`, `/submit`, `/offset`, `/file`; GET `/portal/gstr3b/view` | GSTR-3B filing |
| POST | `/portal/returns/complete` `{gstin, type, period, token}`, `/portal/gstr2b/regenerate`; GET `/portal/gstr2b/regenerate/status` | queued downloads, 2B regeneration |
| GET | `/reports/{tax-rate-summary,hsn-outward,hsn-inward,sales-register,purchase-register,e-invoice-summary}?gstin=&from_date=&to_date=` | GST reports |
| POST | `/books-check` `{gstin, period, ledger:[{doc_type,name,taxable_value,igst,cgst,sgst,cess}]}` | compare NDE Books ledger with GST core; `strict=1` on GSTR-1/3B refuses to build until it is OK |
| POST | `/ims/import` `{gstin, data}` | save an IMS download |
| POST | `/ims/action` `{inward_supplies, action}` | Accepted / Rejected / Pending / No Action |
| GET | `/ims/upload?gstin=&type=save\|reset` | upload JSON for the portal |
| POST | `/ims/uploaded` `{gstin, uploaded, error_report}` | record a successful upload |

Errors: 422 validation (stable `code` + `field`), 502 portal rejected (`portal_codes`), 503 portal
unavailable (`retryable: true`; for sales invoices `auto_retry: true` means it is queued and
`retryPendingGenerations` — scheduled every 5 minutes in `temporal/` — will generate it).

Setup on a database: `MONGODB_URI=... npm run ensure:collections` (validators + indexes), then
`npm run seed:hsn -- <path>/hsn_codes.json`.

```js
import express from 'express';
import { MongoClient } from 'mongodb';
import { createGstRouter, MongoRepository, EInvoiceApi, EWaybillApi, ValkeySessionStore } from '@nde/gst-core';

const repo = new MongoRepository((await MongoClient.connect(uri)).db('ndedb'));
await repo.ensureIndexes();
const sessions = new ValkeySessionStore(valkey, await vault.get('gst/session-key'));
const portalFor = async (orgId) => {
  const cfg = { provider: await vault.get(`gst/${orgId}/provider`), credentials: await vault.get(`gst/${orgId}/nic`),
    nicPublicKey: await vault.get('gst/nic-public-key'), sessionStore: sessions, onLog: (l) => repo.logApi({ orgId, ...l }) };
  return { einvoice: new EInvoiceApi(cfg), ewaybill: new EWaybillApi(cfg) };
};
app.use('/gst/v1', ndeAuth, createGstRouter({ repo, portalFor }));
```

## Verification approach

`tools/python-reference/` imports upstream Python with Frappe/ERPNext stubbed out, extracts the
real functions with `ast`, runs them over generated inputs, and writes `test/vectors.json`.
Node must match every result. To re-verify after an upstream update:

```bash
git -C ../india-compliance pull
python3 tools/python-reference/dump_constants.py          # -> src/constants/upstream.json
python3 tools/python-reference/make_vectors.py            # -> test/vectors.json
python3 tools/python-reference/make_rounding_vectors.py   # needs FRAPPE_REPO
python3 tools/python-reference/make_crypto_vectors.py     # needs pycryptodome
python3 tools/python-reference/dump_gstr1_fields.py
python3 tools/python-reference/make_gstr1_vectors.py      # needs FRAPPE_REPO
python3 tools/python-reference/make_gstr1_books_vectors.py
cp ../india-compliance/india_compliance/gst_india/data/test_e_*.json test/   # rename to upstream-test_e_*.json
npm test && npm run schemas && git diff schemas/
```
Set `IC_REPO=/path/to/india-compliance` if the upstream clone is not at `../india-compliance`. Run the Python scripts from the package root.

Every later phase should follow the same pattern: port function → generate vectors from upstream
→ match. Upstream's own `test_*.py` files and `data/test_e_invoice.json` / `test_e_waybill.json`
contain expected payloads that become golden tests for Phases 3–4.

## Python → Node differences handled (and why)

- **Regex**: Python `re.match` anchors at start only, `$` also matches before a trailing `\n`,
  and `\W` is Unicode-aware. `pyRegex()` in `src/constants/index.js` reproduces all three.
- **Floor division/modulo** in the check-digit algorithm: Python `//` and `%` floor toward −∞;
  JS truncates. Emulated explicitly (only matters for invalid characters, but kept identical).
- **String length**: Python counts code points; JS counts UTF-16 units. Ported code uses `[...str]`.
- **`frappe.throw`** → `GstValidationError` with a stable `code`, `title`, `field` for the UI.
  Map it to HTTP 422 in Express.
- **DB access inside logic** (e.g. place of supply reading Address) → injected async functions,
  so logic stays pure and Mongo queries live in your repository layer.

## MongoDB data model

`npm run schemas` regenerates `schemas/` from upstream DocType JSON. Decisions (see header of
`scripts/doctype-to-mongo.js`):

- Multi-tenant on `ndedb`: every collection has `org_id` and all indexes start with it, except
  `gst_gstin` (public GSTIN cache) and `gst_hsn_code`, which are shared.
- Child tables are embedded arrays (no `parent/parenttype` joins).
- Single doctypes (GST Settings, tools) = one document per org. Four of them
  (`uiToolOnly` in `_manifest.json`) are only UI screens upstream.
- `Password` fields are not stored; `<field>_vault_ref` points at your vault.
- Optional unique fields (IRN, e-Waybill no.) use partial unique indexes.
- Apply with `MONGODB_URI=... npm run ensure:collections` (idempotent, uses `collMod`).

Not yet verified against a live MongoDB server – run `ensure:collections` against a dev instance first.

## Still to do

| Area | Remaining |
|---|---|
| Real systems | run against a real Percona/MongoDB server, the GSP / NIC / GSTN sandboxes and Valkey; compare the tax engine with real NDE Books invoices |
| Temporal | `temporal/*.js` written but not run (no Temporal SDK / server here) |
| UI | NDE Books screens |
| Review | QRMP month-3 behaviour (as upstream has it) — with your auditor |

## Two things to settle before Phase 3

1. **API access.** Upstream sends every GST portal / NIC call through Resilient Tech's paid ASP
   (`https://asp.resilient.tech`). Porting the code does not give you access to the GST portal or
   the IRP. You need either your own GSP/ASP arrangement or direct NIC/IRP API access (which has
   eligibility conditions). The ported client should talk to whichever provider you pick.
2. **Licence.** Upstream is **GPL-3.0**, and this port is a derivative work, so it is licensed
   GPL-3.0 too (see `LICENSE`). Running it inside your hosted SaaS is generally not
   "distribution", but shipping it to customers (on-prem installs, bundled desktop builds)
   would require releasing the source of the combined work. Worth confirming with counsel
   before NDE Books depends on it.

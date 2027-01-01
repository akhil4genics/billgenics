# Document processing engine (Australian receipts, invoices and bills)

Asynchronous extraction, validation and analysis of Australian financial documents, using
**Amazon Nova Lite on AWS Bedrock**. The synchronous scan page
(`POST /api/bills/scan`) uses the same model through `lib/receipts/quickScan.ts`: one call, mapped
onto an editable form, with no document record, validation pass or usage tracking.

Status legend used in this document: **Implemented** means the code exists and is covered by the
automated tests. **Not implemented** means exactly that.

## 1. Architecture

```text
Browser (Next.js)                      /bills/receipts, /bills/receipts/[id], /bills/insights
   │  POST /api/receipts/upload-url    (auth, quota + size + type check, 5-minute presigned PUT)
   │  PUT  file ───────────────────►  S3 documents bucket (private, SSE, TLS-only)
   │  POST /api/receipts               (confirm; idempotent)          │ ObjectCreated: documents/*
   ▼                                                                  ▼
API Lambda (Express) ── SendMessage (reprocess) ──────────────►  SQS queue ──► DLQ (after 4 receives)
                                                                      │ batch 1, max concurrency 5
                                                                      ▼
                                                        Worker Lambda (src/worker.ts)
   claim (atomic lock) → PREPROCESSING → EXTRACTING → VALIDATING → COMPLETED | NEEDS_REVIEW | DUPLICATE | FAILED
        magic bytes         sharp / HEIC      Bedrock Converse        deterministic GST + totals,
        size, pages         PDF text layer    Nova Lite, forced       ABN checksum, merchant,
        hash + cache        or native PDF     tool call → JSON        category, duplicates
                                                                      ▼
                                                   MongoDB: ReceiptDocument, ReceiptUsage,
                                                   MerchantProfile, Bill (one per document)
```

Nothing is always-on: two Lambdas, one queue, one bucket. No VPC, NAT gateway or provisioned capacity.

Local development (`serverless offline`, `IS_OFFLINE=true`) has no queue: the confirm call processes
the document inline and files go to the existing `S3_BUCKET_NAME` under `documents/`.

### Code map (`backend/src`)

| Path | Role |
|---|---|
| `lib/receipts/config.ts` | Env parsing, data-residency guard, pricing registry, usage period |
| `lib/receipts/provider.ts` | `DocumentAIProvider` interface — the only thing the pipeline knows about AI |
| `lib/receipts/novaLiteProvider.ts` | Bedrock Converse implementation |
| `lib/receipts/prompt.ts` | Versioned system prompt (`PROMPT_VERSION`) |
| `lib/receipts/schema.ts` | Versioned Zod schema (`SCHEMA_VERSION`), model-facing JSON schema, normalisation |
| `lib/receipts/fileType.ts`, `preprocess.ts` | Magic-byte sniffing; image/PDF preparation |
| `lib/receipts/money.ts`, `abn.ts`, `validation.ts` | Cents arithmetic, AU dates, ABN/ACN checksums, GST and totals reconciliation |
| `lib/receipts/merchants.ts`, `categories.ts`, `duplicates.ts`, `utility.ts`, `products.ts` | Merchant recognition, categorisation, duplicate fingerprints, electricity metrics, pack-size parsing |
| `lib/receipts/pipeline.ts`, `billSync.ts`, `queue.ts`, `storage.ts`, `deps.ts` | State machine, Bill upsert, SQS, S3, dependency wiring |
| `worker.ts` | SQS handler |
| `controllers/receipts.controller.ts`, `controllers/expenses.controller.ts` | HTTP API |
| `models/ReceiptDocument.ts`, `ReceiptUsage.ts`, `MerchantProfile.ts` | Persistence |

## 2. Bedrock setup

| Setting | Default | Notes |
|---|---|---|
| `BEDROCK_REGION` | `ap-southeast-2` | |
| `BEDROCK_MODEL_ID` | `amazon.nova-lite-v1:0` | In-region, on-demand |
| `RECEIPT_DATA_RESIDENCY` | `au-only` | `au-only` or `apac` |
| `BEDROCK_OUTPUT_MODE` | `tool` | `tool` (forced tool call) or `json` |
| `BEDROCK_TEMPERATURE` | `0` | `topK: 1` is also set |
| `BEDROCK_MAX_OUTPUT_TOKENS` | `4096` | Hard-capped at the model's 10,000 |

### Data residency — read this before changing the model ID

The original brief specified `apac.amazon.nova-lite-v1:0`. That is a **cross-region inference
profile**: a request from Sydney may be processed in Tokyo, Seoul, Osaka, Mumbai, Singapore or
Sydney. Receipts contain names, addresses, account numbers and purchase history.

Checked on 2027-01-01 (AWS documentation, `bedrock get-foundation-model`, `bedrock list-inference-profiles`):
Nova Lite v1 is ACTIVE and supports on-demand invocation **inside ap-southeast-2** with the bare model
ID. So the default is the bare ID with `au-only`, which keeps inference in Australia at the same price.

- `au-only` refuses any model ID with a geographic prefix (`apac.`, `us.`, `eu.`, `global.`, …) before a
  request is sent. The document fails with `RESIDENCY_POLICY_VIOLATION`; nothing leaves the region.
- `apac` permits `apac.*` only. `us.` and `global.` profiles are never accepted; there is no silent fallback.
- To use the APAC profile (higher burst capacity): deploy with
  `--param bedrockModelId=apac.amazon.nova-lite-v1:0 --param receiptDataResidency=apac`. The IAM policy
  switches with it. Update the privacy policy first — that is an overseas disclosure under APP 8.
- There is no `au.` profile for Nova. Nova 2 Lite is reachable from Sydney only through `global.`, so it
  cannot be used under either setting.

Lifecycle: AWS lists Nova Lite v1 as Active. One third-party source claimed an end-of-life date in
September 2026; AWS's own API contradicted it on the date above. Re-check before relying on it long term.

### IAM

The Lambda role gets `bedrock:InvokeModel` on exactly one resource in `au-only` mode:
`arn:aws:bedrock:ap-southeast-2::foundation-model/amazon.nova-lite-v1:0`. In `apac` mode it gets the APAC
profile ARN plus the foundation-model ARNs in the profile's regions. No wildcard model access, no
streaming, no agents, no tools beyond the JSON sink described below.

Model access for Amazon Nova must be enabled in the Bedrock console for the account (it is enabled on
the account used during development — a live call succeeded).

### Structured output

Nova Lite has no native structured-output mode. The provider defines a single tool, `record_extraction`,
whose input schema is the extraction shape, and forces it with `toolChoice`. The tool is never executed:
it is only a JSON sink, so the model cannot call anything or act on anything. If the model returns a
malformed tool call (`ModelErrorException`, observed intermittently in live testing) the provider retries
once in plain-JSON mode. Whatever comes back is treated as untrusted and re-validated with Zod.

The model reports money **as printed, in dollars**; the application converts to integer cents. The model
is never asked to do arithmetic.

## 3. Supported documents

JPEG, PNG, WebP, HEIC/HEIF (converted to JPEG), digital PDFs, scanned PDFs, up to `RECEIPT_MAX_PAGES`
(10) pages and `RECEIPT_MAX_FILE_SIZE_MB` (10). The type is decided by magic bytes; the filename and the
browser's MIME type are ignored.

Document types: receipt, tax invoice, invoice, utility bill (electricity, gas, water, internet, mobile),
insurance, medical, pharmacy, council rates, vehicle, subscription, credit note, statement, other.

Preprocessing:

- **Images** — EXIF rotation applied, metadata stripped, re-encoded as JPEG (quality 88, long edge
  capped so small print survives). Images over 50 megapixels are rejected (decompression-bomb guard).
  Low-resolution images are flagged, not rejected. Receipts much taller than wide are split into
  overlapping tiles (max 5); the prompt tells the model the tiles overlap and each line item must be
  reported once, and duplicate-line detection runs afterwards.
- **Digital PDFs** — the text layer is extracted per page (`unpdf`) and sent as text, which is far cheaper
  than vision. If the text looks unreliable (too little text, mostly non-alphanumeric, no digits) the
  PDF is sent natively to Bedrock instead and a note is recorded.
- **Scanned PDFs** — sent as a native PDF document block.
- Encrypted PDFs, corrupt files and over-limit page counts are rejected with a permanent failure code.
  Documents are never silently truncated.

Not implemented: rendering PDF pages to images in Lambda (native PDF input made it unnecessary),
de-skewing or contrast enhancement.

## 4. Extraction schema (v1.0)

Defined in `lib/receipts/schema.ts`; the Zod schema is the contract. Shape:

```text
schemaVersion, documentType, country, currency
merchant  { name, legalName, abn, acn, address, suburb, state, postcode, storeNumber }
buyer     { name, abn }
invoice   { invoiceNumber, receiptNumber, issueDate, dueDate, purchaseTime, billingPeriodStart, billingPeriodEnd }
payment   { paymentMethod, paymentStatus, cardLastFour, bpayBillerCode, bpayReference }
totals    { subtotalExcludingGstCents, gstCents, totalIncludingGstCents, discountCents, surchargeCents,
            roundingCents, amountPaidCents, amountDueCents, previousBalanceCents }
statesTaxInvoice, pricesIncludeGst
items[]   { description, normalisedDescription, productCode, quantity, unit, unitPriceCents, discountCents,
            totalCents, gstCents, gstTreatment (taxable|gst_free|input_taxed|unknown), category, subcategory, sourcePage }
electricity { nmi, billingDays, totalKwh, peakKwh, offPeakKwh, shoulderKwh, dailySupplyChargeCentsPerDay, usageRates[],
              solarExportKwh, feedInTariffCentsPerKwh, solarCreditCents, demandKw, demandChargeCents, rebatesCents, … } | null
category, subcategory, summary, warnings[], missingFields[], fieldEvidence[], requiresReview
```

Rules enforced in code: money is integer cents; dates are ISO `YYYY-MM-DD`, read as DD/MM/YYYY unless
the document is unambiguous otherwise; missing values are `null`, never `0`; negative amounts are kept
(refunds, credits); only the last four card digits are ever stored; currency is not assumed to be AUD
from a `$` alone; `fieldEvidence` holds the printed text the model read for key fields.

Changing the schema or the prompt means bumping `SCHEMA_VERSION` / `PROMPT_VERSION`; both are stored on
every document and are part of the result-cache key.

## 5. GST and totals validation

`lib/receipts/validation.ts`, pure TypeScript, no AI. Returns

```json
{ "status": "passed | needs_review | failed", "itemsReconciled": true, "totalsReconciled": true,
  "gstReconciled": null, "balanceReconciled": true, "abnFormatValid": true,
  "printedGstCents": 145, "expectedGstCents": 145, "gstBasis": "all_taxable_inclusive",
  "taxInvoice": { "band": "under_82_50", "missing": [], "indicatorsComplete": null, "disclaimer": "…" },
  "errors": [], "warnings": [], "requiresReview": false }
```

`true` = checked and consistent, `false` = checked and inconsistent, `null` = could not be checked.
`null` is never presented as a pass.

- **Line items → total.** Sum of item totals must equal the printed total under some combination of the
  printed adjustments (discount, surcharge, cash rounding, GST for ex-GST pricing, previous balance),
  within a 2-cent tolerance. Cash rounding is checked against the 5-cent rule.
- **GST.** Expected GST is computed only when every line's treatment is known: taxable lines ÷ 11
  (inclusive) or × 0.10 (exclusive), rounded half away from zero. Mixed baskets use taxable lines only.
  If treatments are unknown, `gstReconciled` stays `null`. Printed GST is always kept separately from
  expected GST. GST above 1/11 of the total is an error.
- **Balances.** Amount due is checked against total, previous balance, payments and rounding.
- **Sanity.** Date validity and future dates, currency consistency, duplicate lines, line arithmetic
  (qty × unit price), ABN/ACN checksum, unreadable sections.
- **Tax-invoice indicators.** Following ATO guidance: under $82.50 none needed; $82.50–$999.99 needs
  supplier identity + ABN, "tax invoice" wording, date, description, GST shown; $1,000+ also needs the
  buyer's identity or ABN. Reported as *indicators present/missing* with a disclaimer — **not** a legal or
  tax determination.

Review is required when there are errors, or when totals could not be corroborated at all. AI
self-reported confidence is not used as a probability anywhere.

### Correction loop

If validation fails with a correctable code (totals mismatch, GST mismatch, missing total, …) one
targeted correction call is made with the specific issues listed (`RECEIPT_MAX_CORRECTION_ATTEMPTS`,
default 1). The corrected result is re-validated; if it still fails the document goes to
`NEEDS_REVIEW`. Unreliable data is never stored as verified, and a Bill is not created for a document
that needs review until the user confirms it.

## 6. ABN, merchants, categories, duplicates

- **ABN** — official checksum (subtract 1 from the first digit, weights 10,1,3,5,7,9,11,13,15,17,19,
  mod 89). A valid checksum means "well-formed", not "registered" or "registered for GST". A per-user
  `MerchantProfile` remembers the ABN seen for a merchant and warns when a later document differs.
  **Not implemented:** ABN Lookup web-service verification (needs a GUID from the ABR).
- **Merchants** — a registry of about 25 Australian brands with aliases plus a council pattern; unknown
  merchants get a stable derived key. The printed name is always preserved; the match is stored
  separately and marked unverified. The registry is code, not a database table — per-user preferences
  are database-backed.
- **Categories** — 22 expense categories (`EExpenseCategory`), mapped onto the 10 legacy bill
  categories for existing screens. Precedence: the user's saved preference for that merchant → merchant
  registry → model suggestion → keyword rules → Other. The model can never assign Business expenses;
  `businessExpense` is only ever set by the user.
- **Duplicates** — SHA-256 of the file (confirmed duplicate), then ABN + invoice number, merchant +
  date + time + total, and a normalised line-item fingerprint (possible duplicate, with reasons). A
  suspected duplicate is parked in `DUPLICATE` and never deleted automatically; the user keeps or
  deletes it.

## 7. Lifecycle, retries, idempotency

States: `UPLOADED → QUEUED → PREPROCESSING → EXTRACTING → VALIDATING → COMPLETED | NEEDS_REVIEW |
DUPLICATE | FAILED`.

Each document records attempts, stage timestamps, failure code and whether it is retryable, provider,
model, prompt and schema versions, duration, input/output tokens and estimated cost.

- **Idempotency** — the worker claims a document with one atomic `findOneAndUpdate` (5-minute lock). A
  redelivered SQS message for a finished or in-flight document is skipped. `Bill.receiptDocumentId` has
  a unique index, so a document can never produce two bills. The monthly quota is reserved with an
  atomic upsert.
- **Transient failures** (throttling, 5xx, timeouts) — the message is returned to the queue; up to
  `RECEIPT_MAX_PROCESSING_ATTEMPTS` (3) attempts, then `FAILED / RETRIES_EXHAUSTED`. SQS moves a message
  to the DLQ after 4 receives.
- **Permanent failures** (`UNSUPPORTED_FILE_TYPE`, `FILE_TOO_LARGE`, `TOO_MANY_PAGES`, `ENCRYPTED_PDF`,
  `CORRUPT_FILE`, `NOT_A_FINANCIAL_DOCUMENT`, `AI_ACCESS_DENIED`, `RESIDENCY_POLICY_VIOLATION`, …) are not
  retried and never re-invoke the model.
- **Cache** — results are cached by `sha256(file hash | provider | model | prompt version | schema
  version)`. Re-uploading the same file, or reprocessing without `force`, costs no tokens.
- **Manual retry** — `POST /api/receipts/:id/reprocess` for the owner; refused for permanent failures.

## 8. API

All routes need `Authorization: Bearer <accessToken>` and an active account. Every query is scoped to
the caller's user ID; another user's document returns 404. Errors are `{ error, code, details? }`.

| Route | Purpose |
|---|---|
| `POST /api/receipts/upload-url` | `{ filename, contentType, size }` → `{ documentId, uploadUrl, expiresInSeconds }`. Checks the kill switch, size, type and monthly quota. 60/hour |
| `POST /api/receipts` | `{ documentId }` — confirm the upload. 202. Idempotent |
| `GET /api/receipts` | `status, q, from, to, sort, order, page, limit` (limit ≤ 100) |
| `GET /api/receipts/:id` | Full document + 5-minute `previewUrl` |
| `GET /api/receipts/:id/status` | Lightweight polling |
| `PATCH /api/receipts/:id` | Corrections (merchant, invoice, payment, totals, items, category, `businessExpense`). Re-validates, records `correctedFields`, updates the bill, remembers the category for the merchant |
| `POST /api/receipts/:id/confirm` | Mark reviewed and save as a bill. `{ keepDuplicate: true }` for a suspected duplicate |
| `POST /api/receipts/:id/reprocess` | `{ force?: boolean }`. 20/hour |
| `DELETE /api/receipts/:id` | Deletes the file and extraction. `?deleteBill=true` also soft-deletes the bill |
| `GET /api/usage/receipt-processing` | Documents used / limit, tokens and estimated cost for the month |
| `GET /api/expenses/summary` | `month, year` — totals, month-over-month, top categories/merchants, insights |
| `GET /api/expenses/categories`, `/merchants`, `/monthly` | Breakdowns (`from, to, limit, months`) |
| `GET /api/expenses/gst` | `fy` — GST by Australian financial year; confirmed business expenses separately |
| `GET /api/expenses/utilities` | Electricity bills with per-day comparison (NMI masked) |
| `GET /api/expenses/prices` | `q` — price changes between identical products only |
| `GET /api/expenses/export` | CSV (formula-injection safe) |

Analytics are plain MongoDB aggregations over `Bill` and `ReceiptDocument`. No AI calls.

Common error codes: `RECEIPT_AI_DISABLED` (503), `MONTHLY_LIMIT_EXCEEDED` (429), `FILE_TOO_LARGE`,
`FILE_NOT_UPLOADED`, `VALIDATION_FAILED` (400), `NOT_EDITABLE`, `NOT_CONFIRMABLE`,
`MISSING_REQUIRED_FIELDS`, `DUPLICATE_UNRESOLVED`, `NOT_REPROCESSABLE`, `NOT_RETRYABLE` (409), `NOT_FOUND` (404).

## 9. Security and privacy

Implemented:

- IAM role credentials for Bedrock, SQS and the documents bucket — no keys in code or env.
- Documents bucket: all public access blocked, SSE-S3 encryption, TLS-only bucket policy, CORS limited
  to `FRONTEND_URL`, `DeletionPolicy: Retain`, lifecycle expiry (`documentRetentionDays`, default 2,555
  days ≈ 7 years, a common record-keeping horizon — set it to what your policy says).
- Presigned URLs live 5 minutes; upload URLs are bound to one key and content type. The worker only
  processes a key that matches a registered document.
- Ownership check on every route; tenant isolation is covered by tests.
- Logs carry document ID, status, codes, durations and token counts only — no document text, merchant
  details, addresses, NMIs, account or payment identifiers. NMIs are masked to the last four in API output.
- Only the last four card digits are stored; CVVs are never extracted.
- Prompt injection: document content is declared untrusted in the system prompt, the model has no
  executable tools, and its output is schema-validated and reconciled arithmetically. A unit test
  confirms that instruction-like text in a model response is discarded by normalisation; resistance of
  the model itself to injected text has not been measured.
- Upload guards: magic bytes, size, page count, pixel count, encrypted-PDF rejection.
- Deleting a document removes the S3 object and the stored extraction.

To do before processing real customer documents (not code):

- Update the privacy policy and collection notice to name AWS Bedrock (Sydney) as a processor and
  describe what is extracted (APP 1, APP 5). If `apac` mode is ever used, add the overseas disclosure (APP 8).
- Decide the retention period and confirm it with whoever owns compliance (APP 11.2).
- Amazon Bedrock does not use prompts or outputs to train models and does not share them with model
  providers; confirm this against the current AWS service terms.
- Medical invoices and pharmacy receipts can reveal health information, which is sensitive information
  under the Privacy Act — consider whether consent wording covers it.

## 10. Cost

Pricing lives in a registry (`config.ts`, overridable with `RECEIPT_PRICING_JSON`), currently
Nova Lite US$0.06 / 1M input tokens and US$0.24 / 1M output tokens. Verify against the Bedrock pricing
page for ap-southeast-2 before quoting it.

Measured so far: **one** real receipt (a short two-item supermarket receipt photo), in-region Sydney:
3,762 input + 483 output tokens, 2.5 s, **US$0.00034**. Extrapolating that single data point, 50 such
receipts ≈ US$0.017 (about A$0.03). Long receipts, multi-page PDFs and correction calls cost more, so
treat this as the low end, not an average. The planning envelope supplied for the project was
A$0.03–0.20 for AI and A$0.08–0.47 all-in per 50 bills per month; nothing measured contradicts it, and
one receipt is not enough to confirm it. Run the benchmark on a representative set before making claims.

Other costs at this volume are dominated by fixed items rather than usage: two CloudWatch alarms
(about US$0.10 each per month) and the AWS Budget (the first two budgets per account are free).

Controls: monthly per-user limit (`RECEIPT_MONTHLY_LIMIT`), kill switch (`RECEIPT_AI_ENABLED=false`),
result cache, PDF text before vision, worker concurrency cap of 5, one correction attempt, 4,096 output
tokens, per-document and per-user token and cost tracking, optional AWS Budget on Bedrock spend.

## 11. Tests and benchmark

```bash
cd backend
npm test                    # everything: node:test suites in tests/ + vitest suites in src/
npm run test:receipts       # only the document-processing suites (125 tests)
npm run benchmark:receipts  # replay mode: free, no AI calls
RECEIPT_BENCHMARK_ENABLED=true npm run benchmark:receipts -- --live --out report.json   # paid
```

The tests use an in-memory MongoDB, an in-memory storage double and a scripted provider; they make no
AWS calls. Fixtures in `tests/fixtures/` are synthetic: real brand names so merchant recognition can be
tested, invented stores, ABNs (checksum-valid but generated), amounts and people.

The benchmark reports merchant / ABN / date / total / GST accuracy, line-item precision and recall,
missing items, invented values, reconciliation rate, manual-review rate, duration, tokens and cost per
document, in a provider-independent JSON format. **Replay mode replays recorded outputs and says
nothing about model accuracy.** A live run has not been performed; no accuracy figure is claimed.
Synthetic, cleanly rendered fixtures will flatter any model — add real (anonymised) photos with
hand-checked ground truth before comparing providers.

## 12. Deployment

```bash
cd backend
npm run deps:lambda                       # adds the linux-x64 sharp build (needed when packaging on macOS)
npx serverless deploy --stage staging     # or: npm run deploy:staging
```

A new stage needs its own SSM parameters under `/billgenics/<stage>/` (`MONGODB_URI`, `AUTH_SECRET`,
`S3_BUCKET_NAME`, `REGION`, `ZEPTOMAIL_TOKEN`, `FRONTEND_URL`, `BACKEND_URL`). Only `prod`
parameters exist today.

Optional parameters: `--param alarmTopicArn=<sns arn>` (alarm notifications),
`--param budgetAlertEmail=<address>` (creates the Bedrock budget, default US$5/month),
`--param receiptMonthlyLimit=50`, `--param documentRetentionDays=2555`, `--param receiptAiEnabled=false`.

What the stack adds: `DocumentsBucket` (+ policy), `ReceiptQueue`, `ReceiptDeadLetterQueue`, queue
policy, `receiptWorker` Lambda (1,536 MB, 120 s) + event source mapping, two alarms (DLQ not empty,
worker errors), optional budget, IAM statements. MongoDB indexes are created by Mongoose on first
connection; there is no migration to run, and existing bills are unaffected (all new fields are optional).

Package size: the unzipped bundle is about 232 MB against Lambda's 250 MB limit, most of it the
existing `geoip-lite` database (156 MB). There is little room for further large dependencies; if it
grows, package the two functions individually so the worker does not carry `geoip-lite`.

The frontend needs no new environment variables.

## 13. Known limitations

- Electricity is the only utility with specialised extraction. Gas, water, telecommunications and
  insurance are extracted as ordinary invoices; `electricity` shows the pattern to extend.
- ABN Lookup verification is not implemented.
- No fallback provider is implemented. `RECEIPT_FALLBACK_ENABLED` exists and is `false`; the interface
  is the extension point.
- Merchant registry is a static list; store-location matching is limited to what the document prints.
- Product price comparison requires the same merchant, normalised description, pack size and unit. It
  will miss renamed products rather than risk comparing different ones.
- Recurring-subscription detection reuses the existing recurring-bill suggestions; it is not duplicated here.
- The legacy manual bill form stores dollars as floats; documents store integer cents and convert when
  writing the linked bill.
- The rate limiter is in-memory per Lambda instance (as for the rest of the API); the monthly quota is
  the real cap.
- Accuracy on faded, crumpled or handwritten documents is unmeasured.

## 14. Adding another provider

Implement `DocumentAIProvider` (`name`, `modelId`, `maxOutputTokens`, `extract(input)`), return the raw
JSON in the model-facing shape (`MODEL_OUTPUT_SCHEMA`), map errors to `ProviderError(code, retryable)`,
add a pricing entry, and select it in `lib/receipts/deps.ts`. Validation, categorisation, duplicates,
persistence and the API do not change. Run the benchmark with the same fixtures to compare.

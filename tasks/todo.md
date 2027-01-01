# Recurring Bills POC

## The user's problem (summarized from request)

A family with many bills landing at unpredictable dates from different providers
across different channels (email/SMS/app). Manual tracking apps collapse when life
gets busy. Unexpected renewals/bills cause monthly cash-flow stress. They want a
*real, practical, low-maintenance system* — something automated.

## Why BillGenics is the right place to solve this

The app already tracks one-off bills (scan/manual), categorises them, indexes them
for search, and has an in-app notifications model. What's missing is the
*forward-looking* layer — a schedule of expected recurring bills + reminders +
forecast. That's the gap this POC closes.

## Solution shape

A new "Recurring Bills" module:

1. **`RecurringBill` model** — provider/name, amount (estimated), category, cadence
   (weekly | fortnightly | monthly | quarterly | yearly | custom-N-days),
   `nextDueDate`, `lastPaidDate`, `reminderDaysBefore`, channel (email/sms/app/
   direct-debit/manual), status (active/paused/cancelled).
2. **CRUD API** — `/api/recurring` routes (list, create, update, delete).
3. **Forecast endpoint** — `/api/recurring/forecast?days=N` returns the next
   instances projected into a flat timeline with running total. The dashboard
   widget reads this.
4. **Mark-paid endpoint** — `POST /api/recurring/:id/mark-paid` rolls
   `nextDueDate` forward by the cadence and stamps `lastPaidDate`. Optionally
   links to a `Bill._id` (so a scanned receipt closes the loop).
5. **Auto-detect suggestions** — `/api/recurring/suggestions` looks at the user's
   past `Bill`s, groups by `storeName`, and proposes recurring schedules where
   it sees ≥2 same-store bills with a roughly regular interval (the user's
   "I scan electricity every quarter, suggest tracking it" win).
6. **Run-reminders endpoint** — `/api/recurring/run-reminders` (scheduled hourly
   in production via EventBridge; for the POC it's just an authed endpoint and
   can be triggered manually). For each user, finds active recurrences whose
   `nextDueDate - reminderDaysBefore <= today` and creates one
   `RECURRING_BILL_DUE` notification (idempotent: skip if already created for
   the current cycle).
7. **Frontend `/bills/recurring`** — list of recurrences + add/edit form +
   forecast timeline. Suggestions section to one-click accept auto-detected
   recurrences.
8. **Dashboard widget** — "Upcoming bills (next 14 days)" card on `/account`
   showing the timeline with running total — directly answers the user's
   "will next month feel tight?" worry.

## Out of scope for the POC

- Email/SMS ingestion (parsing inbound provider emails into bills) — useful long
  term but its own project.
- Bank-statement direct-debit detection — depends on Open Banking / Basiq.
- Push notifications to phone — reuses existing in-app notification surface for
  the POC.
- The cron/EventBridge wiring of `run-reminders` (endpoint exists; deployment
  schedule is a separate operational task).

## Checklist

- [ ] Add `RecurringBill` model + enums (cadence, status, channel)
- [ ] Extend `ENotificationType` with `RECURRING_BILL_DUE`
- [ ] Build `recurring.controller.ts` (CRUD + forecast + mark-paid + suggestions
      + run-reminders)
- [ ] Wire `/api/recurring` routes
- [ ] Build `/bills/recurring` page (list, add, suggestions, timeline)
- [ ] Add upcoming-bills widget to `/account` dashboard
- [ ] Add "Recurring" link to `AppHeader` nav
- [ ] Type-check both packages

## 2026-10-07 — Switch receipt scan model to gpt-4.1-mini

- [x] `backend/src/lib/openai.ts`: model `gpt-4o` → `gpt-4.1-mini` (≈4–5x cheaper per receipt image, same prompt/response contract)
- [x] CLAUDE.md references updated
- [x] Landing copy (`Features`, `HowItWorks`, `AiSection`, `Faq`) changed from "GPT-4o Vision" to model-agnostic "OpenAI Vision"
- [x] Confirmed `gpt-4.1-mini` is listed for the project API key (`GET /v1/models/gpt-4.1-mini` → 200)
- [ ] **Blocked: live scan verification.** `POST /v1/chat/completions` returns `429 credit_balance_exhausted` — OpenAI account has $0 credits. Re-run after topping up:
  `cd /bills/scan` in the app with a real receipt, or the scratchpad runner used in this session (compiled `openai.ts` + synthetic Woolworths receipt PNG). Check items sum ≈ subtotal and non-receipt image is rejected.

### Review
Pure config-level change; no logic touched. The 429 is pre-existing (would have failed on gpt-4o too) — the scan page currently surfaces it as the generic "Failed to scan receipt" 500.

---

# Receipt scan hardening (2026-11-23)

- [x] 1. Structured outputs: replace regex JSON extraction in `backend/src/lib/openai.ts` with a strict `json_schema` response format; handle refusals and truncated output
- [x] 2. Arithmetic sanity check on the scan review screen (items vs subtotal, subtotal/tax vs total), recalculated live as the user edits
- [x] 3. Client-side downscale — already in place (`compressImage`, 1600px long edge); no change needed

## Review

- Backend and frontend type-check clean.
- NOT verified live: the OpenAI key in `backend/.env` returned 429 `insufficient_quota` (no credits), so the strict schema has not been exercised against the real API. Re-test a receipt and a non-receipt once credits are added.
- Also fixed: editing an item's quantity/price on the scan review screen now recalculates its line total (previously stale).

---

# Australian document processing engine — Amazon Nova Lite on Bedrock (2027-01-01)

Goal: async, serverless receipt/bill extraction + deterministic AU validation, integrated into
the existing Express/Lambda backend and Next.js frontend. Existing `/api/bills/scan` (OpenAI,
synchronous) is left untouched as the legacy path.

## Findings that shaped the design (verified against AWS docs 2027-01-01)

- Nova Lite v1 (`amazon.nova-lite-v1:0`): model card says Active; in-region invocation in
  ap-southeast-2 is supported; `apac.` profile routes Sydney → Tokyo/Seoul/Osaka/Mumbai/Singapore/Sydney.
  No `au.` profile for Nova. => `RECEIPT_DATA_RESIDENCY=au-only` is enforceable by using the bare model ID.
- Nova Lite: "Structured outputs — No", client-side tool calling — Yes (top-level schema limited to
  type/properties/required). => forced tool call as the JSON sink + strict Zod validation.
- Max output 10K tokens; images PNG/JPEG/GIF/WebP; native PDF documents; 25 MB inline payload.
- No test framework in the repo => node:test + tsx, mongodb-memory-server for persistence tests.
- Existing S3 bucket is not managed by serverless.yml => new dedicated private documents bucket
  (S3 event -> SQS -> worker Lambda) rather than mutating the existing one.

## Plan

Phase 1 — AI core
- [x] Deps: bedrock-runtime, sharp, heic-convert, pdf text extraction; dev: tsx, mongodb-memory-server, supertest
- [x] `lib/receipts/config.ts` (env, residency guard, pricing registry)
- [x] `lib/receipts/schema.ts` (Zod extraction schema v1.0, integer cents, model-facing tool schema)
- [x] `lib/receipts/prompt.ts` (versioned prompt), `provider.ts`, `novaLiteProvider.ts`
- [x] `lib/receipts/fileType.ts` (magic bytes), `preprocess.ts` (EXIF, HEIC, long-receipt tiling, PDF text vs native)

Phase 2 — Deterministic AU logic
- [x] `money.ts`, `abn.ts`, `validation.ts` (GST, totals, tax-invoice indicators)
- [x] `merchants.ts` (+ `MerchantProfile` model), `categories.ts`, `duplicates.ts`, `utility.ts`

Phase 3 — Pipeline, persistence, API, infra
- [x] Models: `ReceiptDocument`, `ReceiptUsage`, `MerchantProfile`; Bill gains optional link/GST fields
- [x] `pipeline.ts` (state machine, idempotent claim, cache, correction loop), `worker.ts` (SQS)
- [x] `/api/receipts/*`, `/api/expenses/*`, `/api/usage/receipt-processing`
- [x] serverless.yml: documents bucket, SQS + DLQ, worker fn, Bedrock IAM, alarms, optional budget

Phase 4 — Frontend
- [x] `/bills/receipts` (multi-upload, status), `/bills/receipts/[id]` (review/correct), `/bills/insights` (analytics, CSV)

Phase 5 — Tests, benchmark, docs
- [x] Unit + integration tests, synthetic AU fixtures
- [x] `scripts/benchmarkReceipts.ts` (paid calls opt-in only)
- [x] `docs/receipt-processing.md`, CLAUDE.md, .env.example

## Review

- Backend: 125 node:test tests pass (`npm run test:receipts`); `tsc --noEmit` clean; `serverless package
  --stage prod` builds (template + 232 MB bundle, under the 250 MB limit after excluding tool caches).
- Live check: the user's ALDI receipt photo through preprocess → Nova Lite (in-region Sydney) → validation:
  every field correct, GST and totals reconciled, 3,762 in / 483 out tokens, US$0.00034. Five live calls total.
- Deviation from the brief: default model ID is the in-region `amazon.nova-lite-v1:0` with `au-only`
  residency instead of `apac.amazon.nova-lite-v1:0` (keeps data in Australia at the same price).
- Not done: ABN Lookup web service, fallback provider, gas/water/telco/insurance specialised extraction,
  live benchmark run, deployment (awaiting a decision on the target stage).
- See `docs/receipt-processing.md`.

# Security parity with PicsGenics (2027-01-01)

Request: "make all the security related items implemented similar to the picsgenics project".

## What each project has today

BillGenics already has (and PicsGenics does not): helmet, express-mongo-sanitize, trust proxy,
CORS allowlist, 1 MB body caps, password lockout (5 wrong → 15 min), login activity log,
geo-IP "new device" email challenge. These stay, except the geo-IP challenge (see 1).

PicsGenics has (and BillGenics does not): ticket-based sign-in with mandatory two-step
verification, authenticator app + backup codes + trusted browsers, a security settings page with
step-up confirmation, purpose-bound JWTs, a per-request account gate, link/markup-free display
text, escaped email templates, per-account rate limits, change password.

## Plan

### 1. Sign-in: ticket based, two-step mandatory (backend)
- [x] `User`: add `mfa`, `trustedDevices`, `disabled`, `loginSession.mfaChallenge`,
      `loginSession.lastLoginTicketJti`, `MFA_SECRET_SELECT`; drop the unused `twoFactor*` fields
- [x] Port `lib/totp.ts`, `lib/mfaCrypto.ts` (HKDF info strings renamed `billgenics-*`),
      `lib/mfaResponses.ts`, `services/mfa.service.ts`, MFA code email
- [x] `POST /api/auth/login` → `{ ticket }` (trusted browser) or `{ mfaRequired, challengeToken, … }`;
      keeps BillGenics' password lockout, activity log and enumeration-timing mitigation
- [x] `POST /api/auth/mfa/email-code`, `POST /api/auth/mfa/verify`, `POST /api/auth/ticket`
- [x] Remove `check-credentials` + `verify-login-challenge` and the geo-IP known-device logic
      (superseded: every untrusted browser is challenged, not just new countries)
- [x] Password reset clears trusted devices + any pending challenge, and the lockout

### 2. Security settings (backend)
- [x] `routes/user.ts` + `security.controller.ts`: `GET /api/user/security`, TOTP setup/confirm/
      disable, email method toggle, backup codes, step-up email code
- [x] `POST /api/user/password` (change password; clears trusted devices)

### 3. Token + account hardening (backend)
- [x] `requireAuth`: pin HS256, reject any token with a `purpose` claim, require `{ id, email }`
- [x] `requireActiveAccount` (gone → 401 `ACCOUNT_NOT_FOUND`, disabled → 403 `ACCOUNT_DISABLED`,
      unverified → 403 `EMAIL_NOT_VERIFIED`) on bills, events, recurring, receipts, expenses,
      notifications, usage
- [x] `rateLimiter(…, keyFor)` + `perUser()`; event invites limited per account, not per IP+path

### 4. Text + email hardening (backend)
- [x] Port `shared/safeText.ts` + `lib/textInput.ts`; `plainText()` on first/last name
      (register, complete-account) and event name/description (they reach invite emails).
      NOT on bill store names / items — receipts legitimately carry "kmart.com.au"
- [x] Escape every interpolated value in `lib/email.ts` templates

### 5. Frontend
- [x] `auth.ts`: credentials provider takes a `ticket` only
- [x] `app/(auth)/signin/actions.ts` server actions + `lib/deviceCookie.ts` (`__Host-bg_device`)
- [x] Sign-in page: password step → two-step step (`MfaStep`), in BillGenics' auth styling
- [x] `lib/security.ts` client + `/account/security` page (authenticator setup with QR, backup
      codes, email codes toggle, change password, recent sign-in activity) + sidebar link
- [x] `AccountGuard` in the root layout + sign-in page messages for the three account errors

### 6. Verification
- [x] vitest in backend: port totp / mfaCrypto / safeText / auth-middleware / account-middleware
      tests; integration test of login → challenge → verify → ticket on mongodb-memory-server
- [x] `tsc` on backend + frontend, `next build`, lint
- [x] Update CLAUDE.md (auth flow, security posture, API routes)

### 7. Added after check-in (user chose these two extras)
- [x] Admin users console: `GET /api/admin/users`, `PATCH /api/admin/users/:userId { disabled }`, `/admin/users` page
- [x] Self-service account deletion: `DELETE /api/user` (step-up), danger zone on the security page

## Deliberately not ported (product features rather than security controls)
- Admin approval of new sign-ups, "View as" impersonation
- Google sign-in

## Review

- Backend: 125 existing node:test tests + 166 vitest tests pass (`npm test`), including an
  end-to-end sign-in / account gate / admin / deletion suite on an in-memory MongoDB
  (`src/controllers/auth.flow.test.ts`). Frontend: `tsc --noEmit` and `next build` pass.
  Not exercised in a browser or against real SMTP.
- Beyond parity, found while porting:
  - `trust proxy: true` made `req.ip` the client-supplied leftmost `X-Forwarded-For` entry, so
    any caller could dodge rate limits. Removed (PicsGenics never had it).
  - Sign-in now runs through server actions, so the backend would have seen every user as the
    Next.js server's IP. Added the signed `X-Client-Context` header.
  - The old new-device email put the raw User-Agent into HTML. That template is gone; all
    templates now escape.
  - Password-lockout counting was read-modify-write (`save()`); now atomic.
- `tests/helpers.ts` seeds the three test users, because data routes now require a live account.
- Pre-existing, untouched: `tsc` error in `src/lib/receipts/validation.ts:239`; root
  `eslint.config.mjs` crashes under eslint-config-next 16.

---

# Landing page redesign (2027-01-01)

- [x] Server-render `/` (was a client page behind a session spinner); `AuthRedirect` island keeps the signed-in redirect
- [x] New sections in `app/components/landing/`: Hero + HeroDashboard, Features (bento), HowItWorks, SpendingInsights, ClosingCta, LandingFooter
- [x] `demo-data.ts` — all preview figures in integer cents, totals/shares derived
- [x] Scan-line animation in `globals.css` (disabled under reduced motion)
- [x] Verified: `next build` passes; screenshots at 1440/820/390 in light + dark; no horizontal overflow

Review: old section files (AiSection, DashboardPreview, DownloadCta, Faq, LogoWall, Pricing, SplitBills, Stats, Testimonials, ui.tsx) are no longer imported and can be deleted.

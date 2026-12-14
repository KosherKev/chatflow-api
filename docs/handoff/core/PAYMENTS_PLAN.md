# ChatFlow — Payments Plan (Pass 3: F-04, F-05, F-09 slice)

Status: **PLAN — nothing built.** Written 2026-09-21. **Decided by Kevin (2026-09-21): DECIDE 1 = Conduit Pattern A; DECIDE 2 = prepaid terms; DECIDE 4 = soft downgrade + 3-day grace; DECIDE 5 = AI credits Pro-only.** Still open: DECIDE 3 (prices — needed before Phase 3.2), DECIDE 6 (scheduler host — needed before 3.3), refund policy and tax/invoice questions (§12). **Phases 3.1, 3.2 and 3.3 are DONE** (scheduler = cron-job.org, see §13) (3.2 tested against a fake Conduit only; see PROGRESS.md changelog). Real money needs 3.0 (Conduit onboarding), DECIDE 3 (prices) and the 3.5 live test.

## 1. Where things stand (verified in code, 2026-09-21)

- `Tenant.plan` (`free|pro`) and `Tenant.planExpiresAt` exist. **Nothing writes `plan`, nothing reads `planExpiresAt`.** No provider SDK, no `/billing` or webhook route, no payment env keys. Flutter `/upgrade` is a placeholder `Text`.
- Plan is read in many places, each with its own inline check: `requirePro`, `checkPropertyLimit`, `checkAgentLimit` (`plan.middleware.js`), `updateProperty` (`property.controller.js`), `initWidget` (`widget.controller.js`, F-19), `agentScope.service.js` (F-22). Expiry must be enforced **in one place**, not patched into each.
- Pro-gated features today: attachments, property/agent limits, operating hours, auto-response, domain restriction, widget appearance + branding removal, agent↔property scoping. AI auto-reply (§8 of the audit) will be the first feature with real per-message cost and is blocked on this pass.

## 2. Recommendation: ChatFlow becomes a Conduit product

Conduit (`/Users/kevinafenyo/Documents/GitHub/conduit`) is Kevin's internal payment hub: MoMo (Moolre/Paystack) and card checkout, API-key-per-product, HMAC-signed webhooks, idempotency, refunds, admin ledger, and a published typed client (`@bevingh/conduit-client`). Building a second Paystack integration inside ChatFlow would duplicate all of that and split the ledger.

- **Pattern A (pass-through)** from `conduit/docs/product-integration-patterns.md`: ChatFlow's subscription revenue is Bevin's own, so no recipient/subaccount/markup is configured — the full amount lands in Bevin's balance.
- Ghana reality: MoMo dominates and **has no card-on-file recurring charge**. Conduit exposes one-off charges only (no subscription primitive). So the billing model must be **prepaid terms**, not auto-renewing subscriptions (see §3).
- **Not verified:** that Conduit's `sk_live_` flow has been exercised end-to-end for a product charging small amounts; Conduit's own PROGRESS.md says the markup/ledger path is not live-verified and recommends a live `sk_test_` charge first. Phase 3.5 does that.

**[DECIDED — Conduit, Pattern A]**

## 3. Billing model — prepaid terms

Tenant buys a **term** (e.g. 1 month / 3 months / 12 months). Payment success extends `planExpiresAt`:

```
newExpiry = max(now, currentExpiry if still Pro) + term
plan = "pro"
```

Early renewal stacks (no lost days). `planExpiresAt` is the single source of truth for Pro; `plan` is a denormalised hint kept in sync by a job. No auto-charge; instead **renewal reminders** (7 days, 1 day, on expiry) by the existing email service (+ push once F-07 lands).

- Money is **integer pesewas** everywhere (`@bevingh/money` if it fits; otherwise plain integers — never floats). Prices live **server-side in config**; the client sends a `term`, never an amount.
- **[DECIDED — prepaid terms]** (auto-recurring card subscription rejected: excludes MoMo users, much bigger lifecycle surface).
- **[DECIDE 3] Price list** — currency GHS assumed. Need: monthly price; whether 3/12-month terms exist and their discount. (I won't invent numbers.)

## 4. Data model

**`Payment`** (new, ChatFlow-side order record; Conduit holds the money record)

| Field | Notes |
|---|---|
| `tenantId`, `paidByAgentId?` | who initiated |
| `term` (`1m|3m|12m`), `amountPesewas`, `currency` | amount computed server-side at creation, frozen on the row |
| `conduitRef`, `providerRef` | from Conduit's charge response |
| `method` (`momo|card`), `network?`, `phoneLast4?` | never store full phone/card |
| `status` | `initiated → otp_required? → processing → completed | failed | expired` |
| `idempotencyKey` | unique per checkout attempt; also sent to Conduit |
| `appliedAt` | set **atomically** when entitlement is granted — exactly-once guard |
| `planExpiresAtAfter` | audit trail of what this payment bought |
| `receiptNo` | human-readable, sequential per year |

**`Tenant`**: keep `plan`, `planExpiresAt`; add `billing.lastReminderSentFor` (which threshold last emailed) to avoid duplicate reminders.

## 5. One entitlement function (fixes F-05 structurally)

`src/services/entitlement.service.js`:

- `isProActive(tenant, now = new Date())` → `plan === "pro" && planExpiresAt + GRACE (3 days) > now` (**a `null` expiry on a `pro` tenant means "manually granted, no expiry"** — needed for admin override/legacy; see F-09 below).
- `getEffectivePlan(tenantId)` used by `requirePro`, `checkPropertyLimit`, `checkAgentLimit`, `updateProperty`, `initWidget`, `agentScope`. Replaces the scattered `plan === "pro"` string compares (including the `req.tenant?.plan || "free"` pattern that was already found to misclassify admin agents, fixed for `updateProperty` in F-19 but still present in `checkPropertyLimit`/`checkAgentLimit` — **those two also treat admins as Free today**).
- `applyPayment(paymentId)` — the only writer of `plan`/`planExpiresAt`; guarded by `attemptTransition` (`@bevingh/fulfillment`) so a duplicate webhook + the reconciliation poller can't double-extend.

## 6. API surface

Tenant/agent-authenticated (owner/admin only; agents can't buy):

- `GET  /api/v1/billing/plans` — price list + current plan/expiry.
- `POST /api/v1/billing/checkout` `{ term, method: "momo"|"card", phone?, network? }` → creates `Payment`, calls Conduit `initiateCharge` (MoMo) or card-checkout, returns `{ paymentId, status, checkoutUrl? }`. Requires an `Idempotency-Key` header (`@bevingh/idempotency` shape).
- `POST /api/v1/billing/checkout/:paymentId/otp` — MoMo OTP edge case (Conduit `submitOtp`).
- `GET  /api/v1/billing/payments` and `/:paymentId` — history + receipt.

Machine-to-machine:

- `POST /api/v1/webhooks/conduit` — **public, HMAC-verified** (`@bevingh/payments` verifier), raw-body route mounted before `express.json()`. Handles `payment.completed` / `payment.failed`; always 200 on a verified-but-already-processed event.
- `POST /api/v1/cron/billing/reconcile` and `/api/v1/cron/billing/expire` — secret-header protected (the same pattern Conduit uses for its scheduler), called by a scheduler (Render cron / Cloud Scheduler / Cloudflare worker — **[DECIDE 6]** which). `reconcile` re-queries Conduit for `Payment`s stuck in `processing` > 10 min; `expire` flips lapsed tenants to `free` and sends reminder/expiry emails.

Admin (F-09 minimum slice, separate auth from tenant/agent — timing-safe static token like Conduit's `SUPER_ADMIN_TOKEN`):

- `PATCH /admin/tenants/:id/plan` `{ plan, planExpiresAt }` — manual override with a required `reason`, written to an append-only `PlanChange` log.
- `GET /admin/tenants/:id/billing` — payments + plan history for "I paid, why am I still Free" support cases.

## 7. Lifecycle: what happens when Pro lapses  **[DECIDED — soft downgrade + 3-day grace]**

**Soft downgrade**, never destructive:

| Thing | On expiry |
|---|---|
| Pro features (attachments, operating hours, auto-response, domain restriction, appearance, branding removal, agent scoping) | **Stay on through the 3-day grace period**, then turn off (widget reverts to defaults; saved choices kept — already how F-19/F-22 behave). So `isProActive` is `planExpiresAt + 3 days > now`, and reminder emails during grace say when features will switch off. |
| Extra properties beyond 1 / agents beyond 3 | **Keep working; block creating new** ones until back under the limit or re-upgrade. Nothing deleted, nobody locked out mid-conversation. |
| Grace period | **3 days** after `planExpiresAt` before flipping (covers MoMo settlement delays and forgetting). Emails during grace say so. |
| Data | Untouched. |

The alternative (strict: suspend agents/properties over the free limit) is simpler to reason about but punishes customers mid-conversation — not recommended.

## 8. Security & correctness checklist

- Verify webhook HMAC on the **raw** body; reject stale timestamps if Conduit sends one.
- Never trust an amount, plan, or term from the client or webhook body — re-derive from the stored `Payment` row, and check webhook amount == row amount (mismatch → flag for review, don't apply).
- Idempotent at three layers: checkout `Idempotency-Key`, unique `Payment.idempotencyKey`, `appliedAt` atomic guard.
- Conduit API key in env only (`CONDUIT_BASE_URL`, `CONDUIT_API_KEY`, `CONDUIT_WEBHOOK_SECRET`); separate test/live keys by prefix.
- Rate-limit `POST /billing/checkout` per tenant (charge-spam / SMS-OTP spam vector).
- Log payment lifecycle events with correlation ids (Conduit returns `correlationId`); never log full phone numbers.
- Pre-existing risk that raises the stakes: `POST /widget/visitor` mints tokens from a bare `visitorId` (noted in PROGRESS.md). Not a billing bug, but billing makes tenant-auth correctness matter more — schedule a security pass before going live.

## 9. Build order (each phase independently shippable + testable)

| Phase | Scope | Verifiable how |
|---|---|---|
| **3.0** Conduit onboarding | Kevin (or admin CLI `scripts/cli.js → Onboard new product`) creates the "ChatFlow" product, Pattern A, `webhookUrl`; hand me `sk_test_` key. No ChatFlow code. | Conduit admin shows the product. |
| **3.1** Entitlement core (**no payments yet**) | `entitlement.service.js`, expiry-aware `requirePro`/limits, fix admin-agent plan misclassification in the two limit middlewares, `PlanChange` log, admin override endpoint. | Unit/integration tests: lapsed tenant loses Pro, admin agents on Pro pass, override works. Also closes F-05 and the F-09 minimum. |
| **3.2** Checkout + webhook | `Payment` model, `/billing/*`, webhook route, `applyPayment` with exactly-once guard. Tests use a **fake Conduit HTTP server** (signed webhooks, duplicate delivery, amount mismatch, out-of-order). | Integration tests + one real `sk_test_` MoMo/card charge. |
| **3.3** Lifecycle jobs | `reconcile` + `expire` endpoints, reminder emails, grace period. | Tests with a fake clock. |
| **3.4** Flutter `/upgrade` + billing screen (or Texify routes — see below) | Plan picker, MoMo number entry + OTP, card redirect, status polling, receipts. **App-design pass is on hold until Kevin's app-patterns document arrives**, so this phase waits for it. | Simulator. |
| **3.5** Live test | Real `sk_test_` then a small `sk_live_` charge end-to-end, including a deliberately duplicated webhook. | Manual, logged in PROGRESS.md. |

Phases 3.1–3.3 need no app work and can be done entirely in `api/`.

## 10. Texify-as-dashboard implication

If Texify becomes ChatFlow's web dashboard, it calls the same `/billing/*` endpoints — so they must be **client-agnostic** (no Flutter assumptions; card checkout returns a hosted URL rather than an in-app SDK flow, redirect targets configurable). Whether the *payment itself* is made in Texify's UI, and whether Texify or ChatFlow owns the customer's billing identity, is a Pass 6 question, but nothing in this plan blocks either answer.

## 11. AI auto-reply follow-on

Credits (`aiReplyCredits` on `Tenant`, atomic `$inc`) are a *separate* prepaid balance from the Pro term and reuse the same `Payment` + Conduit path with `kind: "ai_credits"` instead of `term`. Design the `Payment` row with a `kind` discriminator now so this doesn't need a migration. **[DECIDED — Pro-only.]**

## 12. Open questions summary

1. ~~DECIDE 1~~ Conduit, Pattern A. ✅
2. ~~DECIDE 2~~ Prepaid terms. ✅
3. **[DECIDE 3] OPEN** Price list (GHS): monthly price, and whether 3/12-month terms/discounts exist. Needed before Phase 3.2.
4. ~~DECIDE 4~~ Soft downgrade + 3-day grace. ✅
5. ~~DECIDE 5~~ AI credits Pro-only. ✅
6. **[DECIDED — cron-job.org]** Scheduler host for the `reconcile`/`expire` jobs (Render cron vs Cloud Scheduler vs existing Cloudflare worker pattern).
7. Refund policy: Conduit supports refund requests — is there a ChatFlow-side policy (e.g. within N days, prorated) or manual-only via admin?
8. Tax/invoice requirements (VAT, receipts format) for Ghana — receipts are planned; anything statutory beyond that?

## 13. Scheduler setup (cron-job.org) — Phase 3.3

Generate a secret (`openssl rand -hex 32`), set it as **`CRON_SECRET`** on the API host, then create two jobs at cron-job.org. Both are `POST`, need no body, and authenticate with a custom request header `x-cron-secret: <CRON_SECRET>` (cron-job.org: job → *Advanced* → *Headers*).

| Job | URL | Schedule | Notes |
|---|---|---|---|
| Reconcile payments | `https://<api>/api/v1/cron/billing/reconcile` | every 5 minutes | **Required, not optional:** Conduit only finalizes a Paystack MoMo payment on Paystack's webhook or when polled, so this is what completes payments when no webhook arrives. Each run polls ≤10 payments within ~20 s (`RECONCILE_BATCH`, `RECONCILE_BUDGET_MS`); the response lists `remaining`. |
| Expiry + reminders | `https://<api>/api/v1/cron/billing/expire` | hourly (daily also works) | Sends 7-day / 1-day / expired / downgraded emails and flips lapsed tenants to Free. |

Recommended job settings: request timeout **30 s**, treat non-2xx as failure, enable cron-job.org's failure notifications, no retries needed (both jobs are idempotent and safe to overlap). A healthy response is HTTP 200 with `"status":"success"`; 401 = wrong secret, 503 = `CRON_SECRET` not set on the server. Check both once by hand with `curl -X POST -H "x-cron-secret: …" <url>` before enabling the schedule.

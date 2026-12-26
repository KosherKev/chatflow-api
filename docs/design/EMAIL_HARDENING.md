# Email hardening (Texify spec, Part C)

Status: IMPLEMENTED (sections 8 and 9 are what shipped; sections 1 to 7 are the original design and decision record, kept for history). The soft gate ships OFF.
Origin: Texify's unlink spec, Part C (advisory). The Texify takeover worked because Chatflow does not verify email ownership at signup.

## 1. Current behaviour

There is one normaliser in practice: express-validator's `.normalizeEmail()` with default options, on four routes (`src/routes/auth.routes.js` register, login, forgot-password; `src/routes/agent.routes.js` invite). The controllers then use `req.body.email` as-is. Models add `lowercase` and `trim`.

| Place | What it does with email |
|---|---|
| `POST /auth/register` | validator-normalised, then `Tenant.findOne({email})`, then `Tenant.create`, and an owner `Agent` copy. Welcome email sent at once. No verification. |
| `POST /auth/login` | validator-normalised. `Tenant.findOne({email})` first, then `Agent.findOne({email})` (no tenant scope). |
| `POST /auth/forgot-password` | same lookup order; reset mail goes to the **stored** address. |
| `POST /agents/invite` | validator-normalised; duplicate check is `{email, tenantId}`; invite token carries the email. |
| `POST /agents/accept-invite` | looks up `{decoded.email, decoded.tenantId, status: pending}`. No re-normalisation (token holds the already-normalised value). |
| `GET /admin/tenants?email=` (`admin.controller.js:19`) | **trim + lower-case only**. |
| Models | `Tenant.email` unique index. `Agent.email` unique only per tenant (`{email, tenantId}`). |
| Widget visitor `metadata.email` | free text, regex check only. Not an identity; ignore. |
| Change-email | does not exist. |
| Verified flag | does not exist anywhere. |

What `normalizeEmail()` does by default (verified with the installed `validator`):
- Gmail / googlemail: lower-case, remove dots, remove `+tag`, googlemail to gmail. `A.B+x@Gmail.com` becomes `ab@gmail.com`.
- Outlook/Hotmail and iCloud: remove `+tag`. Yahoo: remove everything after `-`. Yandex: domain rewritten.
- Every other domain: lower-case only.

## 2. Where it disagrees

1. **Admin search** lower-cases only, so searching a dotted Gmail address finds nothing while login would find the account.
2. **Validator is more aggressive than Gmail rules.** `john-smith@yahoo.com` is looked up, stored and **mailed** as `john@yahoo.com`: a different mailbox. Registration, reset mail and invites for such a user go to the wrong person.
3. **Stored values vs login lookup.** Login looks up the normalised form. Any account stored before the validator existed, or created by a path that skipped it, with dots/tags/hyphen stripping would change, cannot log in and cannot reset. Unknown count; the script measures it.
4. **Agents are not global.** The agent unique index is per tenant, but login and forgot-password call `Agent.findOne({email})` with no tenant. The same address invited by two tenants logs into an arbitrary one, and a reset can hit the wrong tenant's record.
5. **Tenant shadows agent.** Login and reset check tenants first. An invited agent whose address is also some tenant owner's address can never use the agent account.
6. **Invite token trust.** The invite is bound to a normalised address but not to the address the mail went to; fine today, brittle if normalisation changes (a token minted under one rule is matched under another).
7. **No single module**: the rule lives in four route files as a validator call, plus an inline `.toLowerCase()` in admin.

## 3. Risks

- **Squatting.** Anyone can register `victim@x.com` without owning it. The victim's later signup fails ("already exists"); if the victim is invited as an agent by someone else, rule 5 locks them out of that invite. The attacker also receives nothing from reset (mail goes to the victim), but holds the tenant, its billing history and any data the victim later enters.
- **Duplicate accounts.** Today dots/tags collapse inside the validator, so duplicates are prevented for new signups; the exposure is legacy rows (item 3) and any future code that does not go through the validator.
- **Invite and reset mix-ups.** Items 2, 4 and 5 above: mail to the wrong mailbox; login or reset acting on the wrong tenant's agent.
- **Wrong-person mail** for Yahoo hyphen addresses (item 2) is a privacy issue as well as a lockout.

## 4. Proposed design

**One helper, `src/utils/email.js`** (added in this PR, not wired in):
- `storedEmail(raw)`: trim + lower-case. This is what is stored and what mail is sent to. Never altered beyond that, so delivery always reaches what the user typed.
- `canonicalEmail(raw)`: comparison key. Trim, lower-case, and for Gmail/googlemail only: drop dots and `+tag`, googlemail to gmail. Other providers keep dots, tags and hyphens (we cannot prove they are ignored).
- Stored vs compared: add `emailKey` (canonical) to Tenant and Agent, with a unique index (Tenant: global; Agent: `{tenantId, emailKey}`). `email` stays the deliverable address.

**Verification at signup**
- Add `emailVerified` (bool) and `emailVerifiedAt` to Tenant and Agent.
- Register creates the tenant unverified, sends a one-time link (new purpose `email_verify`, 24 h, same one-time-token helper used for reset and invite). Login works while unverified (no new lockout) but gated actions need verification: sending the first widget reply by email, inviting agents, buying credits/plans.
- A password reset completing counts as proof of ownership (they received the mail): set `emailVerified = true`.
- Accepting an invite sets the agent verified (they used the mailed token).
- Squatter protection: an **unverified** tenant holding an address does not block the real owner. If a signup arrives for a key held by an unverified tenant older than N days with no activity, the new signup takes over after verification (the unverified row is deactivated, not deleted). Verified rows are never displaced.

**Lookups**
- Login and forgot-password by `emailKey`. Tenant first as today; then agents **only if exactly one** active agent matches. If several, require a tenant hint (subdomain or tenant slug from the app) rather than guessing. Until the app can send one, return the same generic "invalid" and send the reset to none.
- Admin search uses the same helper.

**Existing users, nobody locked out**
- Backfill `emailKey` from the stored email; set `emailVerified = false` for everyone. No login is blocked by an unverified flag. A banner asks for verification; the gated actions list above is the only consequence.
- Stored emails that the validator would have rewritten (item 3) are the lockout cases. Fix by looking up on `emailKey` OR the raw stored value during the transition, then clean up.
- Collisions on `emailKey` between existing tenants: do not merge automatically. List for Kevin; keep both, give the later one a `emailKey` suffix flagged for support.

**Invited agents**
- Invite stores the address and a one-time token mailed to it, so accepting is itself ownership proof. Keep the token bound to `tenantId` + agent id (not the address string) so later normalisation changes cannot orphan invites.
- Block inviting an address that is a verified tenant owner elsewhere, or tell the inviter that person must use a different address (resolves item 5 until a tenant picker exists).

## 5. Migration plan

1. Kevin runs `scripts/measure-email-collisions.js` (read-only; prints counts and masked samples). Decide from the numbers.
2. Ship additive schema: `emailKey`, `emailVerified`, `emailVerifiedAt`, no unique index yet. Backfill script, dry-run by default, `--apply` run by Kevin.
3. Ship verification email and soft gates. Lookups switched to `emailKey` with raw-email fallback.
4. After collisions are resolved, create the unique indexes and drop the fallback.
5. Replace the four `.normalizeEmail()` calls with `storedEmail` (a behaviour change for Yahoo, Outlook, iCloud and Yandex users, covered by the measurement).

Each step is independently deployable; there is no staging, so each ships behind its own PR and is checked with the script before the next.

## 6. Why the helper is not wired in here

Replacing the validator's normalisation changes what login looks up for Yahoo, Outlook, iCloud and Yandex addresses (and any legacy row). I cannot prove from the repo that no such account exists, and production data is off limits. So this PR adds the helper and tests and wires in nothing. `legacyNormalize` in the helper reproduces today's validator so the script and tests can diff the two.

## 7. Decisions for Kevin

1. **Gmail-only canonical rule vs today's wider rule.** Recommend Gmail-only (fixes the Yahoo hyphen mail misdirection). Costs: Outlook/iCloud `+tag` duplicates become possible. Accept, or add those two back (they are safe, unlike Yahoo).
2. **Block login until verified?** Recommend no: soft gate (invite, billing, outbound mail) so no existing user is locked out.
3. **Unverified-squatter takeover rule.** Recommend: unverified and no activity for 7 days can be displaced by a verified signup. Alternative: never displace; support handles disputes.
4. **Collisions between existing tenants.** Recommend keep both, list for manual resolution, no auto-merge. Needs the script numbers first.
5. **Agents on several tenants.** Recommend one global agent identity is out of scope; require a tenant hint at login when ambiguous. Alternative: forbid the same address as agent in two tenants.
6. **Do the dormant/unverified accounts get purged?** Recommend no purge now; revisit after 90 days of data.
7. **Verification mail provider/template** (reuse `email.service`; new template text and link host). Needs your copy and portal URL.
8. **Wiring order:** merge this PR first (helper, tests, script), run the script, then I wire step 2 onward.

## 8. What shipped (decisions applied)

Production measurement (2026-12-26): 16 tenants, 25 agents, every measure zero, so no data migration was needed beyond adding fields.

| Decision | Implemented as |
|---|---|
| 1. Gmail-only canonical rule | `src/utils/email.js`. `canonicalEmail` collapses Gmail dots, `+tags` and googlemail only. The four `.normalizeEmail()` calls are replaced by trim + lower-case (`storedEmail`) as a sanitiser that runs BEFORE `isEmail()`. Outlook/iCloud `+tag` and Yahoo `-tag` are no longer stripped (a Yahoo `john-smith` can no longer reach `john`). `emailFilter(raw)` is the one lookup used by register, login, forgot-password, invite, accept-invite and admin tenant search: it matches the typed address, `emailKey`, the canonical key and any dotted/tagged/googlemail Gmail spelling, so rows stored under older rules still match. It deliberately does not match the old validator form. |
| 2. Soft gate | Login is never blocked. `EMAIL_VERIFICATION_GATE` (default off, accepts `true/1/on/yes`) only blocks, with `403 {code:"EMAIL_NOT_VERIFIED"}`: inviting agents, `POST /billing/checkout`, `POST /billing/ai-credits/checkout`. It also silences chat notification mail (new-conversation, AI hand-back, assignment, visitor report) for an unverified tenant. The tenant owner's flag decides for the whole workspace. Not gated: password reset mail, invite mail itself (blocked at the invite step), plan-expiry and AI-credit notices (they go to the account owner's own address and relate to money they already paid). |
| 3. 7-day displacement | A signup for an address held by an unverified, stale tenant is answered `202 {confirmationRequired:true}` and creates nothing. A `PendingSignup` (bcrypt hash of the password, hash of the token, 48 h TTL) is mailed a confirm link. Only when that link is clicked is the holder re-checked and, if still stale, deactivated (not deleted: `isActive:false`, `emailKey` removed, `email` rewritten to `displaced-<id>@displaced.invalid`, original kept in `displacedFromEmail`, agents suspended, sessions invalidated) and the new verified account created. Stale means: unverified, created over 7 days ago, no password login in 7 days (`lastLoginAt`), free plan with no expiry, no properties, no conversations, no payments, no non-owner agents. Verified accounts are never displaced. |
| 4, 5. Collisions and multi-tenant agents | Moot today (all zero) but enforced: partial unique index `emailKey` (global) on tenants and `{tenantId, emailKey}` on agents. Login and forgot-password look agents up without the owner copy; if more than one workspace matches, they return `400` asking for `tenantId` rather than guessing. `loginAs: "agent"` (and `tenantId`) selects the agent account when the address is also a tenant owner's; a failed owner-password login tells the person an agent sign-in exists. The mobile app needs to send `tenantId`/`loginAs` when it sees that message. |
| 6. No purge | Nothing is deleted anywhere. |
| Link host | `https://chatflow.helplygh.online/api/v1/auth/verify-email?token=...` (`EMAIL_VERIFY_BASE_URL` overrides, used by nothing in production). The API serves a plain HTML result page. |

Verification mechanics: token is 32 random bytes, only its SHA-256 is stored (`emailVerifyTokenHash`), 48 h expiry, single use, a newer link replaces an older one. `POST /api/v1/auth/resend-verification` (signed in) has a 60 s per-account cooldown plus a 10/hour per-IP limiter. A completed password reset and an accepted invite also set `emailVerified`. The link is a GET that verifies directly: a mail scanner that opens it will confirm the address (the mailbox still received it), and the human then sees "already used" with advice to request a new link only if the account is still unverified.

Email text (subject `Confirm your email for ChatFlow`):

> Hi {name}, welcome to ChatFlow. Please confirm this is your email address so you can invite teammates, manage billing and receive chat notifications.
> [Confirm my email]
> This link works for 48 hours. If you did not create a ChatFlow account, ignore this email: without confirmation, nobody can use your address for these.
> The ChatFlow team

The plain-text alternative carries the same words with the link on a `Confirm my email: <url>` line.

## 9. Rollout for Kevin (in this order)

1. The code is already deployed with the gate OFF: nothing changes for existing customers. New signups now get `emailKey`, `emailVerified:false` and the confirmation mail.
2. Dry run: `node scripts/backfill-email-keys.js` (reads `MONGO_URI`, prints masked counts, writes nothing). Expect `wouldSet` 16 tenants and 25 agents and `skippedCollisions: 0`.
3. Apply: `node scripts/backfill-email-keys.js --apply`. Sets `emailKey` and `emailVerified:false` only on rows that lack them; idempotent; skips (and counts) anything that would collide.
4. Optionally mail existing owners a confirmation (they can sign in and call `POST /api/v1/auth/resend-verification`; there is no bulk mail script on purpose).
5. When owners you care about have confirmed, set `EMAIL_VERIFICATION_GATE=true` on the Render service. Rollback is unsetting it; nothing else depends on it.

Unverified legacy accounts stay fully usable until step 5. After step 5 they can log in but cannot invite, check out, or send chat notification mail until they confirm.

Not built (out of scope): change-email, a bulk "please confirm" mailer, agent-side tenant picker in the mobile app.

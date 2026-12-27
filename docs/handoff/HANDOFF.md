# Chatflow: handoff to the orchestrator

Written 2026-12-14 from Kevin's Mac; sections 4 to 7 and 10 refreshed 2026-12-27 (current state is in `core/PROGRESS.md`, top block). Start here. Tags: **[V]** verified from git on 2026-12-14 (remote state is "as of last fetch": `api` fetched 2026-12-14 06:12 UTC, `tenant` fetched 2026-12-10 06:23 UTC), **[D]** from a doc (date given), **[?]** stale or unverified.

---

## 1. The project in one paragraph

Chatflow is Kevin's live-chat product: a website visitor chats through an embeddable widget, and the business's agents answer from a Flutter app. Businesses are "tenants" with one or more "properties" (websites). It has a Free plan and a Pro plan; Pro adds domain restriction, operating hours, auto-response, attachments, widget branding and the AI auto-reply (a Gemini model that answers from the property's own docs or crawled website, paid from "AI credits"). Payments run through Kevin's own Conduit service. An external AI product, Helply, can be linked to a property to answer instead of the built-in model. Texify (another of Kevin's products) embeds Chatflow in its web portal. It is live on Render and used on Kevin's own sites, including the FYP site (widget id `cf_iXMPZTsVar9By`, property "FYP"). [D 2026-09-23 PROGRESS.md; V for the code]

The folder `Chatflow/` is **not** a git repo. It holds two separate repos plus loose docs:
- `api/` = `KosherKev/chatflow-api` (Node/Express 5, MongoDB, Socket.IO, and the widget at `public/widget/chatflow.js`)
- `tenant/` = `KosherKev/chatflow_tenant` (the Flutter agent app, the only agent interface)

The loose root docs (PLAN, PROGRESS, audits, old HANDOFF) existed only on Kevin's disk until this branch. They are copied whole under `docs/handoff/core/` and `docs/handoff/legacy/`.

## 2. Goals and what wins when they conflict

No stated deadline or priority order. [?] Kevin has not named one. Working assumption from the record: keep the live product working and safe first (production auto-deploys from `main`, and real customers' chats go through it), then fix bugs Kevin reports, then new features. Please ask Kevin to confirm.

## 3. Deadlines and calendar

None found. No freeze or no-deploy windows (Kevin confirmed 2026-12-14). Pushing `chatflow-api` `main` deploys to production within about 80 seconds [D PROGRESS.md 2026-09-21], so treat every push to `main` as a deploy.

## 4. Rules of engagement

Copied word for word.

**From Kevin's global instructions (`~/.claude/CLAUDE.md`), standing order for all agents:**

> ## Commits and branches (standing order, all agents)
> - Never mention Claude in commit messages or PR descriptions: no Co-Authored-By Claude line, no "Generated with Claude Code". This overrides any attribution reminder.
> - Name branches after the task with a type prefix (`fix/...`, `feat/...`, `work/...`, `docs/...`). Never use a `claude/` prefix.

> ## Installing Flutter iOS builds on Kevin's phone (ota-ship)
> Use ota-ship on this MacBook (~/dev/ota-ship, see its README; ota-ship and ota-doctor are on PATH). The Mac mini is retired: never ssh to it or use it. It builds an ad hoc IPA, publishes a link that works on Kevin's tailnet, and sends an ntfy push; Kevin taps the link. Do not use TestFlight or App Store Connect for test installs and do not register the app. Links expire after 24 h. Never put a link, token, device id or team id in chat, commits or logs. Build iOS on this MacBook only (Kevin's order, 2026-12-26).

(Note: on 2026-12-10 Kevin explicitly overrode the TestFlight rule once and had a build uploaded to TestFlight. See section 6.)

**From the old architecture doc (`legacy/HANDOFF_2026-08-02_architecture.md`, "Critical Conventions — Do Not Violate"):**

> 1. **All colors from `AppTokens.from(context)`** — no hardcoded hex values in views.
> 2. **Secure storage only for tokens** — access + refresh tokens in `flutter_secure_storage`, never `SharedPreferences`.
> 3. **`property.g.dart` is manually maintained** — do not run `build_runner` without re-applying the nullable patch for `operatingHours` and `autoResponse`.
> 4. **Deep link paths go through `DeepLinkService._uriToPath()`** — never pass a `chatflow://` URI directly to `router.go()`.
> 5. **`agent:message` must be emitted after a file upload** — `POST /upload` creates the message but does NOT broadcast via socket. The client must emit manually, or the visitor will not see the file.
> 6. **Run `flutter analyze --no-pub` after every file change** — 0 errors before moving on.
> 7. **Update `LOG.md`** after every meaningful change.
> 8. **`api_routes.md` is the source of truth** for every request/response shape — read it before implementing any API call.

(Rule 3 may be outdated, see section 9. Rule 7: `tenant/LOG.md` was last touched 2026-05-14 and has not been kept up.)

**From the project record (PROGRESS.md):** "Any future session should read `AUDIT_2026-09-21.md` in full before starting Pass 2. It has exact file/line references for every finding — don't re-derive them from scratch."

**From the Helply planning session's request of 2026-12-12 (not a doc, but a live instruction to builders):** branch from current `main`, do **not** push `main` (it auto-deploys), report the branch and test results, and Kevin approves the push.

**Workflow since 2026-12-26:** no pull requests; if the full test suite passes, merge into `main`, push, and delete the branch online. A docs-only push still redeploys, so run the tests first.

**Who does what (older arrangement; see the workflow line above):** Kevin merges, deploys and runs production data changes. [D Kevin's stated arrangement, 2026-12-14] Exception on record: on 2026-12-10 a Claude Code session ran a one-off update on the production database with Kevin's explicit yes (section 6).

## 5. System map

| Thing | Where | Notes |
|---|---|---|
| API repo | `KosherKev/chatflow-api`, `origin` https://github.com/KosherKev/chatflow-api.git, default branch `main` | Push to `main` auto-deploys to Render. [D PROGRESS.md; V that origin/HEAD is not set locally] |
| App repo | `KosherKev/chatflow_tenant`, `origin` https://github.com/KosherKev/chatflow_tenant.git, default branch `main` | Flutter. Not auto-deployed; shipped as iOS builds. |
| Production API | https://chatflow.helplygh.online | Serves the REST API, Socket.IO and the widget script `/widget/chatflow.js`. [D legacy HANDOFF] |
| Database | MongoDB Atlas, database `chatflow` | Production. `api/.env` points at it, so any script run from `api/` hits production. [V] |
| Widget embed | `<script src="https://chatflow.helplygh.online/widget/chatflow.js">` with `ChatFlowConfig` | FYP embeds it through its own wrapper `ChatWidget.tsx` in `fyp-management-system`. |
| iOS builds | MacBook: `~/dev/ota-ship` for over-the-air installs; App Store Connect API key in `~/.ota-ship/asc.env` | Mac mini retired; build iOS on the MacBook only. |
| Related repos (not part of this handoff) | Helply (`~/Documents/GitHub/helply`, AI product linked per property), Texify (`~/Documents/GitHub/Texify`, web portal that embeds Chatflow), `central-logging-service` (LogPulse), `bevin-core` (shared `@bevingh/*` packages), Conduit (payments) | Helply docs about Chatflow: `helply/docs/CHATFLOW_INTEGRATION.md` and `CHATFLOW_RECON.md`. Not copied here. |

Environments: production only. There is no staging. Tests use an in-memory MongoDB and fake Conduit, Gemini, Helply and inlet servers (`api/tests/helpers/`).

## 6. Current state

**Live now (merged to `origin/main`)**
- API `main` is `7d9978f` (2026-12-26) as of 2026-12-27 (was `4210233` on 2026-12-14). [V from `git log origin/main`] Whether Render deployed it was checked only through `/health`.
- App `main` is `e054a83` (2026-12-27). [V, `git log origin/main` of the tenant repo on 2026-12-27]
- Recent API work, all merged [V]: the AI answers a bare "hello" with its own greeting (api `4ad6972`); visitors named "Visitor" are never stored and the inbox shows name, then email, then phone, then "Anonymous visitor" plus a short id (`4a75fb9`, `e210e18`); several allowed domains with wildcards for domain restriction (`9a6d1c0`, Pro; `*.domain` means subdomains only, `myapp-*.vercel.app` matches preview deployments, wildcards over shared suffixes like `*.vercel.app` are rejected); the AI agent as a conversation assignee that answers all messages (assign-to-AI); Helply event forwarding, a replies poller and a "discard only if a person took over" rule (`096cee3` to `4210233`); `metadata.userId` on request logs for signed-in tenants and agents (`0905c43`); `ChatFlow.getVisitorId()` and `onVisitorId` in the widget (`e0de48b`); `robots.txt` that blocks crawlers except the widget script (`d9ea539`, another session's work).
- Recent app work, all merged [V]: full restyle (chat, inbox, settings, profile, agents, properties, billing, AI screens), reply quotes and reactions, idempotent sends, swipe actions in the inbox, assign-to-AI, "now" timestamps, live inbox updates that survive reconnects, visitor `displayName`, and a "More Allowed Domains" editor on the property screen.
- Production data change made 2026-12-10, with Kevin's explicit yes in chat: for the FYP tenant (id ending `…cd51`), the name of 5,088 visitors that was exactly "Visitor" was set to empty. 0 remain. The one-off script is `api/scripts/clear-placeholder-visitor-names.js` (dry run by default). [D this record; the script is in `main`]
- Kevin tested the AI greeting on the live FYP widget on 2026-12-09 (screenshot). It replied with the property's offline welcome text, which read wrong from the AI, so the greeting was changed to its own line ("Hi there! Welcome to <business>. How can I help you today?", `fix/ai-greeting-text`, merged). Not re-tested live since. [D]

**Built but not on Kevin's phone [V/D]**
- Last iOS builds (2026-12-27): build 16 (1.0.3) valid on TestFlight, build 17 ad hoc only (not on TestFlight) (embed snippet fix `42aa716`). The version now comes only from `pubspec.yaml` (`1.0.3+17`, `e054a83`); the hard-coded override in `project.pbxproj` is gone, so bump the build number in `pubspec.yaml`. History: build 13 was sent 2026-12-10 before the inbox commits. [V from tenant git log; TestFlight state read back by the planner session]
- TestFlight uploads use the saved API key with `xcrun altool` (key location in `~/.ota-ship/asc.env`; do not print its values). Run it from the MacBook; the Mac mini is retired.

**Open known limitations**
- Site indexing now reads `sitemap.xml` (PR #5) and can render JavaScript-only pages through a separate worker (PR #6, #7), only when `RENDER_WORKER_ENABLED=true` with URL and secret set on the API. Live proof 2026-12-26; whether it is enabled on the API now is [?]. See `core/PROGRESS.md`.
- `npm audit`: 49 findings down to 18, 0 critical (PR #10 triage, PR #13 mongoose 9). Remaining: `firebase-admin` major, `nodemon` (dev), `cheerio` chain. [V, rerun 2026-12-27]
- Part C email hardening: live in code; the email-key backfill was applied 2026-12-27 by Kevin (16 tenants, 25 agents, 0 collisions); `EMAIL_VERIFICATION_GATE` is still off and is Kevin's call. See `core/PROGRESS.md`.
- Visitors and the widget: the widget reads `localStorage` keys `cf_vid_/cf_vt_/cf_cid_<widgetId>`. A host wrapper that deletes `cf_vt_` makes the visitor a new person, because since the 2026-09 security pass a visitor id alone no longer resumes a session. [V]
- (Closed 2026-12-26) Texify "Sign in with ChatFlow" account linking no longer exists; the endpoints were removed in PR #8.
- Not verified against a real Helply or a real browser: the replies poller, discard rule and typing keep-alive (tested only against a fake Helply). [D PROGRESS.md 2026-12-12]

**Waiting on Kevin**
- Confirm the FYP widget wrapper fix. A prompt was written for the agent in charge of `fyp-management-system` (remove the pre-registration call, stop deleting `cf_vt_` on cleanup, inject once, send no placeholder name when signed out). Whether it was applied is unknown. [?]
- ~~Decide on the Texify "Sign in with ChatFlow" change.~~ Resolved: the Texify sign-in fix has been live since 2026-12-11, and the federation was removed from the API on 2026-12-25 (PR #8). Texify and Chatflow are fully separate. Past abuse of the old route was not checked. [D]
- Render environment settings from 2026-09: `TEXIFY_API_URL`, `INLET_SECRET_KEY`/`INLET_PRODUCT_ID`, Conduit keys and `BILLING_PRICES_PESEWAS`, and that `NOTIFY_COOLDOWN_MS` is not `0`. Status now is unknown. [?]

**Waiting on others:** nothing known. No open pull requests in either repo. [V via `gh`, 2026-12-14]

## 7. The plan

There is no current master plan. The documented plan is stale: `core/PROGRESS.md` "Next Steps" and `core/PLAN.md` describe 2026-09 work (Pass 2 widget and API, Pass 3 payments, AI auto-reply Phases A1 to A7). Those items are built. What is open, in the order I would propose:

1. (Done) Builds 14 to 17 shipped; see section 6.
2. (Done 2026-12-27) `core/PROGRESS.md` refreshed.
3. (Done) `npm audit` triaged and mongoose 9 merged: 18 findings, 0 critical. Part C backfill applied 2026-12-27; only the gate decision is open.
4. Decide on better website indexing (sitemap and JavaScript pages) for single-page-app customers.
5. Later passes in `core/PROGRESS.md` that were never started: in-app notification center, a published integration package, Texify integration beyond account linking.

## 8. Decisions needed

- Kevin: a priority order when goals conflict, and any deadline. (Section 2.)
- Kevin: commit and deploy, or drop, the Texify "Sign in with ChatFlow" disable. (Section 6.)
- Kevin: whether the FYP wrapper fix is done, and who owns it.
- Kevin: whether to add sitemap and JavaScript rendering to the site indexer.
- Kevin: whether builders may run production data scripts. Convention says Kevin runs them; the 2026-12-10 clean-up was run in a session with his yes.

## 9. Contradictions

1. `core/PROGRESS.md` (2026-12-12 entries) says the branches `feat/log-metadata-userid` and `feat/helply-replies-poller` are "not pushed". Git shows both are in `origin/main` (`0905c43`, `4210233`). [V]
2. `core/PROGRESS.md` Status Snapshot says "173/173 passing", tenant last commit `95372e2` and "Pass 2 in progress" (all 2026-09-21). Latest runs: 324/324 passing on 2026-12-10, and tenant HEAD is `f3d4b91`. [V/D]
3. `legacy/HANDOFF_2026-08-02_architecture.md` is called the architecture reference by `PROGRESS.md`, but it predates AI auto-reply, billing, Helply, AI-as-assignee, multi-conversation widget and more. Treat its section 7 (Current State) as history. Its data models and route tables are partly out of date; `core/api_routes.md` (2026-12-12) is newer.
4. `tenant/pubspec.yaml` says version `1.0.0+1`; the Xcode project hard-codes `1.0.3` build `13` and wins in the built IPA. [V]
5. Convention 3 says `property.g.dart` needs a manual nullable patch. On 2026-12-10 `build_runner` regenerated it and the diff only added `allowedDomains`; the nullable handling for `operatingHours` and `autoResponse` was kept (the model sets `@JsonKey(defaultValue: null)`). So the rule looked outdated. Kevin decided on 2026-12-26 to retire it: no manual patch is needed. [V]
6. `helply/docs/CHATFLOW_RECON.md` (2026-12-11) says "ChatFlow has no web dashboard"; `core/PROGRESS.md` 2026-09-23 says the Texify portal became a Chatflow web dashboard. Both can be true (the portal is Texify's, not Chatflow's), but the two docs read differently.
7. `legacy/HANDOFF.md` and `core/PLAN.md` live at the project root, which is not in either repo. Until this branch they had no backup.
8. The tenant remote state here is from a fetch on 2026-12-10; the API remote is from 2026-12-14. Anything merged to `chatflow_tenant` after 2026-12-10 is not reflected. [?]

## 10. Git appendix

**api** (`KosherKev/chatflow-api`): current branch `main`; HEAD `4210233` 2026-12-12T16:40:36Z "test(helply): replies poller, discard rule and typing keep-alive; document in api_routes"; ahead 0, behind 0; uncommitted files 0; tags none; branches not merged into `origin/main`: none; `origin/HEAD` is not set locally. Last 15 on `origin/main`:

```
4210233 2026-12-12 test(helply): replies poller, discard rule and typing keep-alive; document in api_routes
80a0ffe 2026-12-12 feat(helply): poll replies written in Helply and show them to the visitor
edcbacb 2026-12-12 fix(ai): keep the typing bar alive while the AI works; discard a reply only when a person took over
0905c43 2026-12-12 feat(telemetry): add metadata.userId to request logs for signed-in tenants and agents
c9a5317 2026-12-12 Guard assign-to-AI against a conversation that vanished mid-request
e0de48b 2026-12-11 feat(widget): ChatFlow.getVisitorId() and onVisitorId for the identity token's vid
a0d0059 2026-12-11 feat: tell Helply about every human takeover and close
096cee3 2026-12-11 fix: parse Helply error codes; send each conversation's events in order
9a6d1c0 2026-12-10 feat: allow several domains, including wildcards, in domain restriction
d9ea539 2026-12-10 Serve robots.txt: block crawlers except the embedded widget script
2072e56 2026-12-10 fix: GET conversation returns the last-message preview
e210e18 2026-12-10 Merge pull request #3 from KosherKev/feat/visitor-identity-label
4a75fb9 2026-12-09 feat: never store the "Visitor" placeholder; label anonymous visitors in the inbox
4ad6972 2026-12-09 Merge branch 'fix/ai-greeting-text'
c7c6f06 2026-12-09 fix(widget): restore closed state on reload, fix broken attachments; add reply quotes, reactions, upload progress
```

**tenant** (`KosherKev/chatflow_tenant`): current branch `main`; HEAD `f3d4b91` 2026-12-10T06:26:49Z "feat: edit a list of allowed domains, including wildcards"; ahead 0, behind 0; uncommitted files 0 (after a lockfile change was discarded); tags none; unmerged branches none; last fetch 2026-12-10. Last 15 on `origin/main`:

```
f3d4b91 2026-12-10 feat: edit a list of allowed domains, including wildcards
2a6f0a6 2026-12-10 feat(inbox): show "now" for new messages and keep time labels current
5e5b915 2026-12-10 fix(inbox): live updates survive reconnects; assigning keeps the row preview
67658ba 2026-12-10 Merge pull request #3 from KosherKev/chore/ios-build-13
8dd317e 2026-12-10 chore(ios): bump build number to 13
1281be9 2026-12-10 Merge pull request #2 from KosherKev/feat/visitor-display-name
a0d7d66 2026-12-09 feat: show an anonymous-visitor label instead of the bare word Visitor
359f9bf 2026-12-09 Merge pull request #1 from KosherKev/chore/ios-build-12
ad6b2dd 2026-12-09 chore(ios): bump build number to 12 for TestFlight
c9eb931 2026-12-09 feat: assign to AI agent, Assign swipe action beside Close, hide pending agents from assign sheet
fac9077 2026-12-09 feat(chat): reply quotes, reactions, idempotent sends, translucent floating header/input
0929236 2026-12-09 fix(tenant): chat returns to Inbox after close+reopen; refreshable empty lists; keep scroll position when loading older messages; theme-wide softer inputs/buttons/cards
2cda204 2026-12-09 style(tenant): restyle dashboard, AI, billing and auth screens
49e6888 2026-12-09 style(tenant): restyle profile, agents, agent detail, properties, property detail and sub-screens
714dd3f 2026-12-09 style(tenant): restyle settings page (profile card, icon-tile rows, flat logout); drop dead legal rows; fix initials regex
```

**Deploy triggers:** push to `chatflow-api` `main` auto-deploys to Render (about 80 seconds). [D PROGRESS.md] `chatflow_tenant` has no deploy trigger; iOS builds are made by hand on the MacBook (the Mac mini is retired) and shipped with `ota-ship` or `altool`. Author rule: no Claude attribution in commits or PRs (section 4).

## 11. Doc index

Copied whole and unchanged into `docs/handoff/` (core docs). No secrets were found; three lines were checked and are examples (an invite-request sample password, a `token:` variable in a code sample, a deep-link template) in `api_routes.md` and `tenant/CONTEXT.md`.

| Path in this folder | Original | Size | Modified | What it is |
|---|---|---|---|---|
| `core/PLAN.md` | `Chatflow/PLAN.md` | 33,347 B | 2026-02-26 | Original build plan and product scope. |
| `core/PROGRESS.md` | `Chatflow/PROGRESS.md` | 140,811 B | 2026-12-12 | Cross-repo status, decisions log, known limitations and a long changelog. Header is stale (see section 9). |
| `core/AUDIT_2026-09-21.md` | `Chatflow/AUDIT_2026-09-21.md` | 39,474 B | 2026-09-21 | Full-system audit F-01 to F-22 with file and line references and the Pass 2 build order. |
| `core/AI_AUTOREPLY_PLAN.md` | `Chatflow/AI_AUTOREPLY_PLAN.md` | 10,988 B | 2026-09-21 | Spec and locked decisions for the AI auto-reply. |
| `core/PAYMENTS_PLAN.md` | `Chatflow/PAYMENTS_PLAN.md` | 14,031 B | 2026-09-21 | Payments design (Conduit, plans, credits, entitlement). |
| `core/FEATURES_AUDIT.md` | `Chatflow/FEATURES_AUDIT.md` | 7,085 B | 2026-12-08 | Feature-completeness audit of the app against Kevin's framework. |
| `core/api_routes.md` | `Chatflow/api/api_routes.md` | 74,793 B | 2026-12-12 | Source of truth for every request and response shape, socket events included. |
| `legacy/HANDOFF_2026-08-02_architecture.md` | `Chatflow/HANDOFF.md` | 32,296 B | 2026-08-02 | Older architecture reference and the "Critical Conventions". Partly out of date. |

Summarised here only (not copied):

| Original | Size | Modified | Summary |
|---|---|---|---|
| `tenant/CONTEXT.md` | 13,977 B | 2026-04-26 | Flutter app context: structure, routing, deep link template. Early; app has since been restyled. |
| `tenant/PHASES.md` | 14,405 B | 2026-05-13 | The app's original phased build plan, all phases done. |
| `tenant/LOG.md` | 45,897 B | 2026-05-14 | App changelog through May; not updated since (rule 7 not followed). |
| `tenant/docs/api_reference.md` | 11,793 B | 2026-03-03 | App-side API notes; `core/api_routes.md` supersedes it. |
| `tenant/docs/features.md` | 11,054 B | 2026-03-03 | App feature list. |
| `tenant/docs/code_quality_plan.md` | 5,729 B | 2026-03-03 | Code quality plan for the app. |
| `tenant/README.md` | 558 B | 2026-02-25 | Stub. |
| `FLAKE_CAPTURE_ai-reply_2026-09-21.log`, `FLAKE_CAPTURE_messaging-security_2026-09-21.log`, `FLAKE_CAPTURE_visitor-flood_2026-09-22.log` | 8.5 KB, 3.7 KB, 11.5 KB | 2026-09-21/22 | Captured output of a test flake in three suites (account registration returning non-201 under load). Diagnostic only. |
| `chatflow_userflow.pdf` | 316,962 B | 2026-02-25 | A user-flow document (PDF), not read or summarised. [?] |
| `chatflow_icon.png` | 2,986,291 B | 2026-05-14 | App icon image. |

Not in this repo but relevant: `helply/docs/CHATFLOW_INTEGRATION.md` (the contract Chatflow calls), `helply/docs/CHATFLOW_RECON.md` (2026-12-11 read-only review of Chatflow's side), and Texify's `AUDIT_*.md`.

## 12. Session record behind this handoff

Five Claude Code sessions touched Chatflow work: "Chatlfow Web and Backend" (API and widget, TestFlight, domain restriction), "Chatflow Mobile" (the Flutter app redesign and inbox fixes), "ChatFlow: takeover events + visitor id for Helply" (Helply delivery, log `userId`), "ChatFlow: fact-finding for Helply integration" (read-only recon), and "ChatFlow changes finder for Texify" (the Texify-side sign-in fix). Their conclusions are folded into sections 6 to 9.

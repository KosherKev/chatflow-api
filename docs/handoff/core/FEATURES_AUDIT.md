# ChatFlow tenant app — Feature-completeness + mobile-pattern audit

Date: 2026-12-08. Method: `FEATURE_COMPLETENESS_AUDIT.md` (lenses, archetypes) and `MOBILE_DESIGN_PATTERNS.md` (part I catalogue).
Evidence: read in full `conversation_list_provider.dart`, `chat_provider.dart`, `socket_service.dart`, `app_badge_service.dart`, the AI reply code on the API, the conversation/message/agent routes; grep-level counts across `tenant/lib`. Not yet read line by line: most screens under `views/`. Items marked (?) are inferred from grep and need confirming on a device.

## 1. Frame
Multi-tenant live-chat SaaS (comms platform + B2B SaaS + AI-native). Actors: owner, admin, agent, visitor (widget), system/AI.
Invariants: no cross-tenant reads; a visitor message is never silently lost; an AI credit is never lost without an answer; an agent never sees a stale "unread" that makes them miss a customer.
Bar: MVP with real users. S0/S1 = block wider rollout.

## 2. Findings

| ID | Feature | Gap | Lens | Sev | Smallest fix |
|---|---|---|---|---|---|
| A-01 | Inbox / unread badges | Pending/open/closed counts come from 3 API calls (`limit=1`, read `total`) with a 30 s cooldown. Socket events adjust counts only for conversations present in a loaded page, so counts drift and snap back on the next fetch. | 12, 3 | S1 | Derive counts locally from a local store; use the server only to reconcile (on reconnect, on a timer). |
| A-02 | App-icon badge | Opening a chat calls `getBadgeCount` and waits on it before syncing the badge. | 12 | S2 | Compute `sum(unreadByAgent)` locally; sync badge immediately; reconcile later. |
| A-03 | Close / reopen | `closeConversation` then a second `getConversation` before the UI changes (two serial calls); no optimistic state, no rollback. | 2, 5, 12 | S1 | Flip status locally at once, send the call, roll back with a snackbar on failure. |
| A-04 | Send message | UI waits for the REST reply (`isSending`); no pending/failed bubble, no retry on a failed send. | 2, 5 | S0/S1 | Optimistic bubble with `sending` → `sent` → `failed (tap to retry)`, client id for dedupe (the socket already carries `clientId` on the visitor side). |
| A-05 | Offline / cold start | Conversations and messages live only in memory. Cold start = spinners until the API answers; no "last updated" state; no offline reading. | 2, 12 | S1 | Local DB (drift or isar) for conversations + last 50 messages per chat; show cache first, refresh behind it. |
| A-06 | Socket updates | `conversation:updated` with a partial payload triggers an extra `getConversation` per event; chat screen reconciles every 10 messages or on reconnect only. | 12 | S2 | Make the server always send the full conversation; add `badge:updated` {pending, open, unread} to the tenant room; on reconnect ask for "changed since" instead of reloading. |
| A-07 | Unread when conversation is off-page | `_handleNewMessage` in the list ignores messages for conversations not in a loaded bucket, so total unread and counts miss them until the next fetch. | 3 | S1 | Local store holds every conversation seen; unknown conversation id → fetch once and insert. |
| A-08 | Message actions | Beyond send/read: no delete or edit own message, no copy/forward/reply-to, no star/pin, no canned replies (?), no internal notes (?). | 1 | S2 | Canned replies and internal notes first; they matter most for support. |
| A-09 | Conversation actions | API has close/reopen/assign only (routes). No snooze, tags/labels, mark-unread, block/spam visitor, merge, transfer with note. | 1 | S2 | Mark-unread + tags + block visitor. |
| A-10 | Visitor context | Chat screen shows name and online; no visitor panel (page, browser, history, previous chats) (?). | 1, 9 | S2 | Bottom sheet with visitor metadata and past conversations. |
| A-11 | Message delivery state | Ticks exist (`done` / `done_all` from `isRead`); no failed state; no "AI replied" vs human distinction beyond `isAi` (?). | 2 | S2 | Clear AI badge on messages; failed state from A-04. |
| A-12 | AI replies | When the model fails (402, 404, 400) the visitor gets the static auto-response and nothing tells the owner. Found today: AI was off for ~2.5 months (flag off) with no signal. | 5, 8, 13 | S0 | Alert the owner when AI fails N times (inlet alert exists); show AI status + credits on the property screen; fall back to the AI fallback message and mark the chat pending. |
| A-13 | Notifications | Per-category preferences, quiet hours, mute per conversation not seen (?). | II-G | S2 | Per-conversation mute + quiet hours. |
| A-14 | Accessibility | `Semantics` in 3 files, `disableAnimations` in 1; no `TextScaler` handling anywhere; Dynamic Type layout never tested. | 11 | S2 | Test at largest font scale; fix overflow in rows/tabs. |
| A-15 | Security | No biometric lock / re-lock on background, no privacy screen in the task switcher (?). | 10 | S2 | `local_auth` gate + blur on `inactive`. |
| A-16 | Audit / admin | No audit trail of who closed, reassigned or removed an agent shown in the app (inlet audit exists server-side). | 8 | S3 | Conversation activity timeline ("closed by X"). |
| A-17 | Data lifecycle | Account deletion route exists; no per-tenant export of conversations. | II-N | S3 | CSV/JSON export job. |

## 3. Mobile-pattern gaps (part I of the patterns doc)
- **Present (good):** swipe `Dismissible` (3 files), haptics (8 files), shimmer skeletons (6), bottom sheets (8), pull-to-refresh (4), staggered `flutter_animate` (9), dark/light themes, empty states (7).
- **Missing or thin:**
  - Optimistic local echo (2.6) — see A-03/A-04.
  - Shared-element transition list → chat (3.1) — `Hero` appears in 1 file.
  - Number tweening on badges (3.3).
  - Deep links exist (`deep_link_service`); widgets, App Intents, Live Activities (5.1–5.4) do not. An "unread count" home-screen widget is the best fit (5.1).
  - Share sheet (5.5), biometrics + re-lock + privacy screen (6.1–6.4).
  - Keyboard accessory / quick replies (2.2) — canned replies would be the chat equivalent.
  - Dynamic Type (8.4) untested.
  - Reduce Transparency / Increase Contrast not honoured (8.2).

## 4. Top actions
1. A-12 AI failure visibility (S0): alert + status + proper fallback. We just lost months to a silent flag.
2. A-04 optimistic send with failed/retry (S0/S1).
3. A-05 + A-01 + A-02 + A-07 local store and local badge derivation (one piece of work).
4. A-03 optimistic close/reopen.
5. A-06 socket: full payloads and `badge:updated`.
6. A-08 canned replies and internal notes.
7. A-10 visitor panel.
8. A-14 Dynamic Type pass.
9. A-15 re-lock + privacy screen.
10. Home-screen unread widget.

## 5. Confirm intent
- No web dashboard by design (HANDOFF.md says the mobile app is the only agent interface) — so the app also carries admin work; confirm that is intended.
- Tags, snooze, merge, block: confirm whether they are out of scope for now.

## 6. WhatsApp-style comparison
Not done. Needs real screenshots (inbox, chat, empty states) of WhatsApp and of this app on a device; the findings above are code-level only.

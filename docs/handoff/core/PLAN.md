# ChatFlow Flutter Mobile App — Development Plan

> **For Trae (AI IDE) — Read this entire file before writing a single line of code.**
> This is the authoritative source of truth. Do not improvise, skip steps, or combine phases.
> Every phase must be completed and verified before the next begins.

---

## DEVELOPER CONSTITUTION — READ FIRST, ALWAYS

These rules govern every decision made in this project. Violating them introduces tech debt that compounds. Follow them without exception.

### The Golden Rules

1. **One phase at a time.** Complete, test, and confirm each phase before starting the next. Do not look ahead and start "a bit of the next phase" because it seems convenient.

2. **No placeholder code.** Every screen you build must connect to the real API. No hardcoded lists. No `TODO: replace with real data`. No mock responses. If the API isn't available, wait and ask.

3. **Follow the UI design document exactly.** Colors, typography, spacing, component behaviour — all defined in `app_ui_design.md`. Do not substitute. Do not "improve" without explicit instruction.

4. **Follow the user flow document exactly.** Every step in `chatflow_userflow.pdf` is intentional. The flow for token storage, socket lifecycle, visitor identity, reconnection — all of it is specified. Build what is specified.

5. **Consistent patterns everywhere.** If a widget is built one way in screen A, it is built the same way in screen B. Create shared components, not duplicates. One `ApiService`, one `SocketService`, one `AuthProvider` — not multiple.

6. **Error states are first-class citizens.** Every API call has three states: loading, success, and error. Build all three before moving on. An unhandled error is an incomplete feature.

7. **Name things precisely.** Follow the naming conventions in the API: `isOnline` not `online`, `unreadByAgent` not `unread`, `userType` not `type`. Variable names in the app must mirror the API field names.

8. **Secure storage only.** Access tokens and refresh tokens go in `flutter_secure_storage`. Never in `SharedPreferences`. Never in memory only. Never in a global variable.

9. **Ask before assuming.** If a requirement is ambiguous, stop and ask. Do not guess. Do not pick the easier option. A wrong assumption in Phase 1 breaks Phase 6.

10. **The API is the contract.** The `api_routes.md` file is the source of truth for every request shape, response shape, and error code. Read it before implementing any feature.

---

## Project Overview

**App Name:** ChatFlow Mobile  
**Platform:** Flutter (iOS + Android)  
**API Base:** `https://your-api.chatflow.app/api/v1`  
**Architecture:** Clean Architecture — Feature-first folder structure  
**State Management:** Riverpod  
**Real-time:** Socket.IO via `socket_io_client`  
**Storage:** `flutter_secure_storage` for tokens, `shared_preferences` for non-sensitive prefs

### Who Uses This App

| User Type | Access Level | Entry Point After Login |
|-----------|-------------|------------------------|
| `tenant` (owner) | Full dashboard: settings, properties, agents, analytics, conversations | Owner Dashboard |
| `agent` (admin) | Agents list + all conversations | Conversation Inbox |
| `agent` (agent) | Conversations only | Conversation Inbox |

The `plan` field (`free` / `pro`) gates UI features. The `role` field gates navigation and actions.

---

## Design Token Reference

Pull these into a `theme.dart` file in Phase 0. Every screen uses only these values.

```dart
// Brand
const kIndigo = Color(0xFF6366F1);       // Primary accent — ONE action per screen only

// Text
const kTextPrimary   = Color(0xFF0F172A); // Deep slate
const kTextSecondary = Color(0xFF64748B); // Medium slate
const kTextMuted     = Color(0xFF94A3B8); // Light text

// Backgrounds
const kBgDefault  = Color(0xFFF1F5F9);   // Screen backgrounds
const kBgCard     = Color(0xFFFFFFFF);   // Cards and inputs
const kBgMuted    = Color(0xFFE2E8F0);   // Inactive states

// Status (never used as brand colour)
const kAmber   = Color(0xFFF59E0B);      // Pending
const kGreen   = Color(0xFF10B981);      // Open / active
const kSlate   = Color(0xFF94A3B8);      // Closed
const kRose    = Color(0xFFF43F5E);      // Unread badge / error
const kRoseText = Color(0xFFE11D48);     // Destructive actions

// Typography — Inter, all sizes
const kSize24 = 24.0;  // Screen titles (rare)
const kSize16 = 16.0;  // Primary content
const kSize14 = 14.0;  // Secondary / metadata
const kSize12 = 12.0;  // Badges, chips, labels (minimum)

// Conversation card height
const kCardHeight = 72.0;

// Bubble radius
const kBubbleRadius = 18.0;
const kBubbleNearRadius = 4.0;

// Input bar height
const kInputBarHeight = 56.0;
```

---

## Folder Structure (establish in Phase 0, never deviate)

```
lib/
  core/
    constants/
      api_constants.dart        ← base URL, all endpoint paths
      app_colors.dart           ← all tokens above
      app_text_styles.dart      ← all text styles
    services/
      api_service.dart          ← Dio-based HTTP client with interceptor
      socket_service.dart       ← Socket.IO singleton
      storage_service.dart      ← flutter_secure_storage wrapper
    models/
      user_model.dart
      agent_model.dart
      property_model.dart
      conversation_model.dart
      message_model.dart
    widgets/
      skeleton_loader.dart
      status_chip.dart
      error_banner.dart
      empty_state.dart
      plan_gate_modal.dart
  features/
    auth/
      screens/
      providers/
      widgets/
    dashboard/          ← owner-only
      screens/
      providers/
      widgets/
    properties/         ← owner/admin
      screens/
      providers/
      widgets/
    agents/             ← owner/admin
      screens/
      providers/
      widgets/
    conversations/      ← all roles
      screens/
      providers/
      widgets/
    settings/
      screens/
      providers/
      widgets/
  main.dart
  router.dart           ← GoRouter, all named routes here
```

---

## What the Backend Currently Has (Phases 1–9 Complete)

| Phase | Feature | Status |
|-------|---------|--------|
| 1 | Auth (register, login, refresh, logout, forgot/reset password) | ✅ |
| 2 | Tenant profile + Properties CRUD + embed snippet | ✅ |
| 3 | Agent management + invite flow + accept invite | ✅ |
| 4 | Widget public endpoints (visitor session, config) | ✅ |
| 5 | Socket.IO real-time engine (all events) | ✅ |
| 6 | Conversations REST API + Messages REST API | ✅ |
| 7 | File/image uploads via Cloudinary (Pro only) | ✅ |
| 8 | Email notifications (welcome, invite, reset, new conv, assigned) | ✅ |
| 9 | Embed widget (`chatflow.js`) | ✅ |

The Flutter app needs to consume all of the above. The backend is finished. Do not add or modify backend logic — only build the client.

---

## Development Phases

---

### PHASE 0 — Project Setup & Core Infrastructure
**Estimated effort:** Half a day  
**Goal:** Lay the foundation that every other phase depends on. Get this right.

#### 0.1 — Flutter Project Initialisation
- Create project with `flutter create chatflow_mobile --org app.chatflow`
- Set minimum SDK: Dart 3.x, Flutter 3.x
- Configure `flutter_launcher_icons` and `flutter_native_splash`

#### 0.2 — Dependencies (add to `pubspec.yaml`)
```yaml
dependencies:
  flutter_riverpod: ^2.x
  riverpod_annotation: ^2.x
  go_router: ^13.x
  dio: ^5.x
  socket_io_client: ^2.x
  flutter_secure_storage: ^9.x
  shared_preferences: ^2.x
  google_fonts: ^6.x           # Inter font
  cached_network_image: ^3.x
  shimmer: ^3.x                # Skeleton loaders
  intl: ^0.19.x                # Date formatting
  flutter_svg: ^2.x

dev_dependencies:
  riverpod_generator: ^2.x
  build_runner: ^2.x
  json_serializable: ^6.x
  flutter_lints: ^3.x
```

#### 0.3 — Core Infrastructure (build these before ANY screen)

**`storage_service.dart`** — wraps `flutter_secure_storage`:
- `saveAccessToken(String token)`
- `saveRefreshToken(String token)`
- `getAccessToken() → Future<String?>`
- `getRefreshToken() → Future<String?>`
- `saveUser(Map user)` / `getUser()`
- `clearAll()` — called on logout and refresh failure

**`api_service.dart`** — Dio instance with:
- `baseUrl` from constants
- `Authorization: Bearer <token>` header injected from secure storage on every request
- **401 interceptor**: on 401, call refresh endpoint → on success, retry original request → on failure, call `clearAll()` and navigate to `/login`
- Standard response unwrapper: every response extracts `data` field from `{ status, message, data }`
- Error mapper: maps HTTP errors to typed `AppException` objects

**`socket_service.dart`** — Socket.IO singleton:
- `connect(String token)` — initialises connection, sets `auth: { token }`
- `disconnect()`
- `reconnect()` — used on app foreground
- `emit(String event, dynamic data)`
- `on(String event, Function handler)`
- `off(String event)`
- Reconnection config: `reconnection: true`, max 10 attempts, 2s delay

**`router.dart`** — GoRouter with:
- `/` → redirect to `/login` if not authenticated, else to appropriate dashboard
- `/login`, `/register`, `/forgot-password`, `/reset-password`
- `/accept-invite` — public, reads `?token=` from query params
- `/dashboard` → owner only
- `/conversations` → all authenticated
- `/properties` → owner/admin
- `/agents` → owner/admin
- `/settings`

**`theme.dart`** — `ThemeData` using all design tokens. Inter font applied globally.

#### 0.4 — Auth State Provider
- `AuthProvider` using Riverpod: holds `userType`, `user`, `plan`, `role`
- Persists across app restarts (reads from secure storage on init)
- Drives route guards

#### ✅ Phase 0 Completion Checklist
- [ ] App launches on iOS + Android simulator
- [ ] Dio instance makes a test request to `/health` and returns 200
- [ ] Secure storage saves and retrieves a test token
- [ ] Router navigates between two test screens
- [ ] All design tokens accessible as constants
- [ ] No linter warnings

---

### PHASE 1 — Authentication Screens
**Depends on:** Phase 0  
**Goal:** Full auth flow from registration to logged-in state, matching the UI design spec exactly.

#### Screens to Build

**1a. Register Screen**
- Fields: Full Name, Email, Password
- Validation: inline, not toast — errors appear below each field
- Email error: `"An account with this email already exists"` shown on email field
- On success: save `accessToken`, `refreshToken`, user object → navigate based on `userType`
- Call: `POST /auth/register`

**1b. Login Screen**
- Fields: Email, Password
- `"Forgot password?"` text link (not a button) below password field, slate-600 colour
- On success: extract `userType` + `plan` + `role` → navigate to correct entry point
- Error: `"Incorrect email or password"` — do not say which field is wrong
- Call: `POST /auth/login`

**1c. Forgot Password Screen**
- Single email field
- Always show success message regardless of outcome (anti-enumeration, matches API behaviour)
- Call: `POST /auth/forgot-password`

**1d. Reset Password Screen**
- Extract `?token=` from deep link / URL
- Single password field (min 8 chars)
- On success: show confirmation → navigate to login
- Call: `POST /auth/reset-password`

**1e. Accept Invite Screen**
- Extract `?token=` from deep link / URL
- Parse JWT payload to pre-fill agent name and tenant name (display only, not an input)
- Single password creation field
- Call: `POST /agents/accept-invite`
- On success: navigate to login with success message

#### Auth UI Rules (from design spec)
- White background, logo centred in top third
- No illustrations, no background graphics
- Input fields: bottom-border style, turns indigo on focus
- Error state: border and label turn rose, inline message below field
- Primary button at bottom of screen
- No emojis, no decorations

#### Token Management
- Access token (15-min TTL) → `flutter_secure_storage`
- Refresh token (7-day TTL) → `flutter_secure_storage`
- `tokenVersion` invalidation: if refresh returns 401, `clearAll()` → `/login`

#### ✅ Phase 1 Completion Checklist
- [ ] Register creates a real account and saves tokens
- [ ] Login works for both `tenant` and `agent` userTypes
- [ ] Incorrect credentials shows correct inline error
- [ ] Forgot password shows anti-enumeration message
- [ ] Token refresh works silently — user never sees a re-login prompt during normal use
- [ ] Logout clears all tokens and navigates to `/login`
- [ ] All screens match design spec (colours, typography, layout)

---

### PHASE 2 — Owner Dashboard & Navigation
**Depends on:** Phase 1  
**Goal:** The shell of the app — navigation structure for owners vs agents.

#### 2a — Role-Based Navigation Shell
After login, branch based on `userType` and `role`:

| Condition | Bottom Nav Tabs |
|-----------|----------------|
| `userType: tenant` or `role: owner` | Conversations · Properties · Agents · Settings |
| `role: admin` | Conversations · Agents · Settings |
| `role: agent` | Conversations · Settings |

The `plan` field is stored in provider and used throughout to gate Pro features.

#### 2b — Owner Dashboard Home
- Load `GET /tenant` on mount → display name, email, plan badge
- Load `GET /properties` → count of active properties
- Load `GET /agents` → count of active agents
- Load `GET /conversations?status=pending&limit=1` → pending count badge
- Empty state if no properties: show prompt to create first property

#### 2c — Global Socket Connection
- On authenticated app launch: connect socket with access token via `SocketService`
- Emit `agent:join` → receive `agent:joined`
- On `agent:online` / `agent:offline`: update provider state for team presence
- On app background: disconnect socket
- On app foreground: reconnect socket, emit `agent:join` again

#### ✅ Phase 2 Completion Checklist
- [ ] Correct tabs shown for owner / admin / agent roles
- [ ] Dashboard home shows real counts from API
- [ ] Socket connects on dashboard load and emits `agent:join`
- [ ] `agent:joined` event is received and logged
- [ ] App correctly disconnects socket when backgrounded

---

### PHASE 3 — Properties Management
**Depends on:** Phase 2  
**Goal:** Full CRUD for properties, widget customiser, embed snippet screen.

#### Screens to Build

**3a. Properties List Screen**
- Fetch `GET /properties`
- Each property card shows: name, domain, widgetId, active status
- Floating action button to create new property
- Free plan: show count `1 of 1 properties` — FAB triggers upgrade modal when at limit
- Pro plan: FAB always available

**3b. Create Property Screen**
- Fields: Name (required), Domain (optional)
- Call: `POST /properties`
- On `403` from API: show `PlanGateModal` with "Upgrade to Pro" + "Maybe later"
- On success: navigate to the new property's detail screen

**3c. Property Detail Screen**
- Header: property name, widgetId chip (copy-to-clipboard on tap)
- Sections:
  - **Basic settings**: name, domain (editable)
  - **Widget appearance**: colour picker (8 presets + custom), position toggle (bottom-right / bottom-left), welcome message, offline message
  - **Auto-response** (Pro badge on Free): toggle + message text
  - **Operating hours** (Pro badge on Free): enabled toggle, timezone selector, day-by-day schedule
  - **Domain restriction** (Pro badge on Free): toggle + domain input
- Live preview: static mockup of widget using current colour settings
- Save button: `PUT /properties/:propertyId`
- Delete: in action menu, owner only, confirmation dialog, `DELETE /properties/:propertyId`

**3d. Embed Snippet Screen**
- Call `GET /properties/:propertyId/snippet`
- Show HTML snippet and JS-only snippet in monospaced code blocks
- Copy to clipboard button for each
- Brief instructions for installing on website

#### Plan Gate Behaviour
- Free plan: Pro-only settings fields are shown but disabled with a "Pro" badge
- Tapping a Pro-only field shows the `PlanGateModal` — not a toast, not an inline error
- `PlanGateModal` is a modal sheet, not a full navigation push: feature name, one-line description, "Upgrade to Pro" button (indigo), "Maybe later" text button

#### ✅ Phase 3 Completion Checklist
- [ ] Properties list shows real data
- [ ] Create property works; free plan limit shows upgrade modal
- [ ] Widget settings save to API
- [ ] Colour picker updates the live preview
- [ ] Embed snippet is displayed and copyable
- [ ] Delete property works (owner only, with confirmation)
- [ ] Pro fields are gated on free plan

---

### PHASE 4 — Agent Management
**Depends on:** Phase 2  
**Goal:** List, invite, update, and remove agents.

#### Screens to Build

**4a. Agents List Screen**
- Fetch `GET /agents` (owner/admin only)
- Each agent row: avatar (initials-based, colour from agent ID hash), name, role chip, status chip (`active` / `pending`), online indicator dot (green if `isOnline`)
- Role chips: `owner` (slate), `admin` (indigo), `agent` (default)
- FAB to invite new agent
- Free plan: shows `X of 3 agents` — FAB triggers upgrade modal at limit

**4b. Invite Agent Bottom Sheet**
- Fields: Name, Email, Role selector (agent / admin)
- Call: `POST /agents/invite`
- On `403`: show `PlanGateModal`
- On success: show success message, refresh agent list

**4c. Agent Detail / Edit Screen**
- Shows: name (editable if owner/admin), email (read-only), role (editable if owner, cannot set to `owner`), status, `isOnline`, `lastSeen`
- Save: `PUT /agents/:agentId`
- Remove agent: destructive action in isolated section, rose text, confirmation dialog, `DELETE /agents/:agentId`
- Rules enforced in UI: cannot remove owner, cannot remove yourself

#### ✅ Phase 4 Completion Checklist
- [ ] Agent list shows real data with online indicators
- [ ] Invite creates a pending agent record (verify via list refresh)
- [ ] Free plan limit shows upgrade modal
- [ ] Edit agent name/role works
- [ ] Remove agent works with confirmation (owner/admin only)
- [ ] Cannot remove owner agent (action disabled)

---

### PHASE 5 — Conversation List & Inbox
**Depends on:** Phase 2 (socket connected)  
**Goal:** The core agent inbox — the screen they return to most.

#### 5a — Conversation List Screen
This is the highest-frequency screen. Build it carefully.

**Layout:**
- Three tabs: `Pending`, `Open`, `Closed` — pill-style tab bar below header, each shows live count
- Active tab: filled indigo pill. Inactive: plain text
- Filter icon (top right) → bottom sheet with filters: property, assigned agent, date range

**Each conversation card (72pt height, full-width):**
- Left: circular visitor avatar (initials-based, colour derived from visitor ID — same visitor always same colour)
- Centre: visitor name (bold, top line) + message preview (one line, truncated)
- Right: timestamp (top) + unread count badge in rose OR status chip
- `Pending` cards: left-edge accent bar in amber
- `Open` cards: no accent bar
- `Closed` cards: desaturated — lighter text, no unread badge

**Data source:** `GET /conversations?status=pending&page=1&limit=20`

**Real-time updates (socket):**
- `conversation:new` → prepend to Pending tab, show badge
- `conversation:updated` → update status/assignment in place
- `message:new` → increment unread badge on that conversation card

**Skeleton loading:** 3 placeholder rows that pulse shimmer — not a spinner.

#### 5b — Search & Filter
- Search bar: live search on subject (`?search=term`)
- Filter sheet: status, assignedTo (me / unassigned / specific agent), propertyId
- Filter state persists per session

#### ✅ Phase 5 Completion Checklist
- [ ] All three tabs load real conversations from API
- [ ] Tab counts are accurate and update in real-time
- [ ] `conversation:new` socket event adds a card to Pending tab
- [ ] Unread badge increments on `message:new`
- [ ] Cards are visually correct (amber bar for pending, etc.)
- [ ] Skeleton loader shows during initial fetch
- [ ] Search filters the list correctly

---

### PHASE 6 — Chat Detail Screen
**Depends on:** Phase 5  
**Goal:** The real-time chat interface. This is the most complex screen.

#### Layout (four zones, top to bottom):

**Zone 1 — Conversation Header (~60pt)**
- Visitor name (or `Visitor #1234`)
- Subtitle: current page they're browsing
- Right: three-dot action menu → Assign / Close / View Info
- Close button is BEHIND the menu — not directly tappable. Closing is consequential.

**Zone 2 — Message Thread (flexible)**
- Visitor bubbles: left, `kBgMuted` background, dark text
- Agent bubbles: right, indigo background, white text
- Bubble corners: 18pt radius except sender-nearest corner at 4pt
- Timestamps: centred, slate-400, 14pt — appear when >5 min gap between messages
- Auto-response messages: agent position, different background, "Bot" label
- Typing indicator: 3-dot animated bubble in visitor position, staggered 150ms delay
- Reversed `ListView` — newest at bottom
- "New message ↓" chip at bottom when agent scrolled up and new message arrives

**Zone 3 — Input Bar (~56pt)**
- White background, rounded text field
- Send button inside field on right
- File attachment icon (Pro only — absent entirely on Free, no lock icon)
- `"Visitor is watching"` micro-label appears when visitor is active and agent is typing

**Zone 4 — Bottom safe area**
- Nothing interactive. Respect iOS home indicator space.

#### Socket Events to Handle
On opening a conversation:
1. Emit `agent:join_conversation → { conversationId }` → receive `agent:conversation_joined`
2. Fetch `GET /conversations/:conversationId` (full detail)
3. Fetch `GET /conversations/:conversationId/messages?limit=30`
4. Listen: `message:new`, `visitor:typing`

On typing:
- Emit `agent:typing → { conversationId, isTyping: true }` on keystroke (debounced)
- Emit `agent:typing → { conversationId, isTyping: false }` on send or idle

On send:
- Emit `agent:message → { conversationId, content }`
- Optimistic rendering: show bubble immediately, before echo
- If send fails: show retry indicator on bubble

On receive:
- `message:new`: append to thread
- `visitor:typing`: show/hide typing indicator (auto-hide after 4s)

#### Visitor Info Panel (Bottom Sheet)
- Triggered from action menu "View Info"
- Covers ~65% screen, drag handle at top, dimmed backdrop
- Visitor avatar (48pt), name, "first seen X days ago"
- Key-value rows: Current Page, Browser, OS, Last Seen, Name, Email, Phone
- Email/phone values are tappable (open mail client / dialer)
- No close button — swipe down to dismiss

#### Assignment
- "Assign to me" → emit `agent:assign → { conversationId }`
- "Assign to agent" (owner/admin) → show agent picker bottom sheet → emit `agent:assign → { conversationId, assignToAgentId }`
- `conversation:assign_failed` → show snackbar "Already assigned to another agent"
- `conversation:assigned_to_you` → show in-app notification

#### Close / Reopen
- Close: emit `agent:close → { conversationId }` — conversation status becomes `closed`
- Reopen: `PUT /conversations/:conversationId/reopen` (REST only)

#### Message History Pagination
- Load last 30 messages on open
- Load older messages on scroll-to-top (page 2, 3…)
- On reconnect: `GET /conversations/:id/messages?since={lastMsgTs}` — catch-up only

#### ✅ Phase 6 Completion Checklist
- [ ] Messages load from API on open
- [ ] `agent:join_conversation` emitted on open
- [ ] Typing indicator appears and auto-hides after 4s
- [ ] Agent messages send via socket and render optimistically
- [ ] Visitor messages arrive via `message:new` socket event
- [ ] Conversation closes and visitor side disables input
- [ ] Assignment works for self-assign and assign-to-other
- [ ] Visitor info panel shows correct data
- [ ] "New message ↓" chip appears correctly

---

### PHASE 7 — File & Image Uploads (Pro)
**Depends on:** Phase 6  
**Goal:** Pro plan file upload in chat.

#### Rules
- Upload button (paperclip) is **absent entirely** on Free plan — not locked, not greyed, not there
- On Pro plan: shows paperclip to the left of the text input

#### Implementation
- Open native file picker
- Validate size client-side (images 5 MB, docs 10 MB) before uploading
- Call `POST /upload` with `multipart/form-data`, field name must be exactly `file`
- Show upload progress indicator in the input bar while uploading
- On success: manually emit `agent:message` via socket (the upload endpoint does NOT auto-emit)
- Render inline for images, download link for documents
- On failure: show retry toast — never silently drop the upload

#### ✅ Phase 7 Completion Checklist
- [ ] Paperclip icon only visible on Pro plan
- [ ] File picker opens and selects files
- [ ] Upload progress shown during upload
- [ ] Image renders inline in chat after upload
- [ ] Document renders as download link
- [ ] Socket notification emitted after successful upload
- [ ] File size validation prevents oversized uploads

---

### PHASE 8 — Settings & Profile
**Depends on:** Phase 2  
**Goal:** All settings screens accessible from the settings tab.

#### Screens to Build

**8a. Profile Screen (Owner)**
- Show: name (editable), email (read-only), plan badge, account creation date
- Save name: `PUT /tenant`
- Change password: navigates to 8b

**8b. Change Password Screen**
- Fields: Current Password, New Password (min 8 chars)
- Call: `PUT /tenant/change-password`
- Warning: "This will log you out of all other sessions"
- On success: clear tokens, navigate to login

**8c. Agent Profile Screen**
- Show own agent record: `GET /agents/me`
- Edit name only (agents cannot change their email or role)
- Call: `PUT /agents/:agentId`

**8d. Deactivate Account Screen (Owner only)**
- Full-screen warning in the destructive section
- Requires password confirmation
- "This cannot be undone from the app" — explicit and prominent
- Call: `DELETE /tenant → { password }`
- On success: clear tokens → navigate to login

**8e. Settings List Screen**
- Grouped list pattern: section headers in 12pt uppercase slate-500
- Rows: 52pt height, label left / value right
- Destructive section isolated at bottom with extra spacing, rose text
- Sections: Account, Notifications (future), About

#### ✅ Phase 8 Completion Checklist
- [ ] Profile updates save to API
- [ ] Password change invalidates all sessions
- [ ] Agent profile edit works
- [ ] Deactivate account requires password confirmation
- [ ] Settings list follows grouped pattern from design spec

---

### PHASE 9 — Polish, Edge Cases & Production Readiness
**Depends on:** All previous phases  
**Goal:** Ship-ready quality.

#### 9a — Connection Loss Handling
- Slim amber banner at top of screen on socket disconnect: `"Connection lost. Reconnecting…"` + spinner
- Banner dismisses automatically on reconnect — does NOT push content down, overlays
- On foreground return: reconnect socket + catch-up messages via `since` param
- Do not disable any input during disconnect — inform, do not block

#### 9b — Empty States
- Conversation list empty (no conversations yet): illustrative empty state with guidance
- No properties yet: prompt to create first property
- No agents yet: prompt to invite first agent
- Each empty state has a clear action button

#### 9c — Skeleton Loaders
- Conversation list: 3 shimmer placeholder rows
- Chat message thread: alternating left/right rounded rect shimmers
- All shimmer animations share a single gradient moving in sync (not per-element)

#### 9d — Plan Upgrade Flow
- `PlanGateModal` appears as bottom sheet over current screen (never a full navigation push)
- Content: feature name, one-line description
- Actions: "Upgrade to Pro" (indigo, links to billing / external URL) + "Maybe later" (text only)
- No guilt language, no countdown, no usage meter

#### 9e — Push Notifications (Infrastructure Only)
- The API does not currently implement push notifications (per API docs)
- Do not build push in this phase
- Use socket events to drive in-app notification badges
- Add a `// FUTURE: Phase 10 push integration` comment where FCM would go

#### 9f — Deep Links
- `/accept-invite?token=` → Accept Invite screen (parses JWT for name/tenant)
- `/reset-password?token=` → Reset Password screen
- Configure universal links / app links for iOS and Android

#### 9g — Security Audit
- Confirm tokens are in `flutter_secure_storage` (not `SharedPreferences`)
- Confirm no sensitive data logged to console in release mode
- Confirm `tokenVersion` invalidation clears all local state
- Confirm plan and role gates cannot be bypassed by manipulating local state (always re-check from API response)

#### 9h — Performance
- Conversation list: `ListView.builder` with proper item keys
- Message thread: reversed `ListView.builder`
- Avatar colours computed once and cached (not recalculated per render)
- No unnecessary rebuilds — Riverpod providers scoped correctly

#### ✅ Phase 9 Completion Checklist
- [ ] Disconnect banner works and auto-dismisses
- [ ] Reconnect triggers catch-up message fetch
- [ ] All empty states present with action buttons
- [ ] Skeleton loaders present on all data-heavy screens
- [ ] Deep links work on iOS and Android
- [ ] No sensitive data in non-secure storage
- [ ] No console logs in release build
- [ ] App tested on both iOS and Android simulators end-to-end

---

## Quick Reference — Socket Event Summary

### Agent Emits (your app sends these)
| Event | Payload | When |
|-------|---------|------|
| `agent:join` | none | App foreground / dashboard load |
| `agent:join_conversation` | `{ conversationId }` | Open a conversation |
| `agent:message` | `{ conversationId, content }` | Send a reply |
| `agent:typing` | `{ conversationId, isTyping }` | Keystroke / idle |
| `agent:read` | `{ conversationId }` | Scroll to bottom / open |
| `agent:assign` | `{ conversationId, assignToAgentId? }` | Assign conversation |
| `agent:close` | `{ conversationId }` | Close conversation |

### Agent Receives (your app listens for these)
| Event | Action |
|-------|--------|
| `agent:joined` | Log confirmation, mark online |
| `message:new` | Append to thread / increment badge |
| `message:read` | Update read ticks |
| `conversation:new` | Prepend to Pending list |
| `conversation:updated` | Update card in place |
| `conversation:closed` | Move to Closed tab |
| `conversation:assigned_to_you` | In-app notification |
| `conversation:assign_failed` | Snackbar warning |
| `visitor:typing` | Show / hide typing indicator |
| `agent:online` | Update team presence indicator |
| `agent:offline` | Update team presence indicator |

---

## Common Mistakes to Avoid

These are the specific failure patterns that turn a working API into a broken app. Do not make them.

1. **Using `SharedPreferences` for tokens.** The tokens go in `flutter_secure_storage`. Not `SharedPreferences`. Not memory. Every time.

2. **Not replaying the failed request after token refresh.** The interceptor must retry the original request with the new token. Not just refresh and return. Retry.

3. **Forgetting `agent:join_conversation` on conversation open.** Without this, the visitor doesn't get read receipts and the agent doesn't get typed events. Every conversation open emits this.

4. **Showing a lock icon or upgrade message inline for Pro features.** Design spec says: feature is absent on free plan, not locked. The paperclip does not appear. The operating hours section does not appear with a lock. Use `PlanGateModal` only when they try to perform the action.

5. **Using toasts for field validation errors.** All field errors are inline, below the field, in rose text. Not toasts. Not banners. Inline.

6. **Closing conversations from a main action button.** Close is behind the three-dot menu. Always. This is intentional — closing is consequential and shouldn't be accidentally tappable.

7. **Not handling `conversation:assign_failed`.** Two agents can race to grab a conversation. When one loses, they receive this event. Show a snackbar. Do not silently ignore it.

8. **Auto-hiding the disconnect banner before the socket actually reconnects.** The banner hides on `reconnect` event, not on a timer.

9. **Not emitting `agent:message` after a file upload.** The upload endpoint saves the message but does not broadcast via socket. You must emit it. The visitor will not see the file otherwise.

10. **Using `plan === 'pro'` from cached local state as the sole gate.** Always use the plan from the authenticated user object fetched at login (and re-fetched when the tenant profile is loaded). Don't gate on a stored local value that could be stale.

---

## Definition of Done (applies to every phase)

A phase is done when:
1. All screens in that phase are built and connected to real API data
2. All error states are handled (not just happy path)
3. All loading states show skeleton loaders (not spinners, where specified)
4. All design spec requirements for that phase are met (colours, typography, spacing, behaviour)
5. Socket events relevant to that phase are handled
6. The feature has been manually tested on both iOS and Android
7. No new linter warnings introduced
8. No regressions in previously completed phases

---

*Last updated: February 2026 — ChatFlow Flutter Development Plan v1.0*

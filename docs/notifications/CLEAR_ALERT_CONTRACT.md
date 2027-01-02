# Clear-alert contract (API to agent app)

Status: implemented in the API. The agent app (`chatflow_tenant`) has not been changed yet; this document is what it must do.

## Why

A visitor writes while no agent is online. The API used to send a "New chat" email and push at once, even when the AI then answered well and nobody was needed. Now:

1. **Hold.** If the AI will try to answer, the alert is held for the AI's turn. It is sent only if the AI hands the chat back, fails, returns nothing usable, does not answer, or nothing settles within `HOLD_ALERT_MAX_MS` (default 45000 ms). If the AI answers, nothing is sent.
2. **Clear.** If an alert was already sent (slow AI, timer fired, or the AI would not run but then did) and the AI then answers successfully without handing back, the API sends ONE silent push telling the app to remove that notification and fix the badge. Emails cannot be retracted; that is why the hold matters.

The clear is never sent when the chat needs a person (handed back, assigned, closed).

## 1. Stable identifier on every alert push (changed in the API)

Every alert push that carries a `conversationId` (`new_conversation`, `ai_handoff`, `new_message`, `assigned`) now also carries:

| Platform | Field | Value |
|---|---|---|
| Android | FCM `android.notification.tag` | `chat_<conversationId>` |
| iOS | APNs `aps.thread-id` | `chat_<conversationId>` |

The FCM `data.conversationId` was already present and is unchanged. Before this change the pushes had no tag and no thread id, so nothing could target them.

## 2. The clear push

An FCM **data-only** message (no `notification` block, nothing is ever shown by the OS):

```json
{
  "data": {
    "type": "clear_chat_alert",
    "conversationId": "<24-char ObjectId string>",
    "reason": "ai_answered",
    "tag": "chat_<conversationId>",
    "badge": "<integer as string>"
  },
  "android": { "priority": "high", "ttl": "3600s" },
  "apns": {
    "headers": { "apns-priority": "5", "apns-push-type": "background" },
    "payload": { "aps": { "content-available": 1, "badge": <integer> } }
  }
}
```

- `badge` is the agent's current needs-attention count: the existing badge logic (`GET /agents/me/badge-count`, conversations pending or open with `unreadByAgent > 0`) **minus this conversation**, because the AI just answered it and it no longer needs anyone. The same number is in `aps.badge` (iOS applies it on its own) and in `data.badge` (Android, and for the app to call `setBadge`).
- **Badge rule (AI-answered chats).** When the AI answers a visitor message without handing the chat back, the API sets `Conversation.aiAnsweredAt`. Until the visitor writes again, that chat no longer counts toward the badge (`GET /agents/me/badge-count`, `aps.badge` and `data.badge` of every push, including this one), so the number does not climb back after the clear. The inbox unread dot (`unreadByAgent`) is unchanged. A new visitor message, a hand-back, an agent reply, assign or close, or switching the AI clears the marker and the chat counts again. Chats without the marker behave as before.
- It is sent to the latest device token of every active agent of the tenant, at most once per alert.
- `reason` is `ai_answered` today.

## 3. What the app must do on `clear_chat_alert`

Handle it in BOTH `FirebaseMessaging.onMessage` (foreground) and the background handler `firebaseMessagingBackgroundHandler` (it is currently empty; it must be a top-level `@pragma('vm:entry-point')` function that initialises what it needs). Never show anything for this type. Note `_showLocal` already ignores messages without a `notification`; keep it that way and branch on `data['type']` first.

1. **Android.**
   - Notification posted by the OS for a background or killed app (FCM `notification` message): it carries `tag = chat_<id>` and notification id 0. Cancel with `flutter_local_notifications` `cancel(id: 0, tag: 'chat_<id>')`.
   - Notification the app showed itself (foreground `_showLocal`, id `conversationId.hashCode`, no tag today): also `cancel(id: _notificationIdFor(conversationId))`. Call both. (Optional improvement: pass the same `tag` in `_showLocal` so a single cancel covers both.)
2. **iOS.** `flutter_local_notifications` cannot see notifications the OS displayed from a push. Add a method on the existing native channel (`com.chatflow.chatflowTenant/badge`, AppDelegate) that calls `UNUserNotificationCenter.current().getDeliveredNotifications`, selects those whose `request.content.threadIdentifier == "chat_<id>"` (or `userInfo["conversationId"] == id`), and calls `removeDeliveredNotifications(withIdentifiers:)`. Call it from Dart, passing the conversationId.
3. **Badge.** Set the badge to `int.parse(data['badge'])` with the existing `AppBadgeService.setBadge` (on iOS `aps.badge` has usually applied it already; setting it again is harmless).
4. Unknown or missing `conversationId`: do nothing except the badge.
5. Idempotent: a second clear for the same chat, or one for a notification that is already gone, is a no-op.

Enable on iOS: **Background Modes, "Remote notifications"** must be ticked (`UIBackgroundModes` contains `remote-notification` in `Info.plist`; check it is present, the API cannot test it).

## 4. Platform behaviour and limits

- **Android:** high-priority data messages are delivered reliably, including to a killed app (unless the user force-stopped it in Settings, or aggressive vendor battery limits apply). The background handler runs within a few seconds.
- **iOS:** a silent push (`content-available`, priority 5) is best effort. iOS may delay it, coalesce it, or skip it entirely (low power mode, Background App Refresh off, heavy recent use of background pushes, poor connectivity). It **cannot run if the user force-quit the app** (swipe-up in the app switcher): nothing is removed in that case. `aps.badge` is applied by the OS itself even when the handler does not run, except after a force-quit too.
- So the clear is a **backup**, not a guarantee. The primary fix is the hold. The app must still cancel a chat's notification itself when that chat is opened (already done: `cancelForConversation`) and resync the badge (`GET /agents/me/badge-count`) on foreground.
- Badge caveat: the API's `GET /agents/me/badge-count` and the badge inside later pushes still count a conversation the AI answered if its `unreadByAgent` is above 0 (the AI does not reset it), so the badge can climb back on the next push or app refresh. The clear push excludes that one chat; it does not change the counting rule.
- Emails cannot be retracted. Only the hold prevents them.
- Exactly one clear per alert: the API marks `newChatAlertClearedAt` atomically, and the marker resets when a new alert is sent.

## 5. Timing summary (API)

| Situation | What is sent |
|---|---|
| Agent online | nothing (unchanged) |
| AI will not attempt (off, not Pro, no credits, cap, cooldown, busy, greeting aside) | "New chat" now (unchanged) |
| AI will attempt and answers | nothing |
| AI hands back, errors, returns nothing usable | one alert (the hand-back notification, type `ai_handoff`) |
| No outcome within `HOLD_ALERT_MAX_MS` | "New chat" (type `new_conversation`); a later AI answer sends one clear |
| Timer already sent the alert, then AI hands back | nothing more (no second pair) |
| Person replies, assigns, closes, or an agent comes online | hold cancelled, nothing sent |

Config (environment, no deploy needed): `HOLD_NEW_CHAT_ALERT` (default `true`; `false` restores immediate alerts, the clear backup still runs), `HOLD_ALERT_MAX_MS` (default 45000), `NOTIFY_COOLDOWN_MS` (unchanged, default 5 minutes), `HOLD_ALERT_SWEEP_MS` (default 15000; how often overdue holds from a restart or another instance are released).

## 6. Existing mismatches noticed (not changed by this work)

- The API sets Android `channelId: "chatflow_messages"`; the app creates and uses `chatflow_channel`. If the channel does not exist, Android uses a fallback channel for OS-posted pushes. The app should create `chatflow_messages` or the API should use `chatflow_channel`.
- `_showLocal` reads `data['badge']` for iOS foreground display but the API never sent it on alert pushes (only `aps.badge`). The clear push does include `data.badge`.

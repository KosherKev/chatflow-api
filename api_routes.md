# ChatFlow API — Route Documentation

> Auto-updated as each route is completed.
> Base URL: `http://localhost:3500/api/v1`
> All responses follow the standard envelope: `{ status, message, data }`

---

## Health Check

### `GET /health`
Returns API status.

**Response `200`**
```json
{
  "status": "ok",
  "service": "ChatFlow API",
  "version": "1.0.0",
  "timestamp": "2026-02-25T17:38:27.163Z"
}
```

---

## Auth Routes `/api/v1/auth`

---

### `POST /api/v1/auth/register`
Register a new tenant account. Automatically creates an owner agent record.

**Request Body**
```json
{
  "name": "Kevin Afenyo",
  "email": "kevin@techknowslogic.com",
  "password": "password123"
}
```

**Validation**
- `name` — required, non-empty string
- `email` — required, valid email
- `password` — required, minimum 8 characters

**Response `201`**
```json
{
  "status": "success",
  "message": "Account created successfully",
  "data": {
    "tenant": {
      "_id": "699f339a2105a2f3aa77cd51",
      "name": "Kevin Afenyo",
      "email": "kevin@techknowslogic.com",
      "plan": "free",
      "planExpiresAt": null,
      "isActive": true,
      "createdAt": "2026-02-25T17:38:34.015Z",
      "updatedAt": "2026-02-25T17:38:34.015Z"
    },
    "accessToken": "<jwt_access_token>",
    "refreshToken": "<jwt_refresh_token>"
  }
}
```

**Error Responses**
| Code | Message |
|------|---------|
| `400` | `Validation failed` + errors array |
| `400` | `An account with this email already exists` |
| `500` | `Registration failed` |

---

### `POST /api/v1/auth/login`
Login as a tenant (owner) or agent. The API checks tenant records first, then agent records.

**Request Body**
```json
{
  "email": "kevin@techknowslogic.com",
  "password": "password123"
}
```

**Validation**
- `email` — required, valid email
- `password` — required

**Response `200`**
```json
{
  "status": "success",
  "message": "Login successful",
  "data": {
    "user": {
      "_id": "699f339a2105a2f3aa77cd51",
      "name": "Kevin Afenyo",
      "email": "kevin@techknowslogic.com",
      "plan": "free",
      "isActive": true,
      "createdAt": "2026-02-25T17:38:34.015Z"
    },
    "userType": "tenant",
    "accessToken": "<jwt_access_token>",
    "refreshToken": "<jwt_refresh_token>"
  }
}
```

> When an agent logs in, `userType` is `"agent"` and `user` contains the agent object (with `role`, `tenantId`, `isOnline`, etc.)

**Error Responses**
| Code | Message |
|------|---------|
| `400` | `Validation failed` + errors array |
| `401` | `Invalid email or password` |
| `401` | `Account has been deactivated` |
| `401` | `Agent account is not active` |
| `401` | `Please complete your account setup via the invite link` |

---

### `POST /api/v1/auth/refresh`
Exchange a valid refresh token for a new access token.

**Request Body**
```json
{
  "refreshToken": "<jwt_refresh_token>"
}
```

**Response `200`**
```json
{
  "status": "success",
  "message": "Token refreshed",
  "data": {
    "accessToken": "<new_jwt_access_token>"
  }
}
```

**Error Responses**
| Code | Message |
|------|---------|
| `400` | `Refresh token is required` |
| `401` | `Invalid or expired refresh token` |
| `401` | `Session has been invalidated. Please login again` |

---

### `POST /api/v1/auth/logout`
Invalidates all existing tokens for the user by incrementing `tokenVersion`.

**Headers**
```
Authorization: Bearer <access_token>
```

**Response `200`**
```json
{
  "status": "success",
  "message": "Logged out successfully",
  "data": {}
}
```

**Error Responses**
| Code | Message |
|------|---------|
| `401` | `No token provided` |
| `401` | `Token expired` |
| `401` | `Invalid token` |

---

### `POST /api/v1/auth/forgot-password`
Request a password reset link. Always returns success to prevent email enumeration.
The reset token is logged to the console in `development` mode.

**Request Body**
```json
{
  "email": "kevin@techknowslogic.com"
}
```

**Response `200`**
```json
{
  "status": "success",
  "message": "If an account with that email exists, a reset link has been sent",
  "data": {}
}
```

> **Note:** Email delivery is wired in Phase 8 (email service integration).

---

### `POST /api/v1/auth/reset-password`
Reset password using the token received from the forgot-password flow.

**Request Body**
```json
{
  "token": "<reset_token>",
  "password": "newpassword123"
}
```

**Validation**
- `token` — required
- `password` — required, minimum 8 characters

**Response `200`**
```json
{
  "status": "success",
  "message": "Password reset successfully. Please login with your new password",
  "data": {}
}
```

**Error Responses**
| Code | Message |
|------|---------|
| `400` | `Validation failed` + errors array |
| `400` | `Reset token is invalid or has expired` |

---

## Token Structure

### Access Token Payload (JWT)
```json
{
  "id": "<tenant_or_agent_id>",
  "tokenVersion": 0,
  "type": "tenant | agent",
  "iat": 1772041156,
  "exp": 1772042056
}
```

### Refresh Token Payload (JWT)
Same structure as access token but with longer expiry (`7d`).

---

*Last updated: Phase 1 — Auth*

---

## Tenant Routes `/api/v1/tenant`

> All routes require `Authorization: Bearer <access_token>`

---

### `GET /api/v1/tenant`
Get the authenticated tenant's profile.

**Response `200`**
```json
{
  "status": "success",
  "message": "Success",
  "data": {
    "tenant": {
      "_id": "699f339a2105a2f3aa77cd51",
      "name": "Kevin Afenyo",
      "email": "kevin@techknowslogic.com",
      "plan": "free",
      "planExpiresAt": null,
      "isActive": true,
      "createdAt": "2026-02-25T17:38:34.015Z",
      "updatedAt": "2026-02-25T17:38:34.015Z"
    }
  }
}
```

---

### `PUT /api/v1/tenant`
Update tenant profile. Only `name` is updatable.

**Request Body**
```json
{
  "name": "Kevin Afenyo | Techknowslogic"
}
```

**Response `200`**
```json
{
  "status": "success",
  "message": "Profile updated successfully",
  "data": { "tenant": { ...updatedTenant } }
}
```

---

### `PUT /api/v1/tenant/change-password`
Change tenant password. Increments `tokenVersion` — invalidates all existing sessions.

**Request Body**
```json
{
  "currentPassword": "oldpassword123",
  "newPassword": "newpassword123"
}
```

**Response `200`**
```json
{
  "status": "success",
  "message": "Password changed successfully. Please login again.",
  "data": {}
}
```

**Error Responses**
| Code | Message |
|------|---------|
| `400` | `Current password is incorrect` |
| `400` | `Validation failed` + errors |

---

### `DELETE /api/v1/tenant`
Soft-deactivate tenant account. Requires password confirmation.

**Request Body**
```json
{
  "password": "password123"
}
```

**Response `200`**
```json
{
  "status": "success",
  "message": "Account deactivated successfully",
  "data": {}
}
```

---

## Property Routes `/api/v1/properties`

> All routes require `Authorization: Bearer <access_token>`
> Create/Update/Delete restricted to `owner` and `admin` roles.

---

### `GET /api/v1/properties`
List all active properties for the authenticated tenant.

**Response `200`**
```json
{
  "status": "success",
  "message": "Success",
  "data": {
    "properties": [ ...propertyObjects ],
    "count": 1
  }
}
```

---

### `POST /api/v1/properties`
Create a new property. Enforces plan limits (free = 1 property max).

**Request Body**
```json
{
  "name": "Techknowslogic Main Site",
  "domain": "techknowslogic.com"
}
```

**Validation**
- `name` — required
- `domain` — optional

**Response `201`**
```json
{
  "status": "success",
  "message": "Property created successfully",
  "data": {
    "property": {
      "_id": "699f35aa4c39fe28e78ffb33",
      "tenantId": "699f339a2105a2f3aa77cd51",
      "name": "Techknowslogic Main Site",
      "domain": "techknowslogic.com",
      "widgetId": "cf_rR30Hgz0FZXdj",
      "isActive": true,
      "settings": {
        "welcomeMessage": "Hi there 👋 How can we help you?",
        "color": "#6366f1",
        "position": "bottom-right",
        "domainRestrictionEnabled": false,
        "offlineMessage": "We're currently offline. Leave us a message and we'll get back to you.",
        "operatingHours": {
          "enabled": false,
          "timezone": "UTC",
          "schedule": {
            "monday": { "enabled": true },
            "tuesday": { "enabled": true },
            "wednesday": { "enabled": true },
            "thursday": { "enabled": true },
            "friday": { "enabled": true },
            "saturday": { "enabled": false },
            "sunday": { "enabled": false }
          }
        },
        "autoResponse": {
          "enabled": false,
          "message": "Thanks for reaching out! An agent will be with you shortly."
        }
      },
      "createdAt": "2026-02-25T17:47:22.843Z",
      "updatedAt": "2026-02-25T17:47:22.843Z"
    }
  }
}
```

**Error Responses**
| Code | Message |
|------|---------|
| `400` | `Validation failed` |
| `403` | `Free plan allows only 1 property. Upgrade to Pro for unlimited properties.` |

---

### `GET /api/v1/properties/:propertyId`
Get a single property by ID.

**Response `200`**
```json
{
  "status": "success",
  "message": "Success",
  "data": { "property": { ...propertyObject } }
}
```

**Error Responses**
| Code | Message |
|------|---------|
| `404` | `Property not found` |

---

### `PUT /api/v1/properties/:propertyId`
Update property name, domain, or settings.

**Pro-only settings** (silently ignored on free plan): `domainRestrictionEnabled`, `operatingHours`, `autoResponse`

**Request Body**
```json
{
  "name": "Updated Site Name",
  "settings": {
    "welcomeMessage": "Hello! How can we help you today?",
    "color": "#10b981",
    "position": "bottom-left",
    "offlineMessage": "We'll be back soon!",
    "autoResponse": {
      "enabled": true,
      "message": "We got your message!"
    },
    "operatingHours": {
      "enabled": true,
      "timezone": "Africa/Accra",
      "schedule": {
        "monday": { "open": "09:00", "close": "17:00", "enabled": true },
        "saturday": { "enabled": false }
      }
    }
  }
}
```

**Response `200`**
```json
{
  "status": "success",
  "message": "Property updated successfully",
  "data": { "property": { ...updatedProperty } }
}
```

---

### `DELETE /api/v1/properties/:propertyId`
Soft-delete a property (sets `isActive: false`). Owner only.

**Response `200`**
```json
{
  "status": "success",
  "message": "Property deleted successfully",
  "data": {}
}
```

---

### `GET /api/v1/properties/:propertyId/snippet`
Returns the embeddable HTML and JS snippet for this property's widget.

**Response `200`**
```json
{
  "status": "success",
  "message": "Snippet generated",
  "data": {
    "widgetId": "cf_rR30Hgz0FZXdj",
    "snippetHTML": "<!-- ChatFlow Live Chat Widget -->\n<script>\n  window.ChatFlowConfig = {\n    widgetId: \"cf_rR30Hgz0FZXdj\"\n  };\n</script>\n<script src=\"https://your-api.com/widget/chatflow.js\" async></script>",
    "snippetJS": "window.ChatFlowConfig = { widgetId: \"cf_rR30Hgz0FZXdj\" };\nconst s = document.createElement('script');\ns.src = 'https://your-api.com/widget/chatflow.js';\ns.async = true;\ndocument.head.appendChild(s);"
  }
}
```

---

*Last updated: Phase 2 — Tenant & Property Management*

---

## Agent Routes `/api/v1/agents`

> Most routes require `Authorization: Bearer <access_token>`
> `/accept-invite` is public (no auth needed).

---

### `GET /api/v1/agents/me`
Get own agent profile. Works for both tenant tokens (returns owner agent) and agent tokens.

**Headers**
```
Authorization: Bearer <access_token>
```

**Response `200`**
```json
{
  "status": "success",
  "message": "Success",
  "data": {
    "agent": {
      "_id": "699f339a2105a2f3aa77cd53",
      "tenantId": "699f339a2105a2f3aa77cd51",
      "name": "Kevin Afenyo",
      "email": "kevin@techknowslogic.com",
      "role": "owner",
      "avatar": null,
      "isOnline": false,
      "lastSeen": null,
      "status": "active",
      "createdAt": "2026-02-25T17:38:34.478Z",
      "updatedAt": "2026-02-25T17:38:34.478Z"
    }
  }
}
```

---

### `GET /api/v1/agents`
List all agents for the tenant. Restricted to `owner` and `admin` roles.

**Response `200`**
```json
{
  "status": "success",
  "message": "Success",
  "data": {
    "agents": [ ...agentObjects ],
    "count": 2
  }
}
```

---

### `POST /api/v1/agents/invite`
Invite a new agent by email. Creates a `pending` agent record and emails an invite link
containing the invite token (the token is not returned in the API response body — it is
delivered exclusively via email).
Enforces free plan limit of 3 agents total (including owner).

> **Phase 8 note:** In production this will send an email with the invite link. In development the token is logged to the console.

**Request Body**
```json
{
  "name": "John Support",
  "email": "john@techknowslogic.com",
  "role": "agent"
}
```

**Validation**
- `name` — required
- `email` — required, valid email
- `role` — optional, must be `"admin"` or `"agent"` (default: `"agent"`)

**Response `201`**
```json
{
  "status": "success",
  "message": "Invite sent successfully",
  "data": {
    "agent": {
      "_id": "699f3748c91c4ce5231c3b42",
      "tenantId": "699f339a2105a2f3aa77cd51",
      "name": "John Support",
      "email": "john@techknowslogic.com",
      "role": "agent",
      "status": "pending",
      "avatar": null,
      "isOnline": false,
      "lastSeen": null,
      "createdAt": "2026-02-25T17:54:16.285Z",
      "updatedAt": "2026-02-25T17:54:16.285Z"
    }
  }
}
```

**Error Responses**
| Code | Message |
|------|---------|
| `400` | `Validation failed` |
| `400` | `Cannot assign owner role via invite` |
| `400` | `An invite has already been sent to this email` |
| `400` | `An agent with this email already exists` |
| `403` | `Free plan allows up to 3 agents. Upgrade to Pro for unlimited agents.` |

---

### `POST /api/v1/agents/accept-invite`
**Public route — no auth required.**
Called by the invited agent to set their password and activate their account.

**Request Body**
```json
{
  "token": "<jwt_invite_token>",
  "password": "johnspassword123"
}
```

**Validation**
- `token` — required
- `password` — required, minimum 8 characters

**Response `200`**
```json
{
  "status": "success",
  "message": "Account activated successfully. You can now log in.",
  "data": {
    "agent": {
      "_id": "699f3748c91c4ce5231c3b42",
      "tenantId": "699f339a2105a2f3aa77cd51",
      "name": "John Support",
      "email": "john@techknowslogic.com",
      "role": "agent",
      "status": "active",
      ...
    }
  }
}
```

**Error Responses**
| Code | Message |
|------|---------|
| `400` | `Validation failed` |
| `400` | `Invite link is invalid or has expired` |
| `400` | `Invalid invite token` |

---

### `GET /api/v1/agents/:agentId`
Get a single agent by ID. Restricted to `owner` and `admin`.

**Response `200`**
```json
{
  "status": "success",
  "message": "Success",
  "data": { "agent": { ...agentObject } }
}
```

**Error Responses**
| Code | Message |
|------|---------|
| `404` | `Agent not found` |

---

### `PUT /api/v1/agents/:agentId`
Update an agent's name or role. Rules:
- Any authenticated user can update their own name
- Only `owner` / `admin` can change roles
- Owner agent cannot be modified
- `owner` role cannot be assigned via this endpoint

**Request Body**
```json
{
  "name": "John Mensah",
  "role": "admin"
}
```

**Response `200`**
```json
{
  "status": "success",
  "message": "Agent updated successfully",
  "data": { "agent": { ...updatedAgent } }
}
```

**Error Responses**
| Code | Message |
|------|---------|
| `403` | `Cannot modify the owner agent` |
| `403` | `Only owners and admins can change agent roles` |
| `403` | `You can only update your own profile` |
| `404` | `Agent not found` |

---

### `DELETE /api/v1/agents/:agentId`
Remove an agent from the tenant. Restricted to `owner` and `admin`.

**Rules:**
- Cannot remove the owner agent
- An agent cannot remove themselves

**Response `200`**
```json
{
  "status": "success",
  "message": "Agent removed successfully",
  "data": {}
}
```

**Error Responses**
| Code | Message |
|------|---------|
| `403` | `Cannot remove the owner agent` |
| `403` | `You cannot remove yourself` |
| `404` | `Agent not found` |

---

*Last updated: Phase 3 — Agent Management*

---

## Widget Routes `/api/v1/widget`

> These are the **public-facing routes** called by the embed snippet on visitor websites.
> `GET /init` and `POST /visitor` are fully public (no auth).
> Conversation routes require a `visitorToken` issued by `POST /visitor`.

---

### `GET /api/v1/widget/init/:widgetId`
**Public — no auth required.**
Called by the snippet on every page load. Returns the widget's display config and current online status.

**URL Params**
- `widgetId` — the `cf_xxx` widget ID from the property

**Headers (optional)**
```
Origin: https://yourwebsite.com   ← used for domain restriction check on pro plan
```

**Response `200`**
```json
{
  "status": "success",
  "message": "Success",
  "data": {
    "widgetId": "cf_rR30Hgz0FZXdj",
    "propertyId": "699f35aa4c39fe28e78ffb33",
    "tenantId": "699f339a2105a2f3aa77cd51",
    "name": "Techknowslogic Main Site",
    "settings": {
      "welcomeMessage": "Hello! How can we help you today?",
      "offlineMessage": "We're currently offline. Leave us a message and we'll get back to you.",
      "color": "#10b981",
      "position": "bottom-left",
      "autoResponse": {
        "enabled": false,
        "message": "Thanks for reaching out! An agent will be with you shortly."
      },
      "showBranding": true
    },
    "isOnline": false
  }
}
```

**Error Responses**
| Code | Message |
|------|---------|
| `404` | `Widget not found` |
| `401` | `This widget is not authorized for this domain` *(pro plan, domain restriction enabled)* |

---

### `POST /api/v1/widget/visitor`
**Public — no auth required.**
Creates a new visitor session, or resumes one **when the caller presents the visitor token this server issued for it** (`Authorization: Bearer <visitorToken>`).
Returns a `visitorToken` (30-day JWT) for all subsequent authenticated widget calls.

> **Security (2026-09-21):** a `visitorId` is *not* a credential. A body `visitorId` is ignored; who you resume as is decided only by the signed token. Sending a `visitorId` without a valid token (or with one for another property) creates a brand-new visitor. An **expired** genuine token still resumes, for `VISITOR_RESUME_MAX_DAYS` (default 180) after it was issued: that is the widget's silent re-auth. Creating new visitors is limited per IP (`RATE_LIMIT_VISITOR_MAX`, default 100/hour → `429`); resuming is not counted. When a Pro property has domain restriction on, the request's `Origin`/`Referer` host must be the allowed domain or a subdomain of it, else `401` (same rule as `GET /widget/init` and the visitor socket).

**Request Body**
```json
{
  "widgetId": "cf_rR30Hgz0FZXdj",
  "visitorId": "v_a44a16ae-3a5a-415e-89d8-a50aa279586c",
  "metadata": {
    "name": "Kwame Mensah",
    "email": "kwame@example.com"
  },
  "browser": "Chrome 121",
  "os": "macOS",
  "currentPage": "https://techknowslogic.com/services"
}
```

> `visitorId`, `metadata`, `browser`, `os`, `currentPage` are all optional. `widgetId` must be a string (`400` otherwise); `browser` ≤ 300, `os` ≤ 100 chars; `currentPage` is kept only if it is an `http(s)` URL ≤ 2048 chars.
> Without a valid token, a new visitor is always created with a **server-generated** id (`v_<uuid>`); the client can never choose one.
> `metadata` allows tenants to pre-identify their logged-in users from their own platform.

**Response `200`**
```json
{
  "status": "success",
  "message": "Visitor session started",
  "data": {
    "visitor": {
      "visitorId": "v_a44a16ae-3a5a-415e-89d8-a50aa279586c",
      "metadata": {
        "name": null,
        "email": null,
        "phone": null
      },
      "isReturning": false
    },
    "visitorToken": "<30_day_jwt>",
    "existingConversation": null
  }
}
```

> If the visitor has an active (pending/open) conversation, `existingConversation` returns:
> ```json
> {
>   "conversationId": "...",
>   "status": "open",
>   "unreadByVisitor": 2
> }
> ```

> On returning visit: `message` is `"Welcome back"` and `isReturning` is `true`.

**Error Responses**
| Code | Message |
|------|---------|
| `400` | `widgetId is required` |
| `404` | `Widget not found` |

---

### `GET /api/v1/widget/conversations`
Returns the visitor's conversation list (for showing chat history in the widget).

**Headers**
```
Authorization: Bearer <visitorToken>
```

**Response `200`**
```json
{
  "status": "success",
  "message": "Success",
  "data": {
    "conversations": [
      {
        "_id": "...",
        "visitorId": "...",
        "propertyId": "...",
        "tenantId": "...",
        "assignedAgentId": null,
        "status": "open",
        "subject": "I need help with my order",
        "unreadByVisitor": 1,
        "createdAt": "...",
        "updatedAt": "..."
      }
    ],
    "count": 1
  }
}
```

**Error Responses**
| Code | Message |
|------|---------|
| `401` | `No visitor token provided` |
| `401` | `Invalid visitor token` |
| `404` | `Visitor not found` |

---

### `GET /api/v1/widget/conversations/:conversationId/messages`
Returns paginated messages for a conversation. Also marks all agent messages as read and resets the visitor's unread counter.

**Headers**
```
Authorization: Bearer <visitorToken>
```

**Query Params**
| Param | Default | Description |
|-------|---------|-------------|
| `page` | `1` | Page number |
| `limit` | `30` | Messages per page |
| `since` | — | ISO date — returns only messages after this timestamp (for reconnect catch-up) |

**Response `200`**
```json
{
  "status": "success",
  "message": "Success",
  "data": {
    "messages": [
      {
        "_id": "...",
        "conversationId": "...",
        "tenantId": "...",
        "senderId": "v_a44a16ae-...",
        "senderType": "visitor",
        "type": "text",
        "content": "Hi, I need help with my order",
        "attachments": [],
        "isRead": true,
        "readAt": "...",
        "createdAt": "...",
        "updatedAt": "..."
      }
    ],
    "pagination": {
      "page": 1,
      "limit": 30,
      "total": 12,
      "totalPages": 1
    }
  }
}
```

**Error Responses**
| Code | Message |
|------|---------|
| `401` | `No visitor token provided` |
| `404` | `Visitor not found` |
| `404` | `Conversation not found` |

---

## Visitor Token

Issued by `POST /api/v1/widget/visitor`. A JWT with 30-day expiry.

**Payload**
```json
{
  "visitorId": "v_a44a16ae-3a5a-415e-89d8-a50aa279586c",
  "propertyId": "699f35aa4c39fe28e78ffb33",
  "type": "visitor",
  "iat": 1772042788,
  "exp": 1774634788
}
```

The snippet stores this in `localStorage` alongside the `visitorId` and includes it as `Authorization: Bearer <token>` on all authenticated widget API calls.

---

## Widget JavaScript API (host page)

The embed script adds a global `ChatFlow` object. Everything here is optional; a page that uses none of it behaves as before.

| Call | What it does |
|---|---|
| `ChatFlow.identify(token)` | Gives the widget a token signed by **your** backend for the logged-in customer (`""`/`null` on logout). Call it again before the token expires. |
| `ChatFlowConfig.identityToken` | Same, set before the script loads. |
| `ChatFlowConfig.identityTokenProvider = function (visitorId) {…}` | Returns the token (or a Promise of it). Called after the visitor is registered, every 10 minutes, and again if the visitor id changes. **New:** it receives the visitor id as its argument; providers written without a parameter keep working. |
| `ChatFlow.getVisitorId()` | **New.** The ChatFlow visitor id (`v_<uuid>`), or `null` until the visitor has been registered with ChatFlow on this page load. |
| `ChatFlow.onVisitorId(function (id) {…})` | **New.** Calls you at once if the id is known, and again whenever it changes. |
| `ChatFlowConfig.onVisitorId = function (id) {…}` | **New.** Same, set before the script loads (the script is usually `async`, so `window.ChatFlow` may not exist yet). |

Do not read `localStorage["cf_vid_<widgetId>"]`: it is an internal key, and a first-time visitor has none until registration finishes. The id returned here is the one ChatFlow sends to Helply as `externalVisitorId`.

**Helply identity token.** Helply only trusts a token your backend signs, and its `vid` claim must equal the visitor id above (a token for another visitor is ignored). Because the id exists only after the widget loads, mint the token in the provider:

```html
<script>
  window.ChatFlowConfig = {
    widgetId: "cf_xxxxxxxxxxxx",
    identityTokenProvider: function (visitorId) {
      // your own endpoint; it calls Helply POST /v1/identity/tokens with {userId, name, visitorId}
      return fetch("/api/helply-token?visitorId=" + encodeURIComponent(visitorId), { credentials: "include" })
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (j) { return j && j.token; });   // falsy = anonymous
    },
  };
</script>
<script src="https://your-api.com/widget/chatflow.js" async></script>
```

Your endpoint must bind the token to the id it is given only for the customer who is logged in; Helply tokens live at most 15 minutes, and the widget re-calls the provider every 10. If you sign tokens yourself instead of calling Helply, put the id in the `vid` claim. To fetch the token only once, use `ChatFlow.onVisitorId(function (id) { …; ChatFlow.identify(token); })` instead.

The widget passes the token to `POST /api/v1/widget/visitor/identify` (visitor token, body `{ "identityToken": "…" }`); ChatFlow stores it on the visitor, never returns or logs it, and forwards it to Helply with each relayed message.

---

*Last updated: Phase 4 — Widget Public Endpoints*

---

## Socket.IO — Real-time Event Reference

> **Connection URL:** `ws://your-api-url` (same host as REST API)
> **Transport:** WebSocket (falls back to polling)
> **Auth:** Pass JWT in handshake — `{ auth: { token: "<jwt>" } }`

### Authentication

| Token type | Who sends it | How to get it |
|---|---|---|
| `visitorToken` | Widget snippet | `POST /api/v1/widget/visitor` |
| Agent JWT | Dashboard / mobile app | `POST /api/v1/auth/login` |
| Tenant JWT | Dashboard owner | `POST /api/v1/auth/login` |

Tenant tokens are automatically resolved to their owner agent record server-side.

**Connection example (visitor):**
```js
import { io } from "socket.io-client";
const socket = io("http://your-api-url", {
  auth: { token: visitorToken },
  transports: ["websocket"],
});
```

**Connection example (agent/dashboard):**
```js
const socket = io("http://your-api-url", {
  auth: { token: agentAccessToken },
  transports: ["websocket"],
});
```

---

### Room Structure

| Room | Who joins | Purpose |
|---|---|---|
| `tenant:{tenantId}` | All active agents of a tenant | New conversations, presence, dashboard updates |
| `conversation:{conversationId}` | Visitor in that convo + assigned agent | Messages, typing, read receipts |
| `agent:{agentId}` | Individual agent | Targeted events (e.g. assigned to you) |

---

## Visitor → Server Events

### `visitor:join`
Join an existing conversation room on reconnect.

**Payload**
```json
{ "conversationId": "699f3e83d56981bc3cb29aef" }
```

**Server emits back to visitor**
```json
// event: visitor:joined
{ "conversationId": "699f3e83d56981bc3cb29aef" }
```

---

### `visitor:message`
Send a message. Creates a new conversation if one doesn't exist.

**Payload**
```json
{
  "content": "Hi, I need help with my order!",
  "widgetId": "cf_rR30Hgz0FZXdj",
  "conversationId": "699f3e83..." // optional — omit to start a new conversation
}
```

> **Flood control (2026-09-21).** Limits per visitor (not per connection): a burst of 8 then 20/min; at most 3 new conversations then 6/hour; and 300/min across all visitors of one property. A refused message is **not stored** and the sender gets:
> ```json
> // event: visitor:message_rejected
> { "reason": "rate_limited" | "too_many_conversations" | "too_long", "retryAfterMs": 3000, "clientId": "<echo of the payload clientId>" }
> ```
> Send an optional `clientId` (any string ≤ 64 chars) with the message; it is only echoed back in a rejection so the client can un-render that exact optimistic bubble. `content` is at most 5,000 characters; a socket frame over 64 KB drops the connection. Typing/presence/read events are throttled per connection (dropped silently). Offline agents are emailed/pushed at most **once per conversation per 5 minutes** (`NOTIFY_COOLDOWN_MS`) instead of on every message. The REST `POST /messages` from a visitor shares the same per-visitor limit and returns `429` `{ code: "RATE_LIMITED", retryAfterMs }` with a `Retry-After` header.

**Server emits to `conversation:{id}` and `tenant:{id}`**
```json
// event: message:new
{
  "message": {
    "_id": "...",
    "conversationId": "699f3e83...",
    "senderId": "v_b12c5183-...",
    "senderType": "visitor",
    "type": "text",
    "content": "Hi, I need help with my order!",
    "attachments": [],
    "isRead": false,
    "createdAt": "2026-02-25T18:10:00.000Z"
  },
  "conversationId": "699f3e83..."
}
```

**Server emits to `tenant:{id}` (agents only) when conversation is NEW**
```json
// event: conversation:new
{
  "conversation": {
    "_id": "699f3e83...",
    "status": "pending",
    "subject": "Hi, I need help with my order!",
    "unreadByAgent": 1,
    "createdAt": "..."
  },
  "visitor": {
    "visitorId": "v_b12c5183-...",
    "metadata": { "name": null, "email": null, "phone": null },
    "browser": "Chrome",
    "currentPage": "https://mysite.com/shop"
  }
}
```

> If `autoResponse` is enabled and no agent is online, the server also emits a `message:new` with `isAutoResponse: true`.

---

### `visitor:typing`
Inform agents that the visitor is typing.

**Payload**
```json
{ "conversationId": "699f3e83...", "isTyping": true }
```

**Server forwards to `conversation:{id}`**
```json
// event: visitor:typing
{ "conversationId": "699f3e83...", "isTyping": true }
```

---

### `visitor:read`
Mark agent messages as read and reset visitor unread counter.

**Payload**
```json
{ "conversationId": "699f3e83..." }
```

**Server emits to `conversation:{id}`**
```json
// event: message:read
{ "conversationId": "699f3e83...", "readBy": "visitor" }
```

---

## Agent → Server Events

### `agent:join`
Called once on dashboard load. Joins tenant room + personal agent room. Sets agent `isOnline: true`.

**Payload:** *(none)*

**Server emits back to agent**
```json
// event: agent:joined
{ "agentId": "699f339a...", "tenantId": "699f339a..." }
```

**Server emits to other agents in `tenant:{id}`**
```json
// event: agent:online
{ "agentId": "699f339a...", "tenantId": "699f339a..." }
```

---

### `agent:join_conversation`
Agent opens a conversation on the dashboard. Joins the conversation room and marks visitor messages as read.

**Payload**
```json
{ "conversationId": "699f3e83..." }
```

**Server emits back to agent**
```json
// event: agent:conversation_joined
{ "conversationId": "699f3e83..." }
```

**Server emits to `conversation:{id}` (visitor gets read receipt)**
```json
// event: message:read
{ "conversationId": "699f3e83...", "readBy": "agent" }
```

---

### `agent:message`
Send a reply. If conversation was `pending`, this flips it to `open` and auto-assigns the agent.

**Payload**
```json
{
  "conversationId": "699f3e83...",
  "content": "Hi! I'd be happy to help. What's your order number?"
}
```

**Server emits to `conversation:{id}`**
```json
// event: message:new
{
  "message": {
    "_id": "...",
    "conversationId": "699f3e83...",
    "senderId": "699f339a...",
    "senderType": "agent",
    "type": "text",
    "content": "Hi! I'd be happy to help. What's your order number?",
    "isRead": false,
    "createdAt": "...",
    "agent": { "name": "Kevin Afenyo", "avatar": null }
  },
  "conversationId": "699f3e83..."
}
```

**Server emits to `tenant:{id}` if status changed from pending→open**
```json
// event: conversation:updated
{ "conversationId": "699f3e83...", "status": "open", "assignedAgentId": "699f339a..." }
```

---

### `agent:typing`
Inform visitor that the agent is typing.

**Payload**
```json
{ "conversationId": "699f3e83...", "isTyping": true }
```

**Server forwards to `conversation:{id}`**
```json
// event: agent:typing
{ "conversationId": "699f3e83...", "agentId": "699f339a...", "isTyping": true }
```

---

### `agent:read`
Mark visitor messages as read explicitly (e.g. agent scrolled to bottom).

**Payload**
```json
{ "conversationId": "699f3e83..." }
```

**Server emits to `conversation:{id}`**
```json
// event: message:read
{ "conversationId": "699f3e83...", "readBy": "agent", "agentId": "699f339a..." }
```

---

### `agent:assign`
Assign a conversation to self or another agent. Uses atomic DB update to prevent race conditions.

**Payload**
```json
{
  "conversationId": "699f3e83...",
  "assignToAgentId": "699f3748..." // optional — omit to assign to self
}
```

**Server emits to `tenant:{id}`**
```json
// event: conversation:updated
{ "conversationId": "699f3e83...", "status": "open", "assignedAgentId": "699f3748..." }
```

**If already assigned, server emits back to requesting agent only**
```json
// event: conversation:assign_failed
{ "conversationId": "...", "reason": "Already assigned", "assignedAgentId": "..." }
```

**If assigning to another agent, server emits to `agent:{targetAgentId}`**
```json
// event: conversation:assigned_to_you
{ "conversationId": "699f3e83...", "assignedBy": "699f339a..." }
```

---

### `agent:close`
Close a conversation.

**Payload**
```json
{ "conversationId": "699f3e83..." }
```

**Server emits to `conversation:{id}`**
```json
// event: conversation:closed
{ "conversationId": "699f3e83...", "closedBy": "699f339a...", "closedAt": "..." }
```

**Server emits to `tenant:{id}`**
```json
// event: conversation:updated
{ "conversationId": "699f3e83...", "status": "closed" }
```

---

## Server → Client Events (Summary)

| Event | Emitted to | Trigger |
|---|---|---|
| `visitor:joined` | visitor | After `visitor:join` |
| `agent:joined` | agent | After `agent:join` |
| `message:new` | `conversation:{id}` + `tenant:{id}` | Any new message |
| `message:read` | `conversation:{id}` | Either side reads messages |
| `conversation:new` | `tenant:{id}` | First visitor message |
| `conversation:updated` | `tenant:{id}` | Status/assignment change |
| `conversation:closed` | `conversation:{id}` | Agent closes conversation |
| `conversation:assigned_to_you` | `agent:{id}` | Conversation assigned to agent |
| `conversation:assign_failed` | requesting agent socket | Assignment race condition |
| `visitor:typing` | `conversation:{id}` | Visitor typing indicator |
| `agent:typing` | `conversation:{id}` | Agent typing indicator |
| `agent:online` | `tenant:{id}` | Agent connects |
| `agent:offline` | `tenant:{id}` | Agent disconnects |

---

*Last updated: Phase 5 — Socket.IO Real-time Engine*

---

## Conversation Routes `/api/v1/conversations`

> All routes require `Authorization: Bearer <access_token>` (agent or tenant token)

---

### `GET /api/v1/conversations`
List all conversations for the tenant. Supports filtering, search, and pagination.

**Query Parameters**
| Param | Type | Description |
|---|---|---|
| `status` | string | Filter: `pending`, `open`, `closed` |
| `assignedTo` | string | `me`, `unassigned`, or a specific `agentId` |
| `propertyId` | string | Filter by property |
| `search` | string | Case-insensitive search on subject |
| `page` | number | Page number (default: `1`) |
| `limit` | number | Results per page (default: `20`) |

**Response `200`**
```json
{
  "status": "success",
  "message": "Success",
  "data": {
    "conversations": [
      {
        "_id": "699f3e83d56981bc3cb29aef",
        "status": "open",
        "subject": "Hi, I need help with my order!",
        "unreadByAgent": 1,
        "unreadByVisitor": 0,
        "createdAt": "2026-02-25T18:25:07.150Z",
        "updatedAt": "2026-02-25T18:35:20.206Z",
        "visitorId": {
          "visitorId": "v_b12c5183-...",
          "metadata": { "name": null, "email": null, "phone": null },
          "browser": null,
          "currentPage": null,
          "lastSeen": "2026-02-25T18:25:07.150Z"
        },
        "assignedAgentId": {
          "_id": "699f339a...",
          "name": "Kevin Afenyo",
          "email": "kevin@techknowslogic.com",
          "avatar": null
        },
        "propertyId": {
          "name": "Techknowslogic Main Site",
          "widgetId": "cf_rR30Hgz0FZXdj"
        }
      }
    ],
    "pagination": {
      "page": 1,
      "limit": 20,
      "total": 1,
      "totalPages": 1
    }
  }
}
```

---

### `GET /api/v1/conversations/:conversationId`
Get a single conversation with fully populated visitor, agent, and property details.

**Response `200`**
```json
{
  "status": "success",
  "data": {
    "conversation": {
      "_id": "699f3e83...",
      "status": "open",
      "subject": "Hi, I need help with my order!",
      "unreadByAgent": 0,
      "unreadByVisitor": 0,
      "visitorId": {
        "visitorId": "v_b12c5183-...",
        "metadata": { "name": null, "email": null, "phone": null },
        "browser": null,
        "os": null,
        "currentPage": null,
        "geo": { "country": null, "city": null },
        "firstSeen": "2026-02-25T18:25:07.150Z",
        "lastSeen": "2026-02-25T18:25:07.150Z"
      },
      "assignedAgentId": {
        "_id": "699f339a...",
        "name": "Kevin Afenyo",
        "email": "kevin@techknowslogic.com",
        "avatar": null,
        "isOnline": false
      },
      "propertyId": {
        "name": "Techknowslogic Main Site",
        "widgetId": "cf_rR30Hgz0FZXdj",
        "domain": "techknowslogic.com",
        "settings": { "color": "#10b981", "position": "bottom-left", ... }
      }
    }
  }
}
```

**Error Responses**
| Code | Message |
|---|---|
| `404` | `Conversation not found` |

---

### `PUT /api/v1/conversations/:conversationId/assign`
Assign a conversation to an agent. Uses an atomic update to prevent race conditions — by default only assigns if currently unassigned. Pass `force: true` to reassign.

**Request Body**
```json
{
  "agentId": "699f339a2105a2f3aa77cd53",
  "force": false
}
```

**Response `200`**
```json
{
  "status": "success",
  "message": "Conversation assigned successfully",
  "data": {
    "conversation": {
      "_id": "699f3e83...",
      "status": "open",
      "assignedAgentId": {
        "_id": "699f339a...",
        "name": "Kevin Afenyo",
        "email": "kevin@techknowslogic.com",
        "avatar": null
      },
      ...
    }
  }
}
```

**Error Responses**
| Code | Message |
|---|---|
| `400` | `Conversation is already assigned. Use force:true to reassign.` |
| `404` | `Conversation not found` |
| `404` | `Agent not found or not active` |

---

### `PUT /api/v1/conversations/:conversationId/close`
Close an open or pending conversation.

**Response `200`**
```json
{
  "status": "success",
  "message": "Conversation closed",
  "data": {
    "conversation": { "_id": "...", "status": "closed", "closedAt": "2026-02-25T18:40:00.000Z", ... }
  }
}
```

**Error Responses**
| Code | Message |
|---|---|
| `404` | `Conversation not found or already closed` |

---

### `PUT /api/v1/conversations/:conversationId/reopen`
Reopen a closed conversation.

**Response `200`**
```json
{
  "status": "success",
  "message": "Conversation reopened",
  "data": {
    "conversation": { "_id": "...", "status": "open", "closedAt": null, ... }
  }
}
```

**Error Responses**
| Code | Message |
|---|---|
| `404` | `Conversation not found or not closed` |

---

### `GET /api/v1/conversations/:conversationId/messages`
Get paginated messages for a conversation (agent-side). Automatically marks visitor messages as read and resets the agent's unread counter.

**Query Parameters**
| Param | Default | Description |
|---|---|---|
| `page` | `1` | Page number |
| `limit` | `30` | Messages per page |
| `since` | — | ISO datetime — returns only messages **after** this timestamp (for reconnect catch-up). Note: `pagination.total` reflects the full count of all messages, not the filtered count. |

**Response `200`**
```json
{
  "status": "success",
  "data": {
    "messages": [
      {
        "_id": "699f3e83...",
        "conversationId": "699f3e83...",
        "tenantId": "699f339a...",
        "senderId": "v_b12c5183-...",
        "senderType": "visitor",
        "type": "text",
        "content": "Hi, I need help with my order!",
        "attachments": [],
        "isRead": true,
        "readAt": "2026-02-25T18:36:00.000Z",
        "createdAt": "2026-02-25T18:25:07.154Z"
      }
    ],
    "pagination": {
      "page": 1,
      "limit": 30,
      "total": 4,
      "totalPages": 1
    }
  }
}
```

---

## Message Routes `/api/v1/messages`

---

### `POST /api/v1/messages`
Send a message via REST. This is the **Socket.IO fallback** — use the socket for real-time delivery. Accepts both agent tokens and visitor tokens.

**Headers**
```
Authorization: Bearer <agentToken>   — for agent/owner sending
Authorization: Bearer <visitorToken> — for visitor sending
```

**Request Body**
```json
{
  "conversationId": "699f3e83...",
  "content": "This is a REST fallback message",
  "type": "text"
}
```

**Validation**
- `conversationId` — required
- `content` — required, non-empty
- `type` — optional, `text` | `image` | `file` (default: `text`)

**Behaviour**
- If sent by an **agent**: marks conversation as `open` on first reply, auto-assigns agent if `pending`
- If sent by a **visitor**: must send their `visitorToken` — the `conversationId` must belong to that visitor

**Response `201`**
```json
{
  "status": "success",
  "message": "Message sent",
  "data": {
    "message": {
      "_id": "699f4a12...",
      "conversationId": "699f3e83...",
      "tenantId": "699f339a...",
      "senderId": "699f339a...",
      "senderType": "agent",
      "type": "text",
      "content": "REST fallback reply from agent",
      "attachments": [],
      "isRead": false,
      "readAt": null,
      "createdAt": "2026-02-25T18:36:13.968Z"
    }
  }
}
```

**Error Responses**
| Code | Message |
|---|---|
| `400` | `conversationId is required` |
| `400` | `content is required` |
| `404` | `Conversation not found or closed` |
| `404` | `Visitor not found` |

---

### `PUT /api/v1/messages/:messageId/read`
Mark a specific message as read. Agent/tenant tokens only.

**Response `200`**
```json
{
  "status": "success",
  "message": "Message marked as read",
  "data": {
    "message": {
      "_id": "...",
      "isRead": true,
      "readAt": "2026-02-25T18:40:00.000Z",
      ...
    }
  }
}
```

**Error Responses**
| Code | Message |
|---|---|
| `404` | `Message not found` |

---

*Last updated: Phase 6 — Conversations & Messages REST API*

---

## Upload Routes `/api/v1/upload`

> **Pro plan only** — file/image uploads are a paid feature.
> Accepts both agent tokens (dashboard) and visitor tokens (widget).

### Setup — Cloudinary Environment Variables
```
CLOUDINARY_CLOUD_NAME=your_cloud_name
CLOUDINARY_API_KEY=your_api_key
CLOUDINARY_API_SECRET=your_api_secret
```

---

### `POST /api/v1/upload`
Upload a file or image attachment and create a message in a conversation.

**Headers**
```
Authorization: Bearer <agentToken>    — for agent/owner sending
Authorization: Bearer <visitorToken>  — for visitor sending
Content-Type: multipart/form-data
```

**Form Fields**
| Field | Required | Description |
|---|---|---|
| `file` | ✅ | The file to upload |
| `conversationId` | ✅ | Conversation to attach the message to |
| `content` | — | Optional caption/text alongside the file |

**Allowed File Types**
| Category | MIME types | Max size |
|---|---|---|
| Images | `image/jpeg`, `image/png`, `image/gif`, `image/webp` | 5 MB |
| Documents | `application/pdf`, `.doc`, `.docx`, `.xls`, `.xlsx`, `text/plain`, `text/csv` | 10 MB |

**Cloudinary Organisation**
Files are stored under: `chatflow/{tenantId}/images/` or `chatflow/{tenantId}/files/`
Images receive automatic quality and format optimisation (`quality: auto`, `fetch_format: auto`).

**Response `201`**
```json
{
  "status": "success",
  "message": "File uploaded and message sent",
  "data": {
    "message": {
      "_id": "699f4c22...",
      "conversationId": "699f3e83...",
      "tenantId": "699f339a...",
      "senderId": "699f339a...",
      "senderType": "agent",
      "type": "image",
      "content": "Here is the screenshot",
      "attachments": [
        {
          "url": "https://res.cloudinary.com/your-cloud/image/upload/chatflow/.../filename.jpg",
          "publicId": "chatflow/699f339a.../images/abc123",
          "type": "image",
          "name": "screenshot.jpg",
          "size": 245760
        }
      ],
      "isRead": false,
      "readAt": null,
      "createdAt": "2026-02-25T19:00:00.000Z"
    }
  }
}
```

**Error Responses**
| Code | Message |
|---|---|
| `400` | `No file uploaded. Use field name 'file'.` |
| `400` | `conversationId is required` |
| `400` | `File type '...' is not allowed` |
| `400` | `Image files must be under 5 MB` |
| `403` | `This feature requires a Pro plan` |
| `404` | `Conversation not found or closed` |
| `404` | `Visitor not found` |

---

### `DELETE /api/v1/upload/:messageId`
Delete an attachment from Cloudinary and clear it from the message. Agent/tenant token only.

**Permission rules:**
- A tenant owner can delete any attachment on their tenant
- An agent can only delete attachments from messages they sent

**Response `200`**
```json
{
  "status": "success",
  "message": "Attachment deleted successfully",
  "data": {
    "message": {
      "_id": "699f4c22...",
      "type": "text",
      "content": "[attachment deleted]",
      "attachments": [],
      ...
    }
  }
}
```

**Error Responses**
| Code | Message |
|---|---|
| `400` | `Message has no attachments` |
| `403` | `You can only delete your own attachments` |
| `404` | `Message not found` |

---

### Socket.IO Integration for File Messages

When a file is uploaded via `POST /api/v1/upload`, the message is saved to the database but **not automatically broadcast via Socket.IO**. The dashboard/widget should listen for HTTP response and emit it themselves, or poll for new messages. In a future phase, the upload endpoint can optionally emit to the conversation room after saving.

The `message:new` event payload for file/image messages looks like:

```json
{
  "message": {
    "_id": "...",
    "conversationId": "...",
    "senderType": "agent",
    "type": "image",
    "content": "Here is the screenshot",
    "attachments": [
      {
        "url": "https://res.cloudinary.com/...",
        "publicId": "chatflow/.../abc123",
        "type": "image",
        "name": "screenshot.jpg",
        "size": 245760
      }
    ],
    "isRead": false,
    "createdAt": "..."
  }
}
```

---

*Last updated: Phase 7 — Media Uploads (Cloudinary)*

---

## Email Notifications (Phase 8)

ChatFlow uses an external email microservice for all transactional emails. Emails are **fire-and-forget** — a failure never blocks an API response or a socket event.

### Microservice Configuration

| Variable | Description | Default |
|---|---|---|
| `EMAIL_SERVICE_URL` | Base URL of the email microservice | `http://localhost:8085` |
| `EMAIL_API_KEY` | API key sent as `x-api-key` header | — |
| `EMAIL_FROM` | Default sender address | `noreply@chatflow.app` |

The service exposes a single endpoint:

```
POST {EMAIL_SERVICE_URL}/send-email
Header: x-api-key: {EMAIL_API_KEY}
Body: { to, subject, html, text, from? }
```

---

### Triggered Email Events

#### 1. Tenant Welcome — on `POST /auth/register`

Sent to the new tenant's email address immediately after successful registration.

**Trigger:** `auth.controller.js → register()`
**Template:** `emailService.sendTenantWelcome(email, name)`

Subject: `Welcome to ChatFlow!`

Content includes a CTA button linking to `{APP_URL}/dashboard`.

---

#### 2. Agent Invite — on `POST /agents/invite`

Sent to the invited agent's email with a tokenised accept link valid for 24 hours.

**Trigger:** `agent.controller.js → inviteAgent()`
**Template:** `emailService.sendAgentInvite(email, name, tenantName, inviteToken)`

Subject: `You're invited to join {tenantName} on ChatFlow`

The accept URL in the email is:
```
{APP_URL}/accept-invite?token={inviteToken}
```

The token is a signed JWT (`agent_invite` type) that encodes `tenantId` and `email`. It is verified server-side in `POST /agents/accept-invite`.

---

#### 3. Password Reset — on `POST /auth/forgot-password`

Sent to the requesting user (tenant or agent) with a reset link valid for 1 hour.

**Trigger:** `auth.controller.js → forgotPassword()`
**Template:** `emailService.sendPasswordReset(email, name, resetToken)`

Subject: `Reset your ChatFlow password`

The reset URL in the email is:
```
{APP_URL}/reset-password?token={resetToken}
```

Anti-enumeration: the API always returns `200` with the same success message regardless of whether the email address exists. The email call is made only when the user is found, but the API response reveals nothing.

---

#### 4. New Conversation Notification — on `visitor:message` (Socket.IO)

Sent to **all offline agents** on the tenant when a visitor sends their first message and no agent is currently online. This avoids spamming agents who are already watching the dashboard. Follow-up messages in the same conversation only notify again after `NOTIFY_COOLDOWN_MS` (default 5 minutes; `0` = every message) — previously *every* message emailed all offline agents.

**Trigger:** `visitor.handler.js → visitor:message` (new conversation path)
**Template:** `emailService.sendNewConversationNotification(agentEmails[], tenantName, subject, visitorMeta, conversationId)`

Subject: `New chat: "{subject}" — {tenantName}`

Content includes visitor identifier (email or name if captured, otherwise "Anonymous visitor"), the conversation subject (first message text, truncated to 80 chars), and a CTA button linking to:
```
{APP_URL}/dashboard/conversations/{conversationId}
```

Supports multiple recipients in a single microservice call (array `to` field) — all offline agents are batched into one request.

---

#### 5. Conversation Assigned — on `agent:assign` (Socket.IO)

Sent to the target agent when a conversation is assigned to them by another agent. Not sent when an agent assigns a conversation to themselves.

**Trigger:** `agent.handler.js → agent:assign` (when `assignToAgentId !== socket.agentId`)
**Template:** `emailService.sendConversationAssigned(email, agentName, assignerName, subject, conversationId)`

Subject: `Conversation assigned to you — ChatFlow`

Content includes the assigner's name, conversation subject, and a CTA button to open the conversation in the dashboard.

---

### Email Service File Reference

| File | Role |
|---|---|
| `src/services/email.service.js` | Core wrapper: `send()` + all 5 template functions |
| `src/config/` | Reads `EMAIL_SERVICE_URL`, `EMAIL_API_KEY`, `EMAIL_FROM` from env |

### `email.service.js` Exports

```js
const emailService = require("./src/services/email.service");

emailService.sendTenantWelcome(email, name)
emailService.sendAgentInvite(email, agentName, tenantName, inviteToken)
emailService.sendPasswordReset(email, name, resetToken)
emailService.sendNewConversationNotification(agentEmails[], tenantName, subject, visitorMeta, conversationId)
emailService.sendConversationAssigned(agentEmail, agentName, assignerName, subject, conversationId)
```

All functions return `{ ok: true, messageId }` on success or `{ ok: false, error }` on failure. Errors are also logged via `console.error` with the `[Email]` prefix. **Callers do not need to await or handle errors** — failures are fully contained inside the service.

---

### Email HTML Design

All emails share a common responsive layout (`layout()` function in `email.service.js`):

- Max width 600px, centered
- Indigo header (`#6366f1`) with the app name
- Clean body with 36px padding
- Call-to-action button in indigo
- Plain-text fallback auto-generated by stripping HTML tags (`stripHtml()`)
- Footer with copyright and link to `{APP_URL}`

---

### Error Handling & Resilience

The `send()` core function uses a `try/catch` around the `fetch` call:

- **Network error** (microservice down): caught, logged as `[Email] Network error`, returns `{ ok: false }`. The caller's flow continues uninterrupted.
- **Microservice 4xx/5xx**: caught from response body, logged as `[Email] Failed to send`, returns `{ ok: false }`.
- **No retry logic** at the service layer — retries should be handled at the microservice or infrastructure level.

---

### Phase 8 Test Results

All 9 tests passed ✅

| # | Test | Result |
|---|---|---|
| 1 | Email microservice health check | ✅ |
| 2 | Direct `POST /send-email` — plain text | ✅ messageId returned |
| 3 | Direct `POST /send-email` — HTML | ✅ accepted array returned |
| 4 | Invalid API key rejected | ✅ 401 |
| 5 | Missing required field rejected | ✅ 400 |
| 6 | Multi-recipient send (array `to`) | ✅ both addresses accepted |
| 7 | `POST /auth/register` triggers welcome email | ✅ fire-and-forget |
| 8 | `POST /auth/forgot-password` triggers reset email | ✅ fire-and-forget |
| 9 | `POST /agents/invite` triggers invite email | ✅ fire-and-forget |

---

*Last updated: Phase 8 — Email Notifications*

---

## Embed Widget — Phase 9

### `chatflow.js`

The self-contained browser widget. A single vanilla JS file — no framework, no build step, no external dependencies except Socket.IO (loaded from CDN at runtime).

**Served at:** `GET /widget/chatflow.js`
**Test page:** `GET /widget/test.html`

---

### Embed Snippet

Paste before `</body>` on any page:

```html
<script>
  window.ChatFlowConfig = { widgetId: "cf_your_widget_id" };
</script>
<script src="https://your-api.chatflow.app/widget/chatflow.js" async></script>
```

#### `ChatFlowConfig` Options

| Option | Type | Required | Default | Description |
|---|---|---|---|---|
| `widgetId` | `string` | ✅ | — | Property widget ID from the dashboard |
| `apiBase` | `string` | — | Auto-detected from script `src` | Override the API base URL |

`apiBase` auto-detects by reading the `src` attribute of the script tag that loaded `chatflow.js`. If the script is loaded dynamically or from a CDN with a different domain, set it explicitly.

---

### Boot Sequence

The widget runs through this sequence automatically on every page load:

```
1. GET /api/v1/widget/init/:widgetId       → load config, colour, welcome message, online status
2. Build DOM                               → inject <style>, render bubble + panel
3. POST /api/v1/widget/visitor             → create or resume visitor session (visitorToken)
4. Load Socket.IO from CDN                 → cdn.socket.io/4.7.5/socket.io.min.js
5. socket.connect({ auth: { token } })     → authenticate visitor socket
6. If returning visitor + conversationId:
     GET /api/v1/widget/conversations/:id/messages  → load history
     socket.emit("visitor:join", { conversationId }) → rejoin room
```

All steps are async and non-blocking. The widget is functional before history loads.

---

### Visitor Identity & Persistence

The widget stores everything in `localStorage`, keyed per `widgetId` so multiple properties on the same page don't collide:

| Key | Value | Description |
|---|---|---|
| `cf_vid_{widgetId}` | `visitorId` string | Persists visitor identity across sessions |
| `cf_vt_{widgetId}` | `visitorToken` JWT | 30-day token for auth on API + socket |
| `cf_cid_{widgetId}` | `conversationId` | Active conversation to rejoin |
| `cf_lts_{widgetId}` | ISO timestamp | Timestamp of last received message (for catch-up) |

On reconnect after a disconnect, the widget uses the `since` query parameter on the messages endpoint to fetch only messages received while offline — no full history reload needed.

---

### Socket.IO Events (Widget Side)

#### Emitted by the Widget

| Event | Payload | When |
|---|---|---|
| `visitor:join` | `{ conversationId }` | On connect, when resuming an existing conversation |
| `visitor:message` | `{ content, widgetId, conversationId?, clientId? }` | When visitor sends a message (rate-limited; see above) |
| `visitor:typing` | `{ conversationId, isTyping: true/false }` | On textarea input (debounced 2s) |
| `visitor:read` | `{ conversationId }` | On panel open, on panel click, after message:new |

#### Received by the Widget

| Event | What the Widget Does |
|---|---|
| `message:new` | Renders the agent message bubble; updates unread badge if panel is closed |
| `agent:typing` | Shows the 3-dot animated typing indicator; auto-hides after 4s |
| `conversation:closed` | Renders system message "This conversation has been closed", disables input |
| `message:read` | Reserved for read tick UI (future) |

---

### UI Components

```
#cf-widget              Root wrapper (appended to <body>)
  #cf-badge             Unread count pill (shown when panel is closed)
  #cf-bubble            FAB toggle button (chat icon / close icon)
  #cf-panel             Sliding chat panel
    #cf-header            Coloured header: agent avatar, name, online status, close button
    #cf-loading           Spinner shown while fetching history
    #cf-messages          Scrollable message list
      #cf-welcome           Welcome text (removed on first message)
      .cf-msg               Message bubble (cf-visitor / cf-agent)
        .cf-msg-bubble
        .cf-msg-time
      .cf-msg-system        Centered system messages (conversation closed, etc.)
      #cf-typing            Animated 3-dot typing indicator
    #cf-footer
      #cf-notice            Yellow warning bar (connection issues)
      #cf-input-row
        #cf-input           Auto-resizing textarea
        #cf-send            Send button
      #cf-branding          "Powered by ChatFlow" (hidden for pro tenants in future)
```

---

### Styling

All CSS is injected into `<head>` as a `<style id="cf-styles">` tag at widget init time. The widget's accent colour (from `config.settings.color`) is substituted throughout. All selectors are scoped to `#cf-widget` and its children — zero risk of polluting the host page's styles.

The panel uses CSS transitions for open/close animation (`scale + translateY + opacity`). On viewports narrower than 480px the panel switches to full-screen mode (100vw × 100vh, no border radius, bottom-anchored).

---

### Reconnection & Resilience

- Socket.IO is configured with `reconnection: true`, up to 10 attempts with a 2-second delay between retries.
- On `disconnect` the notice bar slides in: *"Connection lost. Reconnecting…"*
- On `reconnect` the notice bar hides and the widget fetches missed messages using the `since` catch-up endpoint.
- If Socket.IO CDN fails to load, the UI still renders fully but sends show a "Chat unavailable" notice in the notice bar.
- All `fetch()` calls are wrapped in `.catch()` — network errors show the notice bar but never crash the page.

---

### File Reference

| File | Location | Description |
|---|---|---|
| `chatflow.js` | `public/widget/chatflow.js` | The embeddable widget (35 KB, unminified) |
| `test.html` | `public/widget/test.html` | Dev test page — auto-loads widgetId from API |

Both files served as static assets from `GET /widget/*` via `express.static("public/widget")`.

---

### Phase 9 Test Results

All 9 E2E steps passed ✅

| # | Test | Result |
|---|---|---|
| 1 | `GET /widget/chatflow.js` — served with correct Content-Type | ✅ 200, `text/javascript`, 35 KB |
| 2 | `GET /widget/test.html` — test page served | ✅ 200 |
| 3 | `node --check chatflow.js` — syntax validation | ✅ valid |
| 4 | `GET /widget/init/:widgetId` — config loaded | ✅ name, color, isOnline returned |
| 5 | `POST /widget/visitor` — visitor registered, token issued | ✅ visitorToken 275 chars |
| 6 | Socket.IO connect with visitorToken | ✅ connected |
| 7 | `visitor:message` emitted → `message:new` received | ✅ conversationId created |
| 8 | `GET /widget/conversations/:id/messages` — history fetch | ✅ 1 message returned |
| 9 | Since-based catch-up (reconnect simulation) | ✅ 0 new messages (correct) |

---

## Federated Login — Texify SSO Handoff

Redeem-once SSO handoff so a logged-in Texify user can open a linked ChatFlow
account without re-entering credentials. Not a merged-account system — no
shared session or shared password, just a short-lived server-to-server code
exchange. Texify's api backend links stay entirely in Texify's own database
(`AccountLink` model); ChatFlow never stores anything about the link itself.

### `POST /api/v1/internal/federated-token`
Internal, server-to-server only — called by Texify's `api` backend, never a
browser. Protected by a shared-secret header instead of CORS/JWT.

**Headers**
```
X-Internal-Secret: <shared secret — must match Texify's CHATFLOW_INTERNAL_SECRET>
```

**Request Body**
```json
{
  "tenantEmail": "owner@example.com"
}
```

Looks up a Tenant (owner) or Agent by email. If found, issues a single-use,
2-minute opaque redeem code (in-memory store — see
`src/utils/federatedTokenStore.js`; a restart wipes unredeemed codes, an
accepted tradeoff mirroring Texify's own idempotency store).

**Response `200`**
```json
{
  "status": "success",
  "message": "Federated token issued",
  "data": { "code": "<opaque redeem code>" }
}
```

**Response `401`** — missing/incorrect `X-Internal-Secret` header.

**Response `404`** — no matching Tenant/Agent for `tenantEmail`. Distinct
`not_linked` code so the Texify side can render "no ChatFlow account linked
yet" instead of a raw error:
```json
{
  "status": "error",
  "code": "not_linked",
  "message": "No ChatFlow account found for this email"
}
```

---

### `POST /api/v1/internal/provision-tenant`
Internal, server-to-server only (same `X-Internal-Secret` header as above).
Lets Texify create a ChatFlow owner account for a user who has none, so the
Texify portal can offer "Create ChatFlow account" in one click.

**Request Body**
```json
{ "email": "owner@example.com", "name": "Owner Name" }
```

Creates a Tenant plus its owner Agent on the Free plan. The account has **no
usable password** (a random one nobody sees): the owner signs in through the
federated handoff above, and can set a real password with the normal
forgot-password flow if they later want the mobile app. Idempotent: an email
that already belongs to a Tenant **or an Agent** is left untouched.

An optional `password` (8-72 chars) sets the account's REAL password — this is the plaintext the
user just typed into Texify, forwarded once over this authenticated channel and never stored by
Texify itself; the owner can then log into ChatFlow's own site/app with it immediately. Omit it and
a random, unusable password is set instead (the original behavior — sign-in only via the federated
handoff above).

**Response `200`** — `{ "data": { "created": true } }` for a new account,
`{ "data": { "created": false } }` when the email already exists.
**Response `400`** — invalid email / missing name / password too short. **`401`** — bad secret.

---

### `POST /api/v1/internal/verify-credentials`
Internal, server-to-server only (same `X-Internal-Secret` header), and additionally rate-limited
like `/auth/login` — a shared-secret leak must not turn this into an unthrottled password-guessing
oracle. Checks an email/password the same way `/auth/login` does (tenant first, then agent) and
reports only whether it matched. Used by Texify's "sign in with ChatFlow" flow: Texify never stores
this password, only forwards it here once per attempt.

**Request Body**
```json
{ "email": "owner@example.com", "password": "..." }
```

**Response `200`** — `{ "data": { "valid": true, "role": "owner"|"admin"|"agent", "name": "...", "ownerEmail": "..." } }`.
`ownerEmail` is always the ChatFlow TENANT's email, even when `email` was an agent's — this is the
key Texify uses to find-or-create the mirrored Organization. **Response `401`** — identical generic
message (`"Invalid ChatFlow email or password"`) whether the email doesn't exist, the password is
wrong, or the account/agent is inactive/pending — never reveals which.

---

### `POST /api/v1/internal/agents-for-tenant`
Internal, server-to-server only. Given a tenant OWNER's email (not an agent's — returns `404` for
one), returns the tenant's name plus its full agent roster (owner included), for Texify to mirror
into its own Organization/User model.

**Request Body:** `{ "email": "owner@example.com" }`
**Response `200`:** `{ "data": { "tenant": {"name","email"}, "agents": [{"name","email","role","status"}] } }`

---

### `POST /api/v1/internal/texify-link-established`
Internal, server-to-server only. Texify calls this once it has created/confirmed a federated link
for a ChatFlow identity (owner or agent email) — resolves to the owning tenant either way and sets
`Tenant.texifyLinked = true`. This flag is the only thing that gates whether a later agent
invite/role-change/remove pushes a roster update to Texify (`POST /internal/chatflow/sync-org` on
Texify's side — see `texifySync.service.js`). Idempotent, always `200`.

**Request Body:** `{ "email": "owner-or-agent@example.com" }`

---

### `POST /api/v1/auth/sso-exchange`
Public. Redeems a code minted by `/api/v1/internal/federated-token` above and
returns the same token shape as `/api/v1/auth/login` (reuses the login
controller's `buildTokens()` helper — no duplicated token-issuance logic).
Rate-limited alongside the other auth-adjacent routes (`authLimiter`).

**Request Body**
```json
{
  "code": "<opaque redeem code>"
}
```

**Response `200`**
```json
{
  "status": "success",
  "message": "Login successful",
  "data": {
    "user": { "...": "same shape as /auth/login" },
    "userType": "tenant",
    "accessToken": "<jwt_access_token>",
    "refreshToken": "<jwt_refresh_token>"
  }
}
```

**Response `401`** — code missing, unknown, expired (>2 min), or already used
(single-use enforced — redeeming deletes the code immediately regardless of
outcome).

> **Note:** This endpoint only performs the exchange. The ChatFlow web
> dashboard's own `/sso?code=...` landing route (separate task, not built
> here) is expected to call this endpoint from its own backend-for-frontend
> once it exists, then store the returned tokens the same way a normal login
> would.

---

*Last updated: Federated Login — Texify SSO Handoff*

---

## Billing (Pro plan) — `/api/v1/billing`

Owner/admin only (Bearer JWT). Billing returns `503 BILLING_UNAVAILABLE` until prices and Conduit credentials are configured. Amounts are integer **pesewas**, set server-side from `BILLING_PRICES_PESEWAS`; the client only chooses a `term`.

| Method | Path | Notes |
|---|---|---|
| GET | `/billing/plans` | Price list, payment methods, and `current` `{ plan, planExpiresAt, effectivePlan, proEndsAt }` |
| POST | `/billing/checkout` | Header `Idempotency-Key` (8–100 chars) required. Body `{ term: "1m"\|"3m"\|"12m", method: "momo"\|"card", phone?, network?: "MTN"\|"TELECEL"\|"AT" }`. `201 { payment }`. Errors: `409 PAYMENT_IN_PROGRESS`, `409 ALREADY_PRO_NO_EXPIRY`, `422 PAYMENT_REJECTED`, `502 PROVIDER_UNAVAILABLE` (retryable, same key is safe) |
| POST | `/billing/checkout/:paymentId/otp` | `{ otpCode }` — only when status is `otp_required` (`422 INVALID_OTP`) |
| GET | `/billing/payments`, `/billing/payments/:paymentId` | History and receipts (`receiptNo`) |
| POST | `/billing/payments/:paymentId/refresh` | Polls Conduit and applies the outcome (fallback if a webhook is late; can take several seconds) |

Payment `status`: `initiated → otp_required? → processing → completed \| failed \| expired \| needs_review`.

### `POST /api/v1/webhooks/conduit`
Server-to-server from Conduit; raw body, `X-Conduit-Signature` (HMAC-SHA256, `CONDUIT_WEBHOOK_SECRET`). Handles `payment.completed` / `payment.failed`; bad signature → 401, everything else → 200.

### Scheduler jobs — `POST /api/v1/cron/billing/{reconcile,expire}`
Header `x-cron-secret: <CRON_SECRET>` (503 if unset). Called by cron-job.org; see `PAYMENTS_PLAN.md` §13. (Not to be confused with `/api/v1/internal/*`, which is the Texify server-to-server surface guarded by `X-Internal-Secret`.)

### Operator admin API — `/api/v1/admin`
Header `x-admin-token: <SUPER_ADMIN_TOKEN>` (503 if unset). `GET /admin/tenants?email=`, `GET /admin/tenants/:id/billing` (plan state, `planChanges`, `payments`), `PATCH /admin/tenants/:id/plan` `{ plan, planExpiresAt?, reason }` (reason required; audited in `PlanChange`).

## Agent property scoping (Pro) — `PUT /api/v1/agents/:agentId/properties`
`{ propertyIds: [] }` (owner/admin, Pro; `[]` = all properties). A scoped agent can view every property's conversations but cannot be assigned to others: assignment attempts return `403 AGENT_NOT_SCOPED_TO_PROPERTY` with a readable message (socket: `conversation:assign_failed { code, reason }`).

## AI auto-reply knowledge base (Pro to add) — `/api/v1/properties/:propertyId/knowledge`
Owner/admin only. Adding needs Pro; listing, searching and removing work on any plan. No AI model is called by these endpoints and they cost no credits.

| Method | Path | Notes |
|---|---|---|
| GET | `/knowledge` | `{ sources: [...], limits }` |
| POST | `/knowledge/text` | `{ title, content }` (pasted text; same title replaces). `201 { source }` |
| POST | `/knowledge/file` | multipart field `file`: `.txt` / `.md` / `.csv`, UTF-8 text, ≤ 1 MB. `415 NOT_TEXT` for binaries, `400 BAD_FILE_TYPE`, `413 TOO_LARGE` |
| POST | `/knowledge/search` | `{ query }` → the excerpts the AI would find (`[]` = it would hand off to a human) |
| DELETE | `/knowledge/:sourceId` | Removes the item and its chunks |

Limits: 20 items and 500 chunks per property (`422 SOURCE_LIMIT` / `CHUNK_LIMIT`). Settings: `PUT /properties/:id` with `settings.aiAutoReply { enabled, fallbackMessage(≤300) }` — enabling needs Pro (`403`); disabling never does.

### Replies written in Helply (server-side poller, no endpoint)
For every property with Helply enabled, the API polls `GET {baseUrl}/v1/relay/replies?since=<cursor>` with the property's relay key: every 4 s (`HELPLY_REPLIES_POLL_MS`) while a chat on the property is `pending`/`open`, every 30 s (`HELPLY_REPLIES_IDLE_MS`) otherwise. A person's reply in Helply (or a held AI reply they approved) is stored as a normal agent message and emitted as `message:new` to the conversation and tenant rooms, with `unreadByVisitor` bumped. It is **never** relayed back to Helply (no `agent_message` event).
- Person's reply: `senderType: "agent"`, `senderId: "helply"`, `isAi: false`, `agent: null`. Approved held AI reply: `senderId: "ai"`, `isAi: true`, `aiKind: "answer"`. The stored message has `helplyReplyId` (the Helply item id); it is unique per conversation, so replays, restarts and several instances store a reply once.
- The cursor is kept on the property (`settings.helply.repliesCursor`, never returned to clients) and only moves forward. A failed poll is logged once and retried with a growing delay (max 60 s); a `401` switches Helply off for the property. `HELPLY_REPLIES_POLL=false` turns the poller off.
- Only chats of the same property are accepted.
- **Typing.** While Helply (or the built-in model) is working, the server re-emits `agent:typing { isTyping: true }` every 3 s (`AI_TYPING_KEEPALIVE_MS`) and always ends with `isTyping: false`, so the widget's 4 s typing timeout never hides it early.
- **Discard rule.** A finished AI reply is dropped (credit refunded) only if the chat was closed, a person was assigned, the AI agent's chat was handed to people, or a person wrote after the visitor's last message. An agent merely being online no longer discards it.

## AI reply credits
- `GET /api/v1/billing/ai-credits` (owner/admin) → `{ available, canPurchase, currency, balance, lowBalanceThreshold, packs: [{ id, name, credits, amountPesewas, perCreditPesewas }], ledger: [{ delta, reason: purchase|admin|reply|refund, balanceAfter, note, createdAt }] }`. `GET /billing/plans` carries the same block as `aiCredits`.
- `POST /api/v1/billing/ai-credits/checkout` (owner/admin, **Pro only** → 403 `PRO_REQUIRED`; `Idempotency-Key` header) `{ packId, method: momo|card, phone?, network? }` → 201 `{ payment }` (`kind: "ai_credits"`, `packId`, `credits`). Packs come from the server's `AI_CREDIT_PACKS`; the client never sends a price. Completion (webhook / `/payments/:id/refresh` / reconcile job) grants the credits exactly once. Errors: 400 `INVALID_PACK`, 403 `PRO_REQUIRED`, 409 `PAYMENT_IN_PROGRESS`/`IDEMPOTENCY_KEY_REUSED`, 422 `PAYMENT_REJECTED`, 503 `BILLING_UNAVAILABLE` (packs not configured).
- `POST /api/v1/admin/tenants/:tenantId/ai-credits` (operator, `x-admin-token`) `{ amount: int ≠ 0, reason }` — grant (+) or remove (−, never below zero); `GET /admin/tenants/:id/billing` now includes `aiCredits { balance, ledger }`.
- AI messages are delivered as normal `message:new` events with `senderType: "agent"`, `senderId: "ai"`, and **`isAi: true`** (also top-level on the event) plus `aiKind: "answer" | "fallback"`. While it is generating, the conversation room receives `agent:typing { agentId: "ai" }`.

### Website knowledge source — `POST /api/v1/properties/:propertyId/knowledge/site/reindex` (owner/admin, Pro)
Starts a background crawl of the property's `domain` and returns `202 { source }` with `status: "indexing"`; poll `GET /knowledge` for `status` (`indexing | ready | failed`), `pagesIndexed`, `note` and `error`. The previous index stays live until the new one is complete, and a failed re-index keeps it. Rules: `https` first (falls back to `http`), same site only, depth 2, ≤ 30 pages, ≤ 512 KB fetched and ≤ 20 kB of text kept per page, 30 s total, respects `robots.txt` (fails closed if it can't be read), never follows query-string URLs. Errors: `400 NO_DOMAIN`, `409 ALREADY_INDEXING`, `429 RATE_LIMITED` (≥ 2 min apart, ≤ 3 per day). Only public websites can be indexed: private/loopback/link-local/metadata addresses, non-80/443 ports, credentials in URLs and cross-domain redirects are refused (`status: "failed"`, "isn't a public website").

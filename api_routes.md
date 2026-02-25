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

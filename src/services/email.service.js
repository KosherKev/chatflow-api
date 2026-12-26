/**
 * EmailService — thin wrapper around the ChatFlow email microservice.
 *
 * Microservice API:
 *   POST  {EMAIL_SERVICE_URL}/send-email
 *   Header: x-api-key: {EMAIL_API_KEY}
 *   Body:   { to, subject, html, text, from? }
 *
 * All methods are fire-and-forget safe:
 * - Errors are caught and logged, never thrown to callers.
 * - The caller always gets back { ok: true } or { ok: false, error }.
 * - This keeps email failures from crashing auth/chat flows.
 */

const BASE_URL    = process.env.EMAIL_SERVICE_URL || "http://localhost:8085";
const API_KEY     = process.env.EMAIL_API_KEY     || "";
const FROM        = process.env.EMAIL_FROM        || "noreply@chatflow.app";
const APP_NAME    = process.env.APP_NAME          || "ChatFlow";
const APP_URL     = process.env.APP_URL           || "http://localhost:3500";

// ── Core send function ─────────────────────────────────────────────────────────

const send = async ({ to, subject, html, text }) => {
  try {
    const res = await fetch(`${BASE_URL}/send-email`, {
      method:  "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key":    API_KEY,
      },
      body: JSON.stringify({
        to,
        subject,
        html,
        text: text || stripHtml(html),
        // Do NOT pass `from` — use the microservice's DEFAULT_FROM_EMAIL.
        // Passing a custom from causes 553 relay rejection if it doesn't match the SMTP account.
      }),
    });

    const data = await res.json();

    if (!res.ok) {
      console.error(`[Email] Failed to send "${subject}" to ${to}:`, data.error);
      return { ok: false, error: data.error };
    }

    console.log(`[Email] Sent "${subject}" → ${Array.isArray(to) ? to.join(", ") : to} (${data.messageId})`);
    return { ok: true, messageId: data.messageId };
  } catch (err) {
    console.error(`[Email] Network error sending "${subject}":`, err.message);
    return { ok: false, error: err.message };
  }
};

// Strip HTML tags for the text fallback
const stripHtml = (html = "") => html.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();

// ── Shared HTML layout ─────────────────────────────────────────────────────────

const layout = (title, body) => `
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0"/>
  <title>${title}</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
           background: #f4f5f7; color: #172b4d; }
    .wrap { max-width: 600px; margin: 40px auto; background: #fff;
            border-radius: 8px; overflow: hidden;
            box-shadow: 0 1px 4px rgba(0,0,0,.10); }
    .header { background: #6366f1; padding: 32px 40px; text-align: center; }
    .header h1 { color: #fff; font-size: 22px; font-weight: 700; letter-spacing: -.3px; }
    .body { padding: 36px 40px; }
    .body p { font-size: 15px; line-height: 1.6; color: #344563; margin-bottom: 16px; }
    .body h2 { font-size: 18px; font-weight: 600; margin-bottom: 12px; color: #172b4d; }
    .btn { display: inline-block; margin: 8px 0 20px; padding: 13px 28px;
           background: #6366f1; color: #fff; text-decoration: none;
           border-radius: 6px; font-size: 15px; font-weight: 600; }
    .code { display: inline-block; background: #f4f5f7; border: 1px solid #dfe1e6;
            border-radius: 4px; padding: 10px 18px; font-size: 22px; font-weight: 700;
            letter-spacing: 4px; color: #172b4d; margin: 8px 0 20px; }
    .divider { border: none; border-top: 1px solid #ebecf0; margin: 24px 0; }
    .footer { padding: 20px 40px; text-align: center; font-size: 12px; color: #97a0af; }
    .footer a { color: #6366f1; text-decoration: none; }
  </style>
</head>
<body>
  <div class="wrap">
    <div class="header"><h1>${APP_NAME}</h1></div>
    <div class="body">${body}</div>
    <div class="footer">
      &copy; ${new Date().getFullYear()} ${APP_NAME} &mdash; 
      <a href="${APP_URL}">chatflow.app</a>
    </div>
  </div>
</body>
</html>`;

// ── Email templates ────────────────────────────────────────────────────────────

/**
 * 1. Tenant welcome email — sent on register
 */
const sendTenantWelcome = (tenantEmail, tenantName) =>
  send({
    to:      tenantEmail,
    subject: `Welcome to ${APP_NAME}!`,
    html: layout(
      `Welcome to ${APP_NAME}`,
      `
      <h2>Welcome aboard, ${tenantName} 👋</h2>
      <p>Your ${APP_NAME} account is ready. Start chatting with your visitors in minutes.</p>
      <p>Add the widget to your website by copying the embed snippet from your dashboard.</p>
      <a class="btn" href="${APP_URL}/dashboard">Go to Dashboard</a>
      <hr class="divider"/>
      <p style="font-size:13px;color:#97a0af;">
        If you didn't create this account, you can safely ignore this email.
      </p>
      `
    ),
  });

/**
 * Email confirmation link (signup, resend, or claiming an address held by a stale unconfirmed account).
 */
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

const sendEmailVerification = (email, name, verifyUrl) => {
  const who = name || "there";
  const text = [
    `Hi ${who}, welcome to ${APP_NAME}. Please confirm this is your email address so you can invite teammates, manage billing and receive chat notifications.`,
    "",
    `Confirm my email: ${verifyUrl}`,
    "",
    `This link works for 48 hours. If you did not create a ${APP_NAME} account, ignore this email: without confirmation, nobody can use your address for these.`,
    "",
    `The ${APP_NAME} team`,
  ].join("\n");
  return send({
    to: email,
    subject: `Confirm your email for ${APP_NAME}`,
    text,
    html: layout(
      `Confirm your email`,
      `
      <p>Hi ${esc(who)}, welcome to ${APP_NAME}. Please confirm this is your email address so you can invite teammates, manage billing and receive chat notifications.</p>
      <a class="btn" href="${esc(verifyUrl)}">Confirm my email</a>
      <p>This link works for 48 hours.</p>
      <hr class="divider"/>
      <p style="font-size:13px;color:#97a0af;">
        If you did not create a ${APP_NAME} account, ignore this email: without confirmation, nobody can use your address for these.
      </p>
      <p>The ${APP_NAME} team</p>
      `
    ),
  });
};

/**
 * 2. Agent invite email — sent when an owner invites a new agent
 */
const sendAgentInvite = (agentEmail, agentName, tenantName, inviteToken) => {
  const acceptUrl = `chatflow://accept-invite?token=${inviteToken}`;
  return send({
    to:      agentEmail,
    subject: `You're invited to join ${tenantName} on ${APP_NAME}`,
    html: layout(
      `Join ${tenantName} on ${APP_NAME}`,
      `
      <h2>Hi ${agentName},</h2>
      <p><strong>${tenantName}</strong> has invited you to join their team on ${APP_NAME} as a support agent.</p>
      <p>Tap the button below on your mobile device to accept the invitation and set your password. This link expires in <strong>24 hours</strong>.</p>
      <a class="btn" href="${acceptUrl}">Accept Invitation</a>
      <p>Or copy this link and open it on your device:</p>
      <p style="word-break:break-all;font-size:13px;color:#6366f1;">${acceptUrl}</p>
      <hr class="divider"/>
      <p style="font-size:13px;color:#97a0af;">
        If you weren't expecting this invitation, you can safely ignore this email.
      </p>
      `
    ),
  });
};

/**
 * 3. Password reset email — sent on forgot-password
 */
const sendPasswordReset = (email, name, resetToken) => {
  const resetUrl = `${APP_URL}/reset-password?token=${resetToken}`;
  return send({
    to:      email,
    subject: `Reset your ${APP_NAME} password`,
    html: layout(
      `Reset your password`,
      `
      <h2>Password reset request</h2>
      <p>Hi ${name || "there"},</p>
      <p>We received a request to reset the password for your ${APP_NAME} account.</p>
      <p>Click the button below to choose a new password. This link expires in <strong>1 hour</strong>.</p>
      <a class="btn" href="${resetUrl}">Reset Password</a>
      <p>Or paste this link in your browser:</p>
      <p style="word-break:break-all;font-size:13px;color:#6366f1;">${resetUrl}</p>
      <hr class="divider"/>
      <p style="font-size:13px;color:#97a0af;">
        If you didn't request a password reset, you can safely ignore this email. 
        Your password will not be changed.
      </p>
      `
    ),
  });
};

/**
 * 4. New conversation notification — sent to agents when a visitor starts a chat
 *    (Only fires when no agent is online — avoids spamming active dashboards)
 */
const sendNewConversationNotification = (agentEmails, tenantName, subject, visitorMeta, conversationId) => {
  const deepLink = `chatflow://conversations/${conversationId}`;
  const visitorLabel = visitorMeta?.email || visitorMeta?.name || "Anonymous visitor";

  return send({
    to:      agentEmails,
    subject: `New chat: "${subject}" — ${tenantName}`,
    html: layout(
      `New conversation`,
      `
      <h2>New conversation waiting</h2>
      <p>A visitor has started a chat on <strong>${tenantName}</strong> and no one is online.</p>
      <table style="width:100%;border-collapse:collapse;margin:16px 0;">
        <tr>
          <td style="padding:8px 0;color:#97a0af;font-size:13px;width:120px;">Visitor</td>
          <td style="padding:8px 0;font-size:14px;">${visitorLabel}</td>
        </tr>
        <tr>
          <td style="padding:8px 0;color:#97a0af;font-size:13px;">First message</td>
          <td style="padding:8px 0;font-size:14px;">"${subject}"</td>
        </tr>
      </table>
      <a class="btn" href="${deepLink}">Open in ChatFlow App</a>
      <p style="margin-top:12px;font-size:13px;color:#97a0af;">Tap this button on your mobile device to open the conversation directly in the app.</p>
      `
    ),
  });
};

/**
 * 5. Conversation assigned notification — sent to an agent when assigned to them
 */
const sendConversationAssigned = (agentEmail, agentName, assignerName, subject, conversationId) => {
  const dashboardUrl = `${APP_URL}/dashboard/conversations/${conversationId}`;
  return send({
    to:      agentEmail,
    subject: `Conversation assigned to you — ${APP_NAME}`,
    html: layout(
      `Conversation assigned`,
      `
      <h2>Hi ${agentName},</h2>
      <p><strong>${assignerName}</strong> has assigned a conversation to you.</p>
      <table style="width:100%;border-collapse:collapse;margin:16px 0;">
        <tr>
          <td style="padding:8px 0;color:#97a0af;font-size:13px;width:120px;">Subject</td>
          <td style="padding:8px 0;font-size:14px;">"${subject}"</td>
        </tr>
      </table>
      <a class="btn" href="${dashboardUrl}">Open Conversation</a>
      `
    ),
  });
};

/**
 * 6. Visitor issue report — sent to the tenant when a visitor uses the
 *    widget's "Report an issue" action (audit F-15). v1: email is the only
 *    delivery channel — no in-app admin queue yet.
 */
const sendVisitorReport = (agentEmails, tenantName, message, visitorMeta, conversationId) => {
  const visitorLabel = visitorMeta?.email || visitorMeta?.name || "Anonymous visitor";
  const deepLink = conversationId ? `chatflow://conversations/${conversationId}` : null;

  return send({
    to:      agentEmails,
    subject: `Issue reported by a visitor — ${tenantName}`,
    html: layout(
      `Visitor reported an issue`,
      `
      <h2>A visitor reported an issue</h2>
      <table style="width:100%;border-collapse:collapse;margin:16px 0;">
        <tr>
          <td style="padding:8px 0;color:#97a0af;font-size:13px;width:120px;">Visitor</td>
          <td style="padding:8px 0;font-size:14px;">${visitorLabel}</td>
        </tr>
        ${conversationId ? `
        <tr>
          <td style="padding:8px 0;color:#97a0af;font-size:13px;">Conversation</td>
          <td style="padding:8px 0;font-size:14px;">${conversationId}</td>
        </tr>` : ""}
      </table>
      <p style="white-space:pre-wrap;">${message.replace(/[<>&]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;" }[c]))}</p>
      ${deepLink ? `<a class="btn" href="${deepLink}">Open in ChatFlow App</a>` : ""}
      `
    ),
  });
};

const fmtDate = (d) => new Date(d).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });

/**
 * Pro plan lifecycle notice (Phase 3.3). stage: "7d" | "1d" | "expired" | "downgraded".
 * No amounts/prices here — the upgrade screen shows the real price list.
 */
const sendPlanNotice = (tenantEmail, tenantName, stage, { expiresAt, proEndsAt }) => {
  const copy = {
    "7d": {
      subject: `Your ${APP_NAME} Pro plan expires in 7 days`,
      body: `Your Pro plan expires on <strong>${fmtDate(expiresAt)}</strong>. Renew before then to keep attachments, operating hours, auto-response, widget customization and agent scoping without interruption.`,
    },
    "1d": {
      subject: `Your ${APP_NAME} Pro plan expires tomorrow`,
      body: `Your Pro plan expires on <strong>${fmtDate(expiresAt)}</strong>. Renew now so nothing is interrupted.`,
    },
    expired: {
      subject: `Your ${APP_NAME} Pro plan has expired`,
      body: `Your Pro plan ended on <strong>${fmtDate(expiresAt)}</strong>. Pro features stay on for a short grace period until <strong>${fmtDate(proEndsAt)}</strong>. Renew before then to avoid losing them.`,
    },
    downgraded: {
      subject: `Your ${APP_NAME} account is now on the Free plan`,
      body: `Your Pro plan and its grace period have ended, so your account is now on the Free plan. Nothing has been deleted: your conversations, properties and agents are all still there, but Pro features are switched off and you can't add new properties or agents beyond the Free limits. Renew any time to switch Pro features back on.`,
    },
  }[stage];
  if (!copy) return Promise.resolve({ ok: false, error: `unknown stage ${stage}` });
  return send({
    to: tenantEmail,
    subject: copy.subject,
    html: layout(copy.subject, `
      <h2>${copy.subject}</h2>
      <p>Hi ${tenantName || "there"},</p>
      <p>${copy.body}</p>
      <a class="btn" href="chatflow://upgrade">Open ${APP_NAME} to renew</a>
    `),
  });
};

/**
 * AI credit balance notice (A6). stage: "low" | "out". Same shape as sendPlanNotice;
 * no prices in the email (the app shows the real pack list).
 */
const sendAiCreditsNotice = (tenantEmail, tenantName, stage, { balance = 0 } = {}) => {
  const copy = {
    low: {
      subject: `Your ${APP_NAME} AI reply credits are running low`,
      body: `You have <strong>${balance}</strong> AI reply credit${balance === 1 ? "" : "s"} left. When they run out, the AI assistant stops answering and visitors get the normal offline flow until an agent replies. Buy another pack to keep it going.`,
    },
    out: {
      subject: `Your ${APP_NAME} AI reply credits have run out`,
      body: `Your AI reply credits are used up, so the AI assistant has stopped answering visitors. They now get the normal offline flow until an agent replies. Buy a credit pack to switch it back on.`,
    },
  }[stage];
  if (!copy) return Promise.resolve({ ok: false, error: `unknown stage ${stage}` });
  return send({
    to: tenantEmail,
    subject: copy.subject,
    html: layout(copy.subject, `
      <h2>${copy.subject}</h2>
      <p>Hi ${tenantName || "there"},</p>
      <p>${copy.body}</p>
      <a class="btn" href="chatflow://ai-credits">Open ${APP_NAME} to buy credits</a>
    `),
  });
};

module.exports = {
  sendEmailVerification,
  sendPlanNotice,
  sendAiCreditsNotice,
  sendTenantWelcome,
  sendAgentInvite,
  sendPasswordReset,
  sendNewConversationNotification,
  sendConversationAssigned,
  sendVisitorReport,
};

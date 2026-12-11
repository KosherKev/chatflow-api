/*!
 * chatflow.js — Self-contained embed widget
 * Phase 9 | ChatFlow Live Chat | v1.1.0
 *
 * Usage:
 *   <script>
 *     window.ChatFlowConfig = { widgetId: "cf_xxxxxxxxxxxx" };
 *   </script>
 *   <script src="https://your-api.chatflow.app/widget/chatflow.js" async></script>
 *
 * Host page API (all optional): ChatFlow.identify(token), ChatFlow.getVisitorId(),
 * ChatFlow.onVisitorId(fn), ChatFlowConfig.identityTokenProvider(visitorId). See api_routes.md,
 * "Widget JavaScript API".
 */
(function (window, document) {
  "use strict";

  // ── Guard: only run once ────────────────────────────────────────────────────
  if (window.__ChatFlow) return;
  window.__ChatFlow = true;

  // ── Config ──────────────────────────────────────────────────────────────────
  var cfg = window.ChatFlowConfig || {};
  var WIDGET_ID  = cfg.widgetId;
  var API_BASE   = cfg.apiBase   || _detectApiBase();
  var SOCKET_IO_CDN = "https://cdn.socket.io/4.7.5/socket.io.min.js";

  if (!WIDGET_ID) {
    console.warn("[ChatFlow] window.ChatFlowConfig.widgetId is required");
    return;
  }

  // Detect API base from the script tag's src if not explicitly configured
  function _detectApiBase() {
    var scripts = document.querySelectorAll("script[src]");
    for (var i = 0; i < scripts.length; i++) {
      var src = scripts[i].src;
      if (src.indexOf("chatflow.js") !== -1) {
        return src.replace(/\/widget\/chatflow\.js.*$/, "");
      }
    }
    return "http://localhost:3500";
  }

  // ── Storage helpers ─────────────────────────────────────────────────────────
  var LS_VISITOR_ID    = "cf_vid_" + WIDGET_ID;
  var LS_VISITOR_TOKEN = "cf_vt_"  + WIDGET_ID;
  var LS_CONV_ID       = "cf_cid_" + WIDGET_ID;
  var LS_LAST_MSG_TS   = "cf_lts_" + WIDGET_ID;
  var LS_PRECHAT       = "cf_pre_" + WIDGET_ID;   // pre-chat form submitted/skipped (audit F-20)
  var LS_UNREAD_SYNC   = "cf_unr_" + WIDGET_ID; // cross-tab unread sync (audit F-21)

  function lsGet(k)    { try { return localStorage.getItem(k); }    catch(e) { return null; } }
  function lsSet(k, v) { try { localStorage.setItem(k, v); }        catch(e) {} }
  function lsDel(k)    { try { localStorage.removeItem(k); }         catch(e) {} }

  // ── State ───────────────────────────────────────────────────────────────────
  var state = {
    open:           false,
    ready:          false,       // widget config loaded
    connected:      false,       // socket connected
    visitorId:      cfg.visitorId    || lsGet(LS_VISITOR_ID),
    visitorToken:   cfg.visitorToken || lsGet(LS_VISITOR_TOKEN),
    // The conversation currently being VIEWED, not "the visitor's only
    // conversation" — a visitor can have several (audit F-16). This id is
    // just "which one to show by default on next page load" for convenience.
    conversationId: cfg.conversationId || lsGet(LS_CONV_ID),
    // Whether the conversation currently in view is closed (read-only —
    // input disabled, no socket room join). Set whenever the thread view
    // loads a conversation, from either its own status field or a live
    // conversation:closed event.
    isCurrentClosed: false,
    lastMsgTs:      lsGet(LS_LAST_MSG_TS),
    agentTyping:    false,
    agentTypingTimer: null,
    typingTimer:    null,
    unread:         0,
    // True while the pre-chat identity card is showing and the input row is
    // hidden behind it (audit F-20).
    prechatPending: false,
    config:         null,
    socket:         null,
    messages:       [],
    // Which of the panel's three views is showing: "thread" (default —
    // messages + input), "list" (past/active conversations), "report" (the
    // report-an-issue form). See audit F-16/F-17.
    panelView:      "thread",
  };

  // ── CSS ─────────────────────────────────────────────────────────────────────
  var CSS = [
    /* Reset scoped to our widget root */
    "#cf-widget, #cf-widget * { box-sizing: border-box !important; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', sans-serif !important; }",

    /* ── Bubble FAB ── */
    "#cf-bubble { position: fixed; z-index: 2147483640; width: 60px; height: 60px;",
    "  border-radius: 50%; border: none; cursor: pointer; display: flex;",
    "  align-items: center; justify-content: center;",
    "  box-shadow: 0 4px 20px rgba(0,0,0,.26), 0 1px 4px rgba(0,0,0,.12); transition: transform .2s, box-shadow .2s; }",
    "#cf-bubble:hover { transform: scale(1.07); box-shadow: 0 6px 24px rgba(0,0,0,.3); }",
    "#cf-bubble:active { transform: scale(.96); }",
    "#cf-bubble svg { width: 26px; height: 26px; fill: #fff; transition: opacity .15s; }",
    "#cf-bubble .cf-close-icon { display: none; }",
    "#cf-bubble.cf-open .cf-chat-icon  { display: none; }",
    "#cf-bubble.cf-open .cf-close-icon { display: block; }",

    ".cf-msg-bubble.cf-deleted { font-style: italic !important; opacity: .65 !important; }",

    /* ── Unread badge ── */
    "#cf-badge { position: fixed; z-index: 2147483641; min-width: 22px; height: 22px; padding: 0 6px;",
    "  border-radius: 11px; background: #ef4444; color: #fff;",
    "  font-size: 12px; font-weight: 700; line-height: 22px; text-align: center;",
    "  display: none; pointer-events: none; border: 2.5px solid #fff;",
    "  box-shadow: 0 2px 8px rgba(239,68,68,.5); }",
    "#cf-badge.cf-show { display: block; animation: cf-badge-pop .25s cubic-bezier(.34,1.56,.64,1); }",
    "@keyframes cf-badge-pop { from { transform: scale(0); opacity: 0; } to { transform: scale(1); opacity: 1; } }",

    /* ── Panel ── */
    "#cf-panel { position: fixed !important; z-index: 2147483639 !important;",
    "  width: 380px !important; height: 600px !important; max-height: calc(100vh - 96px) !important;",
    "  background: #fff !important; border-radius: 20px !important;",
    "  box-shadow: 0 12px 48px rgba(0,0,0,.16), 0 2px 8px rgba(0,0,0,.08) !important;",
    "  display: flex !important; flex-direction: column !important; overflow: hidden !important;",
    "  transform: scale(.92) translateY(20px) !important; opacity: 0 !important; pointer-events: none !important;",
    "  transition: transform .28s cubic-bezier(.34,1.56,.64,1), opacity .22s ease !important; }",
    "#cf-panel.cf-visible { transform: scale(1) translateY(0) !important; opacity: 1 !important; pointer-events: all !important; }",

    /* Panel — mobile full screen */
    "@media (max-width: 480px) {",
    "  #cf-panel { width: 100vw; height: 100dvh; max-height: 100dvh; border-radius: 0;",
    "    bottom: 0 !important; right: 0 !important; left: 0 !important; top: 0 !important; }",
    "}",

    /* ── Header ── */
    "#cf-header { padding: 16px 20px !important; display: flex !important; align-items: center !important; gap: 12px !important; flex-shrink: 0 !important; min-height: 72px !important;",
    "  background: currentColor !important; }",
    "#cf-header-avatar { width: 44px !important; height: 44px !important; border-radius: 50% !important; background: rgba(255,255,255,.22) !important;",
    "  display: flex !important; align-items: center !important; justify-content: center !important; flex-shrink: 0 !important;",
    "  border: 2px solid rgba(255,255,255,.3) !important; }",
    "#cf-header-avatar .cf-header-logo { width: 100% !important; height: 100% !important; border-radius: 50% !important; object-fit: cover !important; display: block !important; }",
    "#cf-header-avatar svg { width: 22px !important; height: 22px !important; fill: #fff !important; }",
    "#cf-header-info { flex: 1 !important; min-width: 0 !important; }",
    "#cf-header-name { color: #fff !important; font-size: 15px !important; font-weight: 700 !important; white-space: nowrap !important; overflow: hidden !important; text-overflow: ellipsis !important; letter-spacing: -.01em !important; display: block !important; }",
    "#cf-header-status { display: flex !important; align-items: center !important; gap: 5px !important; margin-top: 3px !important; }",
    "#cf-status-dot { width: 7px !important; height: 7px !important; border-radius: 50% !important; background: #86efac !important; flex-shrink: 0 !important;",
    "  box-shadow: 0 0 0 2px rgba(134,239,172,.3) !important; }",
    "#cf-status-dot.cf-offline { background: rgba(255,255,255,.5) !important; box-shadow: none !important; }",
    "#cf-status-text { color: rgba(255,255,255,.88) !important; font-size: 12px !important; font-weight: 400 !important; line-height: 1.4 !important; white-space: normal !important; overflow: visible !important; }",
    "#cf-header-close { width: 36px !important; height: 36px !important; border-radius: 50% !important; border: none !important; cursor: pointer !important;",
    "  background: rgba(255,255,255,.18) !important; display: flex !important; align-items: center !important; justify-content: center !important;",
    "  flex-shrink: 0 !important; -webkit-tap-highlight-color: transparent !important; padding: 0 !important; }",
    "#cf-header-close:hover { background: rgba(255,255,255,.3) !important; }",
    "#cf-header-close:active { background: rgba(255,255,255,.15) !important; }",
    "#cf-header-close svg { width: 15px !important; height: 15px !important; fill: #fff !important; }",

    /* ── Header menu (⋮ button + dropdown) ── */
    "#cf-header-menu-wrap { position: relative !important; flex-shrink: 0 !important; }",
    "#cf-header-menu { width: 36px !important; height: 36px !important; border-radius: 50% !important; border: none !important; cursor: pointer !important;",
    "  background: rgba(255,255,255,.18) !important; display: flex !important; align-items: center !important; justify-content: center !important;",
    "  -webkit-tap-highlight-color: transparent !important; padding: 0 !important; }",
    "#cf-header-menu:hover { background: rgba(255,255,255,.3) !important; }",
    "#cf-header-menu svg { width: 17px !important; height: 17px !important; fill: #fff !important; }",
    "#cf-menu-dropdown { position: absolute !important; top: 44px !important; right: 0 !important; z-index: 2147483642 !important;",
    "  background: #fff !important; border-radius: 12px !important; box-shadow: 0 8px 28px rgba(0,0,0,.18), 0 2px 8px rgba(0,0,0,.08) !important;",
    "  min-width: 190px !important; padding: 6px !important; display: none !important; }",
    "#cf-menu-dropdown.cf-show { display: block !important; animation: cf-pop .15s ease !important; }",
    "#cf-menu-dropdown button { width: 100% !important; text-align: left !important; border: none !important; background: none !important;",
    "  padding: 10px 12px !important; border-radius: 8px !important; font-size: 14px !important; color: #1e293b !important; cursor: pointer !important;",
    "  display: flex !important; align-items: center !important; gap: 9px !important; font-family: inherit !important; }",
    "#cf-menu-dropdown button:hover { background: #f1f5f9 !important; }",
    "#cf-menu-dropdown button.cf-danger { color: #dc2626 !important; }",
    "#cf-menu-dropdown button:disabled { opacity: .4 !important; cursor: not-allowed !important; }",
    "#cf-menu-dropdown button:disabled:hover { background: none !important; }",

    /* ── Conversation list view ── */
    "#cf-conv-list { flex: 1 !important; overflow-y: auto !important; padding: 10px !important; background: #f8fafc !important; display: none; }",
    ".cf-conv-row { display: flex !important; align-items: center !important; gap: 12px !important; padding: 12px !important;",
    "  border-radius: 14px !important; cursor: pointer !important; margin-bottom: 4px !important; background: #fff !important;",
    "  border: 1px solid #e9eef4 !important; transition: background .12s !important; }",
    ".cf-conv-row:hover { background: #f8fafc !important; }",
    ".cf-conv-row-dot { width: 8px !important; height: 8px !important; border-radius: 50% !important; flex-shrink: 0 !important; background: currentColor !important; }",
    ".cf-conv-row-dot.cf-closed { background: #cbd5e1 !important; }",
    ".cf-conv-row-body { flex: 1 !important; min-width: 0 !important; }",
    ".cf-conv-row-top { display: flex !important; justify-content: space-between !important; gap: 8px !important; }",
    ".cf-conv-row-subject { font-size: 13.5px !important; font-weight: 600 !important; color: #1e293b !important; white-space: nowrap !important;",
    "  overflow: hidden !important; text-overflow: ellipsis !important; }",
    ".cf-conv-row-time { font-size: 11px !important; color: #94a3b8 !important; flex-shrink: 0 !important; }",
    ".cf-conv-row-status { font-size: 11.5px !important; color: #94a3b8 !important; margin-top: 2px !important; }",
    ".cf-conv-row-unread { min-width: 18px !important; height: 18px !important; border-radius: 9px !important; background: #ef4444 !important;",
    "  color: #fff !important; font-size: 10.5px !important; font-weight: 700 !important; display: flex !important; align-items: center !important;",
    "  justify-content: center !important; padding: 0 5px !important; flex-shrink: 0 !important; }",
    "#cf-conv-list-empty { text-align: center; padding: 40px 20px; font-size: 13px; color: #94a3b8; }",

    /* ── Report-issue form view ── */
    "#cf-report-view { flex: 1 !important; overflow-y: auto !important; padding: 20px !important; background: #f8fafc !important; display: none; }",
    "#cf-report-view h3 { font-size: 15px; color: #1e293b; margin-bottom: 6px; }",
    "#cf-report-view p { font-size: 13px; color: #64748b; margin-bottom: 14px; line-height: 1.5; }",
    "#cf-report-textarea { width: 100%; min-height: 120px; border: 1.5px solid #e2e8f0; border-radius: 12px; padding: 12px 14px;",
    "  font-size: 14px; font-family: inherit; resize: vertical; outline: none; color: #1e293b; }",
    "#cf-report-textarea:focus { border-color: currentColor; }",
    "#cf-report-actions { display: flex; gap: 10px; margin-top: 14px; }",
    "#cf-report-submit { flex: 1; border: none; border-radius: 12px; padding: 12px; font-size: 14px; font-weight: 600;",
    "  color: #fff; background: currentColor; cursor: pointer; }",
    "#cf-report-submit:disabled { opacity: .5; cursor: not-allowed; }",
    "#cf-report-cancel { border: 1.5px solid #e2e8f0; background: #fff; border-radius: 12px; padding: 12px 16px; font-size: 14px;",
    "  color: #475569; cursor: pointer; font-weight: 600; }",
    "#cf-report-status { margin-top: 10px; font-size: 12.5px; }",
    "#cf-report-status.cf-ok { color: #16a34a; }",
    "#cf-report-status.cf-err { color: #dc2626; }",

    /* ── Closed-conversation banner (replaces the input row when read-only) ── */
    "#cf-closed-banner { display: none; align-items: center; justify-content: space-between; gap: 10px;",
    "  padding: 11px 14px; background: #f1f5f9; border-radius: 12px; font-size: 12.5px; color: #64748b; }",
    "#cf-closed-banner.cf-show { display: flex; }",
    "#cf-closed-banner button { border: none; background: currentColor; color: #fff; border-radius: 9px; padding: 7px 12px;",
    "  font-size: 12.5px; font-weight: 600; cursor: pointer; white-space: nowrap; font-family: inherit; }",

    /* ── Panel-view visibility toggle ──────────────────────────────────────────
     * #cf-messages / #cf-input-row both set `display` with !important (to
     * beat host-page CSS), so hiding them for the list/report views needs a
     * selector at least as specific — ID+class, not a bare class — or the
     * !important base rule would win regardless of source order. */
    "#cf-messages.cf-view-hidden, #cf-input-row.cf-view-hidden { display: none !important; }",

    /* ── Messages area ── */
    "#cf-messages { flex: 1 !important; overflow-y: auto !important; padding: 20px 16px 8px !important; display: flex !important; flex-direction: column !important;",
    "  gap: 4px !important; scroll-behavior: smooth !important; background: #f8fafc !important; }",
    "#cf-messages::-webkit-scrollbar { width: 4px; }",
    "#cf-messages::-webkit-scrollbar-track { background: transparent; }",
    "#cf-messages::-webkit-scrollbar-thumb { background: #cbd5e1; border-radius: 4px; }",

    /* ── Welcome message ── */
    "#cf-welcome { text-align: center; padding: 20px 20px 12px; }",
    /* ── Pre-chat identity card (audit F-20) ── */
    "#cf-prechat { display: none; text-align: left; margin: 16px 4px 4px; padding: 14px; background: #fff; border: 1px solid #e2e8f0; border-radius: 14px; }",
    "#cf-prechat.cf-show { display: block; animation: cf-pop .2s ease; }",
    "#cf-prechat h4 { margin: 0 0 4px; font-size: 13.5px; color: #1e293b; }",
    "#cf-prechat p.cf-pre-sub { margin: 0 0 10px !important; max-width: none !important; font-size: 12px !important; color: #94a3b8 !important; }",
    "#cf-prechat input { width: 100%; margin: 0 0 8px; padding: 9px 11px; border: 1px solid #e2e8f0; border-radius: 10px; font-size: 13.5px; outline: none; background: #f8fafc; color: #0f172a; }",
    "#cf-prechat input:focus { border-color: currentColor; background: #fff; }",
    "#cf-prechat .cf-pre-actions { display: flex; gap: 8px; align-items: center; }",
    "#cf-prechat .cf-pre-go { flex: 1; padding: 9px 12px; border: none; border-radius: 10px; color: #fff; font-size: 13px; font-weight: 600; cursor: pointer; }",
    "#cf-prechat .cf-pre-go:disabled { opacity: .5; cursor: not-allowed; }",
    "#cf-prechat .cf-pre-skip { padding: 9px 10px; border: none; background: transparent; color: #64748b; font-size: 12.5px; cursor: pointer; }",
    "#cf-prechat .cf-pre-err { color: #b91c1c; font-size: 12px; margin: 0 0 8px; min-height: 0; }",
    "#cf-welcome-icon { font-size: 36px; margin-bottom: 10px; }",
    "#cf-welcome p { font-size: 14px; color: #64748b; line-height: 1.6; max-width: 260px; margin: 0 auto; }",

    /* ── Message group spacing ── */
    ".cf-msg-group { display: flex; flex-direction: column; margin-bottom: 4px; }",
    ".cf-msg-group + .cf-msg-group { margin-top: 12px; }",

    /* ── Message bubbles ── */
    ".cf-msg { display: flex !important; flex-direction: column !important; max-width: 80% !important; animation: cf-pop .18s ease !important; }",
    "@keyframes cf-pop { from { opacity: 0; transform: translateY(5px) scale(.98); } to { opacity: 1; transform: translateY(0) scale(1); } }",
    ".cf-msg.cf-visitor { align-self: flex-end !important; align-items: flex-end !important; margin-bottom: 2px !important; }",
    ".cf-msg.cf-agent   { align-self: flex-start !important; align-items: flex-start !important; margin-bottom: 2px !important; }",
    /* Consecutive same-sender messages sit closer together */
    ".cf-msg.cf-visitor + .cf-msg.cf-visitor { margin-top: 2px !important; }",
    ".cf-msg.cf-agent + .cf-msg.cf-agent { margin-top: 2px !important; }",
    /* Different sender gets breathing room */
    ".cf-msg.cf-visitor + .cf-msg.cf-agent,",
    ".cf-msg.cf-agent + .cf-msg.cf-visitor { margin-top: 12px !important; }",

    ".cf-msg-bubble { padding: 12px 18px !important; border-radius: 20px !important; font-size: 15px !important; line-height: 1.5 !important;",
    "  word-break: break-word !important; white-space: pre-wrap !important; letter-spacing: -.01em !important; display: block !important; margin: 0 !important; }",

    /* Visitor bubble — brand colored, white text */
    ".cf-msg.cf-visitor .cf-msg-bubble {",
    "  background: currentColor !important; color: #fff !important;",
    "  border-bottom-right-radius: 5px !important;",
    "  box-shadow: 0 1px 4px rgba(0,0,0,.14) !important;",
    "  border: none !important; }",

    /* Agent bubble — soft grey, dark text */
    ".cf-msg.cf-agent .cf-msg-bubble {",
    "  background: #ffffff !important; color: #1e293b !important;",
    "  border-bottom-left-radius: 5px !important;",
    "  border: 1px solid #e9eef4 !important;",
    "  box-shadow: 0 1px 3px rgba(0,0,0,.06) !important; }",

    /* "AI assistant" label above automated replies (isAi) */
    ".cf-msg-label { font-size: 11px !important; font-weight: 600 !important; color: #64748b !important;",
    "  margin: 0 0 3px 4px !important; letter-spacing: .01em !important; }",

    /* Hide time on non-last messages in a same-minute run (.cf-hide-time) */
    ".cf-msg.cf-hide-time .cf-msg-time { display: none !important; }",

    ".cf-msg-time { font-size: 12px; color: #94a3b8; margin-top: 5px; padding: 0 4px; font-weight: 400; }",

    /* ── Agent typing indicator ── */
    "#cf-typing { display: none !important; align-self: flex-start; padding: 12px 16px;",
    "  background: #fff; border-radius: 18px; border-bottom-left-radius: 5px;",
    "  border: 1px solid #e9eef4; box-shadow: 0 1px 3px rgba(0,0,0,.06); gap: 5px;",
    "  margin-bottom: 2px; }",
    "#cf-typing.cf-show { display: flex !important; animation: cf-pop .18s ease; }",
    "#cf-typing span { width: 7px; height: 7px; border-radius: 50%; background: #94a3b8;",
    "  animation: cf-bounce 1s infinite ease-in-out; }",
    "#cf-typing span:nth-child(1) { animation-delay: 0s; }",
    "#cf-typing span:nth-child(2) { animation-delay: .16s; }",
    "#cf-typing span:nth-child(3) { animation-delay: .32s; }",
    "@keyframes cf-bounce { 0%,60%,100% { transform: translateY(0); opacity: .6; } 30% { transform: translateY(-5px); opacity: 1; } }",

    /* ── Date separator ── */
    ".cf-date-sep { align-self: center; font-size: 11px; color: #94a3b8; font-weight: 500;",
    "  background: #e9eef4; border-radius: 20px; padding: 3px 10px; margin: 8px 0; letter-spacing: .02em; }",

    /* ── Reply quote, reactions, upload progress ── */
    ".cf-quote { border-left: 3px solid rgba(100,116,139,.55) !important; background: rgba(100,116,139,.12) !important; border-radius: 8px !important;",
    "  padding: 5px 9px !important; margin: 0 0 6px !important; font-size: 12.5px !important; line-height: 1.35 !important; opacity: .92 !important; }",
    ".cf-quote-who { font-weight: 600 !important; font-size: 11.5px !important; margin-bottom: 1px !important; }",
    ".cf-quote-text { overflow: hidden !important; display: -webkit-box !important; -webkit-line-clamp: 2 !important; -webkit-box-orient: vertical !important; word-break: break-word !important; }",
    ".cf-reactions { display: flex !important; flex-wrap: wrap !important; gap: 4px !important; margin: -6px 6px 0 !important; position: relative !important; z-index: 1 !important; }",
    ".cf-msg.cf-visitor .cf-reactions { justify-content: flex-end !important; }",
    ".cf-react-chip { background: #fff !important; border: 1px solid #e2e8f0 !important; border-radius: 12px !important; padding: 1px 7px !important; font-size: 13px !important;",
    "  line-height: 1.5 !important; box-shadow: 0 1px 2px rgba(15,23,42,.08) !important; }",
    ".cf-react-chip b { font-size: 11px !important; font-weight: 600 !important; color: #64748b !important; margin-left: 3px !important; }",
    ".cf-msg.cf-uploading .cf-msg-bubble { opacity: .75 !important; }",
    ".cf-up-bar { height: 4px !important; background: rgba(255,255,255,.35) !important; border-radius: 4px !important; margin-top: 8px !important; overflow: hidden !important; }",
    ".cf-up-bar > i { display: block !important; height: 100% !important; width: 0; background: #fff !important; border-radius: 4px !important; transition: width .15s linear !important; }",
    ".cf-msg.cf-failed .cf-msg-bubble { background: #fee2e2 !important; color: #b91c1c !important; }",
    ".cf-msg.cf-failed .cf-msg-time button { border: none !important; background: none !important; color: #b91c1c !important; font-weight: 600 !important; cursor: pointer !important; padding: 0 !important; margin-left: 6px !important; }",

    /* ── System / closed message ── */
    ".cf-msg-system { align-self: center; font-size: 12px; color: #64748b;",
    "  background: #f1f5f9; border: 1px solid #e2e8f0; border-radius: 20px;",
    "  padding: 5px 14px; margin: 4px 0; }",

    /* ── Footer / input area ── */
    "#cf-footer { padding: 12px 16px 14px !important; border-top: 1px solid #e9eef4 !important; flex-shrink: 0 !important; background: #fff !important; }",
    "#cf-input-row { display: flex !important; align-items: flex-end !important; gap: 10px !important; }",
    "#cf-input { flex: 1 !important; resize: none !important; border: 1.5px solid #e2e8f0 !important; border-radius: 14px !important;",
    "  padding: 11px 16px !important; font-size: 15px !important; color: #1e293b !important; outline: none !important; background: #f8fafc !important;",
    "  max-height: 120px !important; line-height: 1.5 !important; font-family: inherit !important;",
    "  -webkit-appearance: none !important; appearance: none !important;",
    "  box-shadow: none !important; margin: 0 !important; width: auto !important; }",
    "#cf-input:focus { border-color: currentColor !important; background: #fff !important; }",
    "#cf-input::placeholder { color: #a8b8cc !important; }",
    "#cf-input:disabled { background: #f1f5f9 !important; color: #94a3b8 !important; cursor: not-allowed !important; }",
    "#cf-send { width: 42px !important; height: 42px !important; border-radius: 12px !important; border: none !important; cursor: pointer !important;",
    "  display: flex !important; align-items: center !important; justify-content: center !important; flex-shrink: 0 !important;",
    "  box-shadow: 0 2px 8px rgba(0,0,0,.15) !important; padding: 0 !important; margin: 0 !important; }",
    "#cf-send:active { transform: scale(.92) !important; box-shadow: none !important; }",
    "#cf-send svg { width: 18px !important; height: 18px !important; fill: #fff !important; margin-left: 2px !important; }",
    "#cf-send:disabled { opacity: .35 !important; cursor: not-allowed !important; box-shadow: none !important; }",
    "#cf-attach { width: 42px !important; height: 42px !important; border-radius: 12px !important; border: none !important; cursor: pointer !important;",
    "  display: flex !important; align-items: center !important; justify-content: center !important; flex-shrink: 0 !important;",
    "  background: #f1f5f9 !important; color: #0f172a !important; box-shadow: 0 2px 8px rgba(0,0,0,.06) !important; padding: 0 !important; margin: 0 !important; }",
    "#cf-attach:disabled { opacity: .35 !important; cursor: not-allowed !important; box-shadow: none !important; }",
    "#cf-branding { text-align: center !important; padding: 8px 0 2px !important; font-size: 11px !important; color: #c8d4e0 !important; letter-spacing: .01em !important; }",
    "#cf-branding a { color: #94a3b8 !important; text-decoration: none !important; font-weight: 500 !important; }",

    /* ── Loading spinner ── */
    "#cf-loading { display: flex; flex-direction: column; align-items: center; justify-content: center; flex: 1;",
    "  gap: 12px; background: #f8fafc; }",
    "@keyframes cf-spin { to { transform: rotate(360deg); } }",

    /* ── Skeleton loaders + retry (audit F-18) ── */
    ".cf-skel { background: linear-gradient(90deg,#e8edf3 25%,#f4f7fa 50%,#e8edf3 75%); background-size: 200% 100%;",
    "  animation: cf-shimmer 1.3s ease-in-out infinite; border-radius: 14px; }",
    "@keyframes cf-shimmer { from { background-position: 200% 0; } to { background-position: -200% 0; } }",
    "#cf-loading { justify-content: flex-start !important; align-items: stretch !important; padding: 18px 16px; gap: 12px !important; }",
    ".cf-skel-bubble { height: 38px; width: 62%; }",
    ".cf-skel-bubble.cf-r { align-self: flex-end; width: 48%; }",
    ".cf-skel-row { height: 54px; margin: 0 0 10px; border-radius: 12px; }",
    ".cf-retry { display: inline-block; margin-left: 8px; padding: 3px 10px; border-radius: 8px; border: 1px solid currentColor;",
    "  background: transparent; color: inherit; font-size: 12px; font-weight: 600; cursor: pointer; }",
    ".cf-retry-block { text-align: center; padding: 40px 20px; font-size: 13px; color: #94a3b8; }",
    ".cf-retry-block .cf-retry { display: block; margin: 12px auto 0; color: #475569; }",

    /* ── Connection notice bar ── */
    "#cf-notice { margin: 0 0 10px; padding: 9px 14px; background: #fef3c7;",
    "  border: 1px solid #fde68a; border-radius: 10px; font-size: 12px; color: #92400e;",
    "  display: none; text-align: center; font-weight: 500; }",
    "#cf-notice.cf-show { display: block; animation: cf-pop .2s ease; }",
  ].join("\n");

  // ── DOM helpers ─────────────────────────────────────────────────────────────
  function qs(sel, root) { return (root || document).querySelector(sel); }

  function el(tag, props, children) {
    var node = document.createElement(tag);
    if (props) {
      Object.keys(props).forEach(function(k) {
        if (k === "html")       node.innerHTML = props[k];
        else if (k === "class") node.className  = props[k];
        else if (k === "style") node.style.cssText = props[k];
        else                    node.setAttribute(k, props[k]);
      });
    }
    if (children) children.forEach(function(c) { if (c) node.appendChild(c); });
    return node;
  }

  function svgIcon(path, viewBox) {
    var ns = "http://www.w3.org/2000/svg";
    var svg = document.createElementNS(ns, "svg");
    svg.setAttribute("viewBox", viewBox || "0 0 24 24");
    svg.setAttribute("xmlns", ns);
    var p = document.createElementNS(ns, "path");
    p.setAttribute("d", path);
    svg.appendChild(p);
    return svg;
  }

  // SVG paths
  var ICON_CHAT  = "M20 2H4c-1.1 0-2 .9-2 2v18l4-4h14c1.1 0 2-.9 2-2V4c0-1.1-.9-2-2-2z";
  // Bubble icon choices (audit F-19, Pro) — allowlisted keys only.
  var BUBBLE_ICONS = {
    chat:    ICON_CHAT,
    mail:    "M20 4H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V6c0-1.1-.9-2-2-2zm0 4l-8 5-8-5V6l8 5 8-5v2z",
    help:    "M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm1 17h-2v-2h2v2zm2.07-7.75l-.9.92C13.45 12.9 13 13.5 13 15h-2v-.5c0-1.1.45-2.1 1.17-2.83l1.24-1.26c.37-.36.59-.86.59-1.41 0-1.1-.9-2-2-2s-2 .9-2 2H8c0-2.21 1.79-4 4-4s4 1.79 4 4c0 .88-.36 1.68-.93 2.25z",
    sparkle: "M12 2l2.4 7.2L22 12l-7.6 2.8L12 22l-2.4-7.2L2 12l7.6-2.8z",
  };
  // Font stacks use fonts already on the visitor's device — nothing is loaded
  // from the network, so a tenant can't inject a font URL.
  var FONT_STACKS = {
    system:  "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', sans-serif",
    serif:   "Georgia, 'Times New Roman', Times, serif",
    mono:    "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
    rounded: "ui-rounded, 'SF Pro Rounded', 'Nunito', 'Segoe UI', system-ui, sans-serif",
  };
  var ICON_CLOSE = "M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z";
  var ICON_SEND  = "M2.01 21L23 12 2.01 3 2 10l15 2-15 2z";
  var ICON_AGENT = "M12 12c2.7 0 4.8-2.1 4.8-4.8S14.7 2.4 12 2.4 7.2 4.5 7.2 7.2 9.3 12 12 12zm0 2.4c-3.2 0-9.6 1.6-9.6 4.8v2.4h19.2v-2.4c0-3.2-6.4-4.8-9.6-4.8z";
  var ICON_DOTS  = "M12 8c1.1 0 2-.9 2-2s-.9-2-2-2-2 .9-2 2 .9 2 2 2zm0 2c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2zm0 8c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2z";

  // ── Inject CSS ──────────────────────────────────────────────────────────────
  function injectStyles(color, fontKey) {
    // Remove any previously injected style to avoid duplicates on re-init
    var old = document.getElementById("cf-styles");
    if (old) old.parentNode.removeChild(old);

    var styleEl = document.createElement("style");
    styleEl.id = "cf-styles";
    styleEl.textContent = CSS.replace(/currentColor/g, color || "#6366f1");
    // Non-default font (audit F-19): later rule, same specificity + !important.
    if (fontKey && fontKey !== "system" && FONT_STACKS[fontKey]) {
      styleEl.textContent += "\n#cf-widget, #cf-widget * { font-family: " + FONT_STACKS[fontKey] + " !important; }";
    }

    // Append to <body> so our rules come AFTER all <head> stylesheets
    // in the cascade, giving us the highest specificity without needing
    // to add !important to every single property.
    // Falls back to <head> if body isn't available yet.
    (document.body || document.head).appendChild(styleEl);
  }

  // ── Drag the launcher anywhere on the host page ─────────────────────────────
  // The bubble can be dragged (mouse or touch); the badge follows it and the
  // chat panel opens on whichever side has room. The spot is remembered per
  // widget in localStorage. A drag never counts as a click.
  function makeDraggable(bubble, badge, panel, widgetKey) {
    var KEY = "cf-pos:" + widgetKey;
    var SIZE = 60, EDGE = 8, GAP = 12, BADGE = 22;
    var pos = null; // {x, y} = bubble's left/top in px

    function vw() { return document.documentElement.clientWidth || window.innerWidth; }
    function vh() { return window.innerHeight; }
    function clamp(p) {
      return {
        x: Math.min(Math.max(EDGE, p.x), Math.max(EDGE, vw() - SIZE - EDGE)),
        y: Math.min(Math.max(EDGE, p.y), Math.max(EDGE, vh() - SIZE - EDGE))
      };
    }
    function important(node, prop, val) { node.style.setProperty(prop, val, "important"); }

    function apply() {
      if (!pos) return;
      pos = clamp(pos);
      bubble.style.left = pos.x + "px"; bubble.style.top = pos.y + "px";
      bubble.style.right = "auto"; bubble.style.bottom = "auto";

      var onRight = pos.x + SIZE / 2 > vw() / 2;
      badge.style.left = (onRight ? pos.x + SIZE - BADGE + 4 : pos.x - 4) + "px";
      badge.style.top = (pos.y - 4) + "px";
      badge.style.right = "auto"; badge.style.bottom = "auto";

      // Open the panel above the bubble when it sits in the lower half,
      // below it otherwise; shrink it to the space actually available.
      var above = pos.y + SIZE / 2 > vh() / 2;
      var room = above ? pos.y - GAP - EDGE : vh() - (pos.y + SIZE) - GAP - EDGE;
      important(panel, "max-height", Math.max(280, Math.min(600, room)) + "px");
      if (above) { panel.style.top = "auto"; panel.style.bottom = (vh() - pos.y + GAP) + "px"; }
      else { panel.style.bottom = "auto"; panel.style.top = (pos.y + SIZE + GAP) + "px"; }
      if (onRight) { panel.style.left = "auto"; panel.style.right = Math.max(EDGE, vw() - pos.x - SIZE) + "px"; }
      else { panel.style.right = "auto"; panel.style.left = Math.max(EDGE, pos.x) + "px"; }
    }

    function load() {
      try {
        var raw = window.localStorage.getItem(KEY);
        if (!raw) return null;
        var o = JSON.parse(raw);
        // Stored as fractions of the viewport so it survives resizes.
        if (typeof o.fx === "number" && typeof o.fy === "number") {
          return { x: o.fx * (vw() - SIZE), y: o.fy * (vh() - SIZE) };
        }
      } catch (e) {}
      return null;
    }
    function save() {
      try {
        window.localStorage.setItem(KEY, JSON.stringify({
          fx: pos.x / Math.max(1, vw() - SIZE), fy: pos.y / Math.max(1, vh() - SIZE)
        }));
      } catch (e) {}
    }

    var saved = load();
    if (saved) { pos = saved; apply(); }

    var start = null, moved = false, justDragged = false;
    bubble.style.touchAction = "none";

    bubble.addEventListener("pointerdown", function(e) {
      if (e.button !== undefined && e.button !== 0) return;
      var r = bubble.getBoundingClientRect();
      start = { px: e.clientX, py: e.clientY, bx: r.left, by: r.top };
      moved = false;
      try { bubble.setPointerCapture(e.pointerId); } catch (err) {}
    });
    bubble.addEventListener("pointermove", function(e) {
      if (!start) return;
      var dx = e.clientX - start.px, dy = e.clientY - start.py;
      if (!moved && Math.abs(dx) + Math.abs(dy) < 6) return; // still a click
      moved = true;
      bubble.style.transition = "none";
      pos = { x: start.bx + dx, y: start.by + dy };
      apply();
    });
    function end(e) {
      if (!start) return;
      try { bubble.releasePointerCapture(e.pointerId); } catch (err) {}
      start = null;
      bubble.style.transition = "";
      if (moved) { justDragged = true; save(); setTimeout(function() { justDragged = false; }, 0); }
    }
    bubble.addEventListener("pointerup", end);
    bubble.addEventListener("pointercancel", end);
    // Runs before the open/close handler and swallows the click a drag ends with.
    bubble.addEventListener("click", function(e) {
      if (justDragged) { e.stopImmediatePropagation(); e.preventDefault(); }
    }, true);

    window.addEventListener("resize", function() { if (pos) apply(); });
  }

  // ── Build DOM ───────────────────────────────────────────────────────────────
  function buildDOM(config) {
    var color   = config.settings.color    || "#6366f1";
    var pos     = config.settings.position || "bottom-right";
    var isRight = pos !== "bottom-left" && pos !== "left";

    // ── Bubble ────────────────────────────────────────────────────────────────
    var bubble = el("button", { id: "cf-bubble", "aria-label": "Open chat" });
    bubble.style.cssText = [
      "background:" + color,
      "bottom:20px",
      (isRight ? "right:20px" : "left:20px"),
    ].join(";");

    var chatIcon  = svgIcon(BUBBLE_ICONS[config.settings.bubbleIcon] || ICON_CHAT);  chatIcon.classList.add("cf-chat-icon");
    var closeIcon = svgIcon(ICON_CLOSE); closeIcon.classList.add("cf-close-icon");
    bubble.appendChild(chatIcon);
    bubble.appendChild(closeIcon);

    // ── Unread badge ───────────────────────────────────────────────────────────
    var badge = el("div", { id: "cf-badge" });
    badge.style.cssText = [
      "bottom:66px",   // 20px (bubble bottom) + 60px (bubble height) - 14px (overlap) = 66px
      (isRight ? "right:12px" : "left:12px"),  // Hug the top-right/left corner of bubble
    ].join(";");

    // ── Panel ─────────────────────────────────────────────────────────────────
    var panel = el("div", { id: "cf-panel" });
    panel.style.cssText = [
      "bottom:86px",
      (isRight ? "right:16px" : "left:16px"),
    ].join(";");

    // Header
    var avatarEl = el("div", { id: "cf-header-avatar" });
    // Tenant logo (audit F-19, Pro) replaces the generic agent glyph. Must be
    // an https URL (server-validated, re-checked here); set via .src, never
    // innerHTML. If it fails to load, fall back to the glyph.
    var logoUrl = config.settings.logoUrl;
    if (typeof logoUrl === "string" && /^https:\/\//.test(logoUrl)) {
      var logoImg = document.createElement("img");
      logoImg.alt = "";
      logoImg.className = "cf-header-logo";
      logoImg.onerror = function() {
        if (logoImg.parentNode) logoImg.parentNode.removeChild(logoImg);
        avatarEl.appendChild(svgIcon(ICON_AGENT));
      };
      logoImg.src = logoUrl;
      avatarEl.appendChild(logoImg);
    } else {
      avatarEl.appendChild(svgIcon(ICON_AGENT));
    }

    var statusDot  = el("span", { id: "cf-status-dot",  class: config.isOnline ? "" : "cf-offline" });
    var statusText = el("span", { id: "cf-status-text" });
    statusText.textContent = config.isOnline ? "Online — ready to chat" : (config.settings.offlineMessage || "We'll reply soon");

    var headerInfo = el("div", { id: "cf-header-info" }, [
      el("div", { id: "cf-header-name", html: config.name || "Support" }),
      el("div", { id: "cf-header-status" }, [statusDot, statusText]),
    ]);

    // Overflow menu — history / new chat / end chat / report an issue (audit
    // F-14/F-15/F-16/F-17). "End chat" and "Report an issue" are only ever
    // meaningful in thread view with an actual conversation; visibility/
    // enabled-state is kept current by _syncMenuAvailability(dom).
    var menuBtn = el("button", { id: "cf-header-menu", "aria-label": "More options", "aria-haspopup": "true" });
    menuBtn.appendChild(svgIcon(ICON_DOTS));

    var menuItemHistory = el("button", { type: "button", id: "cf-menu-history" });
    menuItemHistory.innerHTML = "🕘&nbsp; Past chats";
    var menuItemNewChat = el("button", { type: "button", id: "cf-menu-new" });
    menuItemNewChat.innerHTML = "＋&nbsp; New chat";
    var menuItemEndChat = el("button", { type: "button", id: "cf-menu-end", class: "cf-danger" });
    menuItemEndChat.innerHTML = "🚩&nbsp; End this chat";
    var menuItemReport = el("button", { type: "button", id: "cf-menu-report" });
    menuItemReport.innerHTML = "⚠️&nbsp; Report an issue";

    var menuDropdown = el("div", { id: "cf-menu-dropdown" }, [
      menuItemHistory, menuItemNewChat, menuItemEndChat, menuItemReport,
    ]);
    var menuWrap = el("div", { id: "cf-header-menu-wrap" }, [menuBtn, menuDropdown]);

    var closeBtn = el("button", { id: "cf-header-close", "aria-label": "Close chat" });
    closeBtn.appendChild(svgIcon(ICON_CLOSE));

    var header = el("div", { id: "cf-header", style: "background:" + color }, [
      avatarEl, headerInfo, menuWrap, closeBtn,
    ]);

    // Messages
    var typingEl = el("div", { id: "cf-typing" }, [
      el("span"), el("span"), el("span"),
    ]);

    var messagesEl = el("div", { id: "cf-messages" });

    // Welcome text (shown before first message)
    var welcomeEl = el("div", { id: "cf-welcome" }, [
      el("div", { id: "cf-welcome-icon", html: "👋" }),
      el("p", { html: config.settings.welcomeMessage || "Hi there! How can we help?" }),
    ]);
    // Pre-chat identity card (audit F-20) lives inside the welcome block so it
    // shows/hides/re-appears together with it (clearMessages re-inserts the
    // welcome node whenever a fresh thread is shown).
    var preName  = el("input", { type: "text", id: "cf-pre-name", placeholder: "Your name (optional)", maxlength: "100", autocomplete: "name" });
    var preEmail = el("input", { type: "email", id: "cf-pre-email", placeholder: "Email — so we can follow up", maxlength: "254", autocomplete: "email" });
    var preErr   = el("div", { class: "cf-pre-err" });
    var preGo    = el("button", { type: "button", class: "cf-pre-go", style: "background:" + color });
    preGo.textContent = "Start chat";
    var preSkip  = el("button", { type: "button", class: "cf-pre-skip" });
    preSkip.textContent = "Skip";
    var prechatEl = el("div", { id: "cf-prechat", style: "color:" + color }, [
      el("h4", { html: "Before we start" }),
      el("p", { class: "cf-pre-sub", html: "Leave your details so we can reach you if you get disconnected." }),
      preName, preEmail, preErr,
      el("div", { class: "cf-pre-actions" }, [preGo, preSkip]),
    ]);
    welcomeEl.appendChild(prechatEl);
    messagesEl.appendChild(welcomeEl);
    messagesEl.appendChild(typingEl);

    // Loading spinner (shown while fetching history)
    var loadingEl = el("div", { id: "cf-loading", role: "status", "aria-label": "Loading messages" }, [
      el("div", { class: "cf-skel cf-skel-bubble" }),
      el("div", { class: "cf-skel cf-skel-bubble cf-r" }),
      el("div", { class: "cf-skel cf-skel-bubble" }),
      el("div", { class: "cf-skel cf-skel-bubble cf-r", style: "width:36%" }),
    ]);

    // Notice bar (connection issues)
    var noticeEl = el("div", { id: "cf-notice" });

    // Input
    var inputEl = el("textarea", {
      id: "cf-input",
      placeholder: "Type a message…",
      rows: "1",
      "aria-label": "Message input",
    });
    inputEl.style.setProperty("--cf-color", color);

    var sendBtn = el("button", { id: "cf-send", "aria-label": "Send message", style: "background:" + color });
    sendBtn.appendChild(svgIcon(ICON_SEND));

    var branding = el("div", { id: "cf-branding", html: 'Powered by <a href="https://bevingh.com" target="_blank" rel="noopener">Bevin</a>' });

    var attachBtn = el("button", { id: "cf-attach", "aria-label": "Add attachment" });
    attachBtn.textContent = "📎";
    var fileInput = el("input", { type: "file", accept: "*/*", style: "display:none" });

    // Closed-conversation banner — replaces the input row when the
    // conversation currently in view is closed (audit F-17). The "Start new
    // chat" button inside it is wired in wireEvents to the same handler as
    // the header menu's "New chat" item.
    var inputRow = el("div", { id: "cf-input-row" }, [attachBtn, inputEl, sendBtn]);
    var closedBannerText = el("span", { html: "This conversation is closed." });
    var closedBannerBtn  = el("button", { type: "button", id: "cf-closed-new-chat" });
    closedBannerBtn.textContent = "Start new chat";
    var closedBanner = el("div", { id: "cf-closed-banner" }, [closedBannerText, closedBannerBtn]);

    var footer = el("div", { id: "cf-footer" }, [
      noticeEl,
      inputRow,
      closedBanner,
      config.settings.showBranding !== false ? branding : null,
    ]);
    footer.appendChild(fileInput);

    _updateOperatingHoursUI({
      input: inputEl, send: sendBtn, statusDot: statusDot, statusText: statusText
    });

    // ── Conversation list view (audit F-16/F-17) ────────────────────────────
    var convListEl = el("div", { id: "cf-conv-list" });

    // ── Report-an-issue view (audit F-15) ────────────────────────────────────
    var reportTextarea = el("textarea", { id: "cf-report-textarea", placeholder: "What went wrong?" });
    var reportSubmitBtn = el("button", { type: "button", id: "cf-report-submit", style: "background:" + color });
    reportSubmitBtn.textContent = "Send report";
    var reportCancelBtn = el("button", { type: "button", id: "cf-report-cancel" });
    reportCancelBtn.textContent = "Cancel";
    var reportStatusEl = el("div", { id: "cf-report-status" });
    var reportView = el("div", { id: "cf-report-view" }, [
      el("h3", { html: "Report an issue" }),
      el("p", { html: "Tell us what's wrong — this goes straight to the team, separately from the chat." }),
      reportTextarea,
      el("div", { id: "cf-report-actions" }, [reportSubmitBtn, reportCancelBtn]),
      reportStatusEl,
    ]);

    panel.appendChild(header);
    panel.appendChild(loadingEl);
    panel.appendChild(messagesEl);
    panel.appendChild(convListEl);
    panel.appendChild(reportView);
    panel.appendChild(footer);

    // Wrapper
    var wrapper = el("div", { id: "cf-widget" });
    wrapper.appendChild(badge);
    wrapper.appendChild(bubble);
    wrapper.appendChild(panel);

    document.body.appendChild(wrapper);
    if (config.settings.draggable !== false) {
      makeDraggable(bubble, badge, panel, WIDGET_ID || "default");
    }
    // Inject styles AFTER appending to body so the <style> tag is last
    // in document order, giving it the highest cascade priority over
    // any framework CSS (Tailwind, Bootstrap, Next.js global styles, etc.)
    injectStyles(color, config.settings.fontFamily);

    attachBtn.addEventListener("click", function() { fileInput.click(); });
    var dom; // assigned below; the upload handlers need it (it was previously an undeclared reference, so attachments always threw)
    // Upload with a real progress bar. An optimistic bubble shows the file immediately; on success
    // it is swapped for the server message, on failure it turns red with a Retry (no more silent no-ops).
    function _sendFile(file, bubbleNode) {
      var node = bubbleNode;
      var isImg = /^image\//.test(file.type || "");
      if (!node) {
        var b = el("div", { class: "cf-msg-bubble" });
        b.textContent = (isImg ? "📷 " : "📎 ") + (file.name || "file");
        var bar = el("div", { class: "cf-up-bar" }, [document.createElement("i")]);
        b.appendChild(bar);
        var t = el("div", { class: "cf-msg-time" });
        t.textContent = "Uploading…";
        node = el("div", { class: "cf-msg cf-visitor cf-uploading", "data-msg-id": "cf_temp_up_" + Date.now() }, [b, t]);
        var typingEl = qs("#cf-typing", dom.messages);
        dom.messages.insertBefore(node, typingEl);
        dom.messages.scrollTop = dom.messages.scrollHeight;
      } else {
        node.className = "cf-msg cf-visitor cf-uploading";
        node.querySelector(".cf-msg-time").textContent = "Uploading…";
      }
      var fill = node.querySelector(".cf-up-bar > i");
      if (fill) fill.style.width = "0";
      var form = new FormData();
      form.append("conversationId", state.conversationId);
      form.append("file", file);
      form.append("content", file.name || "");
      attachBtn.disabled = true;
      var xhr = new XMLHttpRequest();
      xhr.open("POST", API_BASE + "/api/v1/upload");
      xhr.setRequestHeader("Authorization", "Bearer " + state.visitorToken);
      xhr.upload.onprogress = function(e) {
        if (e.lengthComputable && fill) fill.style.width = Math.round((e.loaded / e.total) * 100) + "%";
      };
      var fail = function(text) {
        attachBtn.disabled = false;
        node.className = "cf-msg cf-visitor cf-failed";
        var tm = node.querySelector(".cf-msg-time");
        tm.textContent = text + " ";
        var retry = el("button", { type: "button" });
        retry.textContent = "Retry";
        retry.addEventListener("click", function() { _sendFile(file, node); });
        tm.appendChild(retry);
      };
      xhr.onerror = function() { fail("Couldn't send."); };
      xhr.onload = function() {
        var body = null;
        try { body = JSON.parse(xhr.responseText); } catch (e) {}
        if (xhr.status >= 200 && xhr.status < 300 && body && body.status === "success") {
          attachBtn.disabled = false;
          var msg = body.data && body.data.message;
          if (node.parentNode) node.parentNode.removeChild(node);
          if (msg) {
            // The socket echo of our own message is skipped for visitors, so render the server copy here.
            if (!dom.messages.querySelector('[data-msg-id="' + String(msg._id) + '"]')) renderMessage(dom, msg, true);
          }
        } else {
          fail((body && body.message) || "Upload failed.");
        }
      };
      xhr.send(form);
    }

    fileInput.addEventListener("change", function() {
      var file = fileInput.files && fileInput.files[0];
      fileInput.value = "";
      if (!file) return;
      if (!state.visitorToken) return;
      if (!state.conversationId) {
        // Uploads attach to a conversation; a brand-new visitor must say something first.
        showNotice(dom, "Send a message first, then attach your file.");
        return;
      }
      _sendFile(file);
    });

    dom = { bubble: bubble, badge: badge, panel: panel, messages: messagesEl,
             input: inputEl, send: sendBtn, notice: noticeEl, loading: loadingEl,
             typing: typingEl, welcome: welcomeEl, statusDot: statusDot, statusText: statusText,
             menuBtn: menuBtn, menuDropdown: menuDropdown,
             menuHistory: menuItemHistory, menuNewChat: menuItemNewChat,
             menuEndChat: menuItemEndChat, menuReport: menuItemReport,
             inputRow: inputRow, closedBanner: closedBanner, closedNewChatBtn: closedBannerBtn,
             prechat: prechatEl, preName: preName, preEmail: preEmail, preErr: preErr, preGo: preGo, preSkip: preSkip,
             convList: convListEl, reportView: reportView,
             reportTextarea: reportTextarea, reportSubmit: reportSubmitBtn,
             reportCancel: reportCancelBtn, reportStatus: reportStatusEl };
    return dom;
  }

  // ── Time formatter ──────────────────────────────────────────────────────────
  function fmtTime(ts) {
    var d = new Date(ts);
    var h = d.getHours(), m = d.getMinutes();
    var ampm = h >= 12 ? "pm" : "am";
    h = h % 12 || 12;
    return h + ":" + (m < 10 ? "0" + m : m) + " " + ampm;
  }

  function _isWithinOperatingHours(oh) {
    if (!oh || !oh.enabled) return true;
    try {
      var now = new Date();
      var formatter = new Intl.DateTimeFormat('en-US', {
        timeZone: oh.timezone || "UTC",
        weekday: 'long', hour: 'numeric', minute: 'numeric', hour12: false
      });
      var parts = formatter.formatToParts(now);
      var day = "", h = 0, m = 0;
      parts.forEach(function(p) {
        if (p.type === 'weekday') day = p.value.toLowerCase();
        if (p.type === 'hour') h = parseInt(p.value, 10);
        if (p.type === 'minute') m = parseInt(p.value, 10);
      });
      var sched = oh.schedule && oh.schedule[day];
      if (!sched || !sched.enabled) return false;
      if (!sched.open || !sched.close) return true;
      var nowM = (h * 60) + m;
      var o = sched.open.split(":"), c = sched.close.split(":");
      return nowM >= (parseInt(o[0],10)*60 + parseInt(o[1],10)) && 
             nowM <= (parseInt(c[0],10)*60 + parseInt(c[1],10));
    } catch (e) { return true; }
  }

  function _updateOperatingHoursUI(dom) {
    if (!state.config || !state.config.settings) return;
    // Never re-enable input/send for a closed conversation (audit F-17) — this
    // runs periodically (_pollOnlineStatus) independent of the closed-banner
    // logic, so it must respect that state rather than only its own. Guarding
    // on state.isCurrentClosed directly, not a placeholder-text sentinel: the
    // old sentinel ("Conversation closed") stopped being set once the closed
    // state moved to hiding the whole input row instead, which silently made
    // this guard dead code.
    if (state.isCurrentClosed) return;
    var oh = state.config.settings.operatingHours;
    var open = _isWithinOperatingHours(oh);
    if (!open) {
      dom.input.disabled = true;
      dom.send.disabled = true;
      dom.input.placeholder = state.config.settings.offlineMessage || "We're currently offline.";
      dom.statusDot.className = "cf-offline";
    } else {
      dom.input.disabled = false;
      dom.send.disabled = false;
      dom.input.placeholder = "Type a message…";
    }
  }

  // Returns "YYYY-MM-DDTHH:MM" — used to group messages by minute
  function _minuteKey(ts) {
    var d = new Date(ts);
    return d.getFullYear() + "-" + d.getMonth() + "-" + d.getDate() + "T"
      + d.getHours() + ":" + d.getMinutes();
  }

  // After inserting msgEl, collapse timestamps on consecutive same-sender
  // same-minute siblings so only the last message in a run shows the time.
  function _updateTimestamps(dom, msgEl) {
    var cls = msgEl.classList.contains("cf-visitor") ? "cf-visitor" : "cf-agent";
    var ts  = msgEl.getAttribute("data-ts");
    var min = ts ? _minuteKey(parseInt(ts, 10)) : null;

    // Look at previous real message sibling
    var prev = msgEl.previousElementSibling;
    while (prev && (prev.id === "cf-typing" || prev.id === "cf-welcome" || prev.classList.contains("cf-date-sep") || prev.classList.contains("cf-msg-system"))) {
      prev = prev.previousElementSibling;
    }

    if (prev && prev.classList.contains(cls)) {
      var prevTs = prev.getAttribute("data-ts");
      var prevMin = prevTs ? _minuteKey(parseInt(prevTs, 10)) : null;
      if (min && prevMin && min === prevMin) {
        // Same sender, same minute — hide time on the previous bubble, show on this one
        prev.classList.add("cf-hide-time");
        msgEl.classList.remove("cf-hide-time");
        return;
      }
    }

    // Different sender or different minute — ensure time is visible
    msgEl.classList.remove("cf-hide-time");
  }

  // ── Render a message bubble ─────────────────────────────────────────────────
  // Automated (AI) replies are stored as agent-side messages with isAi === true.
  // Label them so visitors always know they are talking to an assistant, not a
  // person. The text is set with textContent (never HTML).
  function _isAiMessage(msg) {
    return !!msg && msg.senderType !== "visitor" && msg.isAi === true;
  }
  function _msgClass(msg, isVisitor) {
    return "cf-msg " + (isVisitor ? "cf-visitor" : "cf-agent") + (_isAiMessage(msg) ? " cf-ai" : "");
  }
  // Quoted reply block (agent replied to a specific message).
  function _quoteEl(msg) {
    var r = msg && msg.replyTo;
    if (!r || !r.messageId) return null;
    var q = el("div", { class: "cf-quote" });
    var who = el("div", { class: "cf-quote-who" });
    who.textContent = r.senderType === "visitor" ? "You" : "Support";
    var txt = el("div", { class: "cf-quote-text" });
    txt.textContent = r.content || (r.type === "image" ? "📷 Photo" : r.type === "file" ? "📎 File" : "Message");
    q.appendChild(who); q.appendChild(txt);
    return q;
  }

  // Reaction chips under a bubble, grouped by emoji with a count when > 1.
  function _reactionsEl(msg) {
    var rs = (msg && msg.reactions) || [];
    if (!rs.length) return null;
    var counts = {}, order = [];
    rs.forEach(function(r) { if (!r || !r.emoji) return; if (!counts[r.emoji]) { counts[r.emoji] = 0; order.push(r.emoji); } counts[r.emoji]++; });
    var wrap = el("div", { class: "cf-reactions" });
    order.forEach(function(e) {
      var chip = el("span", { class: "cf-react-chip" });
      chip.textContent = e;
      if (counts[e] > 1) { var n = document.createElement("b"); n.textContent = String(counts[e]); chip.appendChild(n); }
      wrap.appendChild(chip);
    });
    return wrap;
  }

  function _msgChildren(msg, bubble, timeEl) {
    var reactions = _reactionsEl(msg);
    if (!_isAiMessage(msg)) return [bubble, reactions, timeEl];
    var label = el("div", { class: "cf-msg-label" });
    label.textContent = "AI assistant";
    return [label, bubble, reactions, timeEl];
  }

  function renderMessage(dom, msg, scroll) {
    // Remove welcome text once first message appears
    if (dom.welcome && dom.welcome.parentNode) {
      dom.welcome.parentNode.removeChild(dom.welcome);
    }

    // Move typing indicator to end
    var typingEl = qs("#cf-typing", dom.messages);

    var isVisitor = msg.senderType === "visitor";
    // A "system" message is one with a literal "system" senderId AND no real content sender.
    // Auto-responses from the property (senderId === "system") should render as agent bubbles,
    // not as centred system notices — they are real replies from the service.
    // Reserve the system-notice style only for meta events like conversation closure,
    // which we construct manually in the conversation:closed handler below.
    var isSystemNotice = msg._isSystemNotice === true;

    if (isSystemNotice) {
      var sysEl = el("div", { class: "cf-msg-system", html: msg.content });
      dom.messages.insertBefore(sysEl, typingEl);
    } else {
      var bubble;
      if (msg.attachments && msg.attachments.length && (msg.type === "image")) {
        bubble = el("div", { class: "cf-msg-bubble" });
        var img = document.createElement("img");
        img.src = msg.attachments[0].url;
        img.alt = msg.attachments[0].name || "image";
        img.style.maxWidth = "200px";
        img.style.borderRadius = "14px";
        bubble.appendChild(img);
      } else if (msg.attachments && msg.attachments.length && (msg.type === "file")) {
        bubble = el("div", { class: "cf-msg-bubble" });
        var a = document.createElement("a");
        a.href = msg.attachments[0].url;
        a.target = "_blank";
        a.rel = "noopener";
        a.textContent = msg.attachments[0].name || "Download file";
        bubble.appendChild(a);
      } else if (msg.deletedAt) {
        bubble = el("div", { class: "cf-msg-bubble cf-deleted" });
        bubble.textContent = "This message was deleted";
      } else {
        bubble = el("div", { class: "cf-msg-bubble", html: _escapeHtml(msg.content) });
      }
      var quote = !msg.deletedAt && _quoteEl(msg);
      if (quote) bubble.insertBefore(quote, bubble.firstChild);
      var timeEl = el("div", { class: "cf-msg-time" });
      timeEl.textContent = fmtTime(msg.createdAt || Date.now()) + (msg.editedAt && !msg.deletedAt ? " · edited" : "");

      var msgAttrs = { class: _msgClass(msg, isVisitor) };
      // Stamp the server _id (or a temp id for optimistic messages) so
      // _syncMessages can deduplicate — temp ids are prefixed "cf_temp_"
      var msgId = (msg._id || msg.id || msg._tempId || "").toString();
      if (msgId) msgAttrs["data-msg-id"] = msgId;
      // Stamp timestamp so renderMessageAtCorrectPosition can sort by time
      if (msg.createdAt) msgAttrs["data-ts"] = String(new Date(msg.createdAt).getTime());

      var msgEl = el("div", msgAttrs, _msgChildren(msg, bubble, timeEl));
      dom.messages.insertBefore(msgEl, typingEl);
      _updateTimestamps(dom, msgEl);
    }

    if (scroll !== false) {
      dom.messages.scrollTop = dom.messages.scrollHeight;
    }
  }

  // An agent edited or deleted a message already on screen.
  function applyMessageUpdate(dom, m) {
    if (!m || !m._id) return;
    var nodes = dom.messages.querySelectorAll("[data-msg-id]");
    var node = null;
    for (var i = 0; i < nodes.length; i++) {
      if (nodes[i].getAttribute("data-msg-id") === String(m._id)) { node = nodes[i]; break; }
    }
    if (!node) return;
    var bubble = node.querySelector(".cf-msg-bubble");
    var timeEl = node.querySelector(".cf-msg-time");
    if (!bubble) return;
    if (m.deletedAt) {
      bubble.className = "cf-msg-bubble cf-deleted";
      bubble.textContent = "This message was deleted";
      var oldR = node.querySelector(".cf-reactions"); if (oldR) oldR.remove();
      if (timeEl) timeEl.textContent = (timeEl.textContent || "").replace(/ · edited$/, "");
      return;
    }
    // A reaction also arrives as message:updated — only a real edit (editedAt set) changes the text.
    if (m.editedAt && !(m.attachments && m.attachments.length)) {
      var quote = bubble.querySelector(".cf-quote");
      bubble.innerHTML = _escapeHtml(m.content || "");
      if (quote) bubble.insertBefore(quote, bubble.firstChild);
      if (timeEl && !/ · edited$/.test(timeEl.textContent || "")) timeEl.textContent += " · edited";
    }
    if (m.reactions) {
      var prev = node.querySelector(".cf-reactions");
      var next = _reactionsEl(m);
      if (prev && next) node.replaceChild(next, prev);
      else if (prev) prev.remove();
      else if (next) node.insertBefore(next, timeEl || null);
    }
  }

  function _appendSystemNote(dom, text) {
    var wrap = document.createElement("div");
    wrap.className = "cf-msg-system";
    wrap.style.cssText = "margin:6px 0; text-align:center; font-size:11px; color:#64748b;";
    wrap.textContent = text;
    dom.messages.appendChild(wrap);
    dom.messages.scrollTop = dom.messages.scrollHeight;
  }

  // ── Clear the thread view ───────────────────────────────────────────────────
  // Removes every rendered message/system-note/date-separator, but keeps the
  // typing indicator node (it's reused, never removed) and re-shows the
  // welcome text. Needed whenever the visitor switches which conversation
  // they're viewing (audit F-16) — the thread view previously only ever held
  // one conversation's messages for the lifetime of the page.
  function clearMessages(dom) {
    var nodes = dom.messages.querySelectorAll(".cf-msg, .cf-msg-system, .cf-date-sep");
    nodes.forEach ? nodes.forEach(function(n) { n.parentNode.removeChild(n); })
                  : Array.prototype.forEach.call(nodes, function(n) { n.parentNode.removeChild(n); });
    if (dom.welcome && !dom.welcome.parentNode) {
      dom.messages.insertBefore(dom.welcome, dom.messages.firstChild);
    }
  }

  function _escapeHtml(str) {
    return String(str || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  // ── Insert a message bubble in chronological order ──────────────────────────
  // Used by _syncMessages to place late-arriving messages (e.g. agent replies
  // that were missed while not in the room) at the correct position rather than
  // always appending at the bottom.
  function renderMessageAtCorrectPosition(dom, msg) {
    if (!msg || !msg.createdAt) { renderMessage(dom, msg); return; }
    var ts = new Date(msg.createdAt).getTime();
    var typingEl = qs("#cf-typing", dom.messages);

    // Find the first existing message node whose timestamp is > msg.createdAt
    var allNodes = dom.messages.querySelectorAll(".cf-msg[data-msg-id]");
    var insertBefore = typingEl; // default: append at end (before typing indicator)
    for (var i = 0; i < allNodes.length; i++) {
      var nodeTs = allNodes[i].getAttribute("data-ts");
      if (nodeTs && parseInt(nodeTs, 10) > ts) {
        insertBefore = allNodes[i];
        break;
      }
    }

    // Build the bubble (same as renderMessage but insert at the found position)
    if (dom.welcome && dom.welcome.parentNode) {
      dom.welcome.parentNode.removeChild(dom.welcome);
    }
    var isVisitor = msg.senderType === "visitor";
    var bubble = el("div", { class: "cf-msg-bubble", html: _escapeHtml(msg.content) });
    var timeEl = el("div", { class: "cf-msg-time" });
    timeEl.textContent = fmtTime(msg.createdAt);
    var msgId = (msg._id || msg.id || "").toString();
    var msgAttrs = { class: _msgClass(msg, isVisitor) };
    if (msgId) msgAttrs["data-msg-id"] = msgId;
    msgAttrs["data-ts"] = String(ts);
    var msgEl = el("div", msgAttrs, _msgChildren(msg, bubble, timeEl));
    dom.messages.insertBefore(msgEl, insertBefore);
    _updateTimestamps(dom, msgEl);
    dom.messages.scrollTop = dom.messages.scrollHeight;
  }

  // ── Show / hide loading spinner ─────────────────────────────────────────────
  function showLoading(dom, show) {
    dom.loading.style.display = show ? "flex" : "none";
    dom.messages.style.display = show ? "none" : "flex";
  }

  // ── Update unread badge ─────────────────────────────────────────────────────
  function updateBadge(dom, count, fromOtherTab) {
    state.unread = count;
    // Tell other tabs (audit F-21). The value carries a timestamp so the
    // storage event always fires, even when the count itself is unchanged.
    if (!fromOtherTab) {
      lsSet(LS_UNREAD_SYNC, JSON.stringify({ conv: state.conversationId || null, count: count, t: Date.now() }));
    }
    dom.badge.textContent = count > 9 ? "9+" : String(count);
    var show = count > 0 && !state.open;
    if (show) {
      dom.badge.style.display = "block";
      dom.badge.classList.add("cf-show");
    } else {
      dom.badge.style.display = "none";
      dom.badge.classList.remove("cf-show");
    }
  }

  // ── Show notice bar ─────────────────────────────────────────────────────────
  function showNotice(dom, text, onRetry) {
    dom.notice.textContent = text;
    if (onRetry) {
      var btn = el("button", { class: "cf-retry", type: "button", html: "Retry" });
      btn.addEventListener("click", function() { hideNotice(dom); onRetry(); });
      dom.notice.appendChild(btn);
    }
    dom.notice.classList.add("cf-show");
  }
  function hideNotice(dom) {
    dom.notice.classList.remove("cf-show");
  }

  // ── Open / close panel ──────────────────────────────────────────────────────
  function openPanel(dom) {
    state.open = true;
    dom.panel.classList.add("cf-visible");
    dom.bubble.classList.add("cf-open");
    _updateOperatingHoursUI(dom);
    updateBadge(dom, 0);
    setTimeout(function() { dom.input.focus(); }, 250);
    // Mark as read
    if (state.conversationId && state.socket && state.connected) {
      state.socket.emit("visitor:read", { conversationId: state.conversationId });
      state.socket.emit("visitor:panel_open", { conversationId: state.conversationId });
    }
    dom.messages.scrollTop = dom.messages.scrollHeight;
  }

  function closePanel(dom) {
    state.open = false;
    dom.panel.classList.remove("cf-visible");
    dom.bubble.classList.remove("cf-open");
    if (state.conversationId && state.socket && state.connected) {
      state.socket.emit("visitor:panel_close", { conversationId: state.conversationId });
    }
  }

  // ── Panel views: thread / list / report (audit F-16/F-17/F-15) ─────────────
  // Only one is visible at a time; all three share the same header/footer
  // chrome. Enable/disable the closed-conversation banner separately (it's
  // part of the thread view's footer, not a fourth "view").
  function _closeMenu(dom) {
    dom.menuDropdown.classList.remove("cf-show");
  }

  function showThreadView(dom) {
    state.panelView = "thread";
    dom.messages.classList.remove("cf-view-hidden");
    dom.convList.style.display = "none";
    dom.reportView.style.display = "none";
    // Restore whichever footer state actually applies — showListView/
    // showReportView both hide dom.inputRow AND clear dom.closedBanner's
    // cf-show, so coming back to thread view must explicitly re-apply the
    // correct one (input row for an open conversation, banner for a closed
    // one) rather than leaving whatever those views last set, or the footer
    // ends up with NEITHER visible.
    _setClosedBanner(dom, state.isCurrentClosed);
    _closeMenu(dom);
    dom.messages.scrollTop = dom.messages.scrollHeight;
  }

  function showListView(dom) {
    state.panelView = "list";
    dom.messages.classList.add("cf-view-hidden");
    dom.reportView.style.display = "none";
    dom.convList.style.display = "block";
    dom.inputRow.classList.add("cf-view-hidden");
    dom.closedBanner.classList.remove("cf-show");
    _closeMenu(dom);
    renderConversationList(dom);
  }

  function showReportView(dom) {
    state.panelView = "report";
    dom.messages.classList.add("cf-view-hidden");
    dom.convList.style.display = "none";
    dom.reportView.style.display = "block";
    dom.inputRow.classList.add("cf-view-hidden");
    dom.closedBanner.classList.remove("cf-show");
    dom.reportStatus.textContent = "";
    dom.reportStatus.className = "";
    dom.reportTextarea.value = "";
    _closeMenu(dom);
    setTimeout(function() { dom.reportTextarea.focus(); }, 50);
  }

  // Only valid to call while in thread view — list/report views manage
  // dom.inputRow's visibility themselves via the cf-view-hidden class.
  function _setClosedBanner(dom, isClosed) {
    state.isCurrentClosed = isClosed;
    if (isClosed) {
      dom.inputRow.classList.add("cf-view-hidden");
      dom.closedBanner.classList.add("cf-show");
      dom.input.disabled = true;
      dom.send.disabled = true;
    } else {
      dom.closedBanner.classList.remove("cf-show");
      dom.inputRow.classList.remove("cf-view-hidden");
      // Let the operating-hours check re-apply its own disabled state rather
      // than unconditionally re-enabling — being closed and being outside
      // operating hours are independent reasons the input can be disabled.
      _updateOperatingHoursUI(dom);
      if (state.prechatPending) dom.inputRow.classList.add("cf-view-hidden");
    }
  }

  // ── Pre-chat identity capture (audit F-20) ──────────────────────────────────
  function _setPrechat(dom, pending) {
    state.prechatPending = pending;
    dom.prechat.classList.toggle("cf-show", pending);
    if (pending) dom.inputRow.classList.add("cf-view-hidden");
    else _setClosedBanner(dom, state.isCurrentClosed);
  }

  function _finishPrechat(dom) {
    lsSet(LS_PRECHAT, "1");
    _setPrechat(dom, false);
    setTimeout(function() { dom.input.focus(); }, 50);
  }

  function submitPrechat(dom) {
    var name  = dom.preName.value.trim();
    var email = dom.preEmail.value.trim();
    if (!name && !email) { _finishPrechat(dom); return; }
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      dom.preErr.textContent = "Please enter a valid email address, or skip.";
      return;
    }
    dom.preErr.textContent = "";
    dom.preGo.disabled = true;
    var metadata = {};
    if (name)  metadata.name  = name;
    if (email) metadata.email = email;
    // Re-hit the (idempotent) registration endpoint, which merges metadata
    // into the existing visitor. A failure must never block the chat itself.
    // Must carry the visitor's token: a bare visitorId no longer resumes a session
    // (security pass), so without it this would create a second, stray visitor.
    var preHeaders = { "Content-Type": "application/json" };
    if (state.visitorToken) preHeaders["Authorization"] = "Bearer " + state.visitorToken;
    fetch(API_BASE + "/api/v1/widget/visitor", {
      method: "POST",
      headers: preHeaders,
      body: JSON.stringify({ widgetId: WIDGET_ID, visitorId: state.visitorId, metadata: metadata }),
    })
      .catch(function() {})
      .then(function() { dom.preGo.disabled = false; _finishPrechat(dom); });
  }

  function _relativeTime(ts) {
    var diffMs = Date.now() - new Date(ts).getTime();
    var mins = Math.round(diffMs / 60000);
    if (mins < 1) return "just now";
    if (mins < 60) return mins + "m ago";
    var hrs = Math.round(mins / 60);
    if (hrs < 24) return hrs + "h ago";
    var days = Math.round(hrs / 24);
    if (days < 7) return days + "d ago";
    return new Date(ts).toLocaleDateString();
  }

  // ── Conversation list (audit F-16/F-17) ─────────────────────────────────────
  function renderConversationList(dom) {
    dom.convList.innerHTML = "";
    for (var i = 0; i < 4; i++) dom.convList.appendChild(el("div", { class: "cf-skel cf-skel-row" }));

    fetch(API_BASE + "/api/v1/widget/conversations", {
      headers: { "Authorization": "Bearer " + state.visitorToken },
    })
      .then(function(r) { return r.json(); })
      .then(function(data) {
        dom.convList.innerHTML = "";
        var convos = (data && data.status === "success" && data.data.conversations) || [];
        if (!convos.length) {
          dom.convList.appendChild(el("div", {
            id: "cf-conv-list-empty",
            html: "No conversations yet. Start a new chat to say hello!",
          }));
          return;
        }
        convos.forEach(function(c) {
          var id = (c._id || c.id || "").toString();
          var isClosed = c.status === "closed";
          var dot = el("div", { class: "cf-conv-row-dot" + (isClosed ? " cf-closed" : "") });
          var subject = el("div", { class: "cf-conv-row-subject", html: _escapeHtml(c.subject || "Conversation") });
          var time = el("div", { class: "cf-conv-row-time", html: _relativeTime(c.updatedAt || c.createdAt) });
          var status = el("div", {
            class: "cf-conv-row-status",
            html: isClosed ? "Closed" : (c.status === "open" ? "Active" : "Waiting for reply"),
          });
          var top = el("div", { class: "cf-conv-row-top" }, [subject, time]);
          var body = el("div", { class: "cf-conv-row-body" }, [top, status]);
          var rowChildren = [dot, body];
          if (!isClosed && c.unreadByVisitor > 0) {
            rowChildren.push(el("div", { class: "cf-conv-row-unread", html: c.unreadByVisitor > 9 ? "9+" : String(c.unreadByVisitor) }));
          }
          var row = el("div", { class: "cf-conv-row" }, rowChildren);
          row.style.color = (state.config && state.config.settings && state.config.settings.color) || "#6366f1";
          row.addEventListener("click", function() { openConversationFromList(dom, { id: id, status: c.status }); });
          dom.convList.appendChild(row);
        });
      })
      .catch(function() {
        dom.convList.innerHTML = "";
        var errBlock = el("div", { class: "cf-retry-block", html: "Couldn't load your conversations. Check your connection." });
        var retryBtn = el("button", { class: "cf-retry", type: "button", html: "Try again" });
        retryBtn.addEventListener("click", function() { renderConversationList(dom); });
        errBlock.appendChild(retryBtn);
        dom.convList.appendChild(errBlock);
      });
  }

  // Switch the thread view to a specific conversation chosen from the list.
  // Closed conversations are loaded read-only and never join a socket room —
  // no new messages can arrive in one, so there's nothing to subscribe to.
  function openConversationFromList(dom, conv) {
    state.conversationId = conv.id;
    lsSet(LS_CONV_ID, conv.id);
    showThreadView(dom);
    clearMessages(dom);
    fetchHistory(dom, conv.id);
    _setClosedBanner(dom, conv.status === "closed");

    if (conv.status !== "closed" && state.socket && state.connected) {
      state.socket.emit("visitor:join", { conversationId: conv.id });
      if (state.open) state.socket.emit("visitor:panel_open", { conversationId: conv.id });
    }
  }

  // Start a fresh conversation — deliberately does NOT touch any existing
  // conversation. The next message sent with no conversationId creates a new
  // one server-side (visitor.handler.js's visitor:message already supports
  // this — see AUDIT_2026-09-21.md F-16, this was already true, just never
  // reachable from the widget UI before).
  function startNewChat(dom, opts) {
    state.conversationId = null;
    lsDel(LS_CONV_ID);
    lsDel(LS_LAST_MSG_TS);
    state.lastMsgTs = null;
    showThreadView(dom);
    clearMessages(dom);
    _setClosedBanner(dom, false);
    if (!(opts && opts.quiet)) setTimeout(function() { dom.input.focus(); }, 50);
  }

  // End the conversation currently in view (audit F-14).
  function endCurrentChat(dom) {
    if (!state.conversationId || state.isCurrentClosed) return;
    if (!window.confirm("End this chat? You can always start a new one.")) return;
    if (state.socket && state.connected) {
      state.socket.emit("visitor:close", { conversationId: state.conversationId });
    }
    // The server's conversation:closed broadcast (which we're joined to
    // receive, since ending a chat implies it was the one in view) applies
    // the closed banner — no need to duplicate that here.
  }

  // Submit the report-an-issue form (audit F-15).
  function submitReport(dom) {
    var message = dom.reportTextarea.value.trim();
    if (!message) {
      dom.reportStatus.textContent = "Please describe the issue first.";
      dom.reportStatus.className = "cf-err";
      return;
    }
    dom.reportSubmit.disabled = true;
    dom.reportStatus.textContent = "";
    dom.reportStatus.className = "";

    fetch(API_BASE + "/api/v1/widget/report", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Authorization": "Bearer " + state.visitorToken },
      body: JSON.stringify({
        message: message,
        // Optional — whichever conversation was in view when "Report an
        // issue" was opened, if any (a visitor can reach this with no
        // conversation started yet, which is fine, see F-15's controller).
        conversationId: state.conversationId || undefined,
      }),
    })
      .then(function(r) { return r.json().then(function(j) { return { status: r.status, body: j }; }); })
      .then(function(res) {
        dom.reportSubmit.disabled = false;
        if (res.status >= 200 && res.status < 300 && res.body && res.body.status === "success") {
          dom.reportStatus.textContent = "Thanks — your report has been sent.";
          dom.reportStatus.className = "cf-ok";
          dom.reportTextarea.value = "";
          setTimeout(function() { showThreadView(dom); }, 1200);
        } else {
          dom.reportStatus.textContent = (res.body && res.body.message) || "Couldn't send your report. Please try again.";
          dom.reportStatus.className = "cf-err";
        }
      })
      .catch(function() {
        dom.reportSubmit.disabled = false;
        dom.reportStatus.textContent = "Network error — please try again.";
        dom.reportStatus.className = "cf-err";
      });
  }

  // ── Fetch conversation history via REST ─────────────────────────────────────
  // opts.fromBoot: the conversation id came from a previous page load — if it has since been
  // closed, start a fresh chat instead of dropping the visitor into a dead thread (it stays under "Past chats").
  function fetchHistory(dom, conversationId, opts) {
    showLoading(dom, true);
    // Always fetch full history on page load — never use since= here.
    // Reset lastMsgTs in memory so any _syncMessages calls that fire
    // concurrently don't use a stale cursor and skip messages.
    state.lastMsgTs = null;
    var url = API_BASE + "/api/v1/widget/conversations/" + conversationId + "/messages?limit=50";
    fetch(url, {
      headers: { "Authorization": "Bearer " + state.visitorToken },
    })
      .then(function(r) { return r.json(); })
      .then(function(data) {
        showLoading(dom, false);
        if (state.conversationId !== conversationId) return; // visitor switched threads while this loaded
        var convInfo = data.status === "success" && data.data && data.data.conversation;
        if (convInfo && convInfo.status === "closed" && opts && opts.fromBoot) {
          startNewChat(dom, { quiet: true });
          return;
        }
        if (data.status === "success" && data.data.messages) {
          var msgs = data.data.messages;
          // clearMessages() before rendering — this endpoint is now called
          // whenever the visitor switches conversations (audit F-16), not
          // just once on page load, so the previous conversation's bubbles
          // must not linger.
          clearMessages(dom);
          msgs.forEach(function(m) { renderMessage(dom, m, false); });
          if (msgs.length) {
            var last = msgs[msgs.length - 1];
            lsSet(LS_LAST_MSG_TS, last.createdAt);
            state.lastMsgTs = last.createdAt;
          }
          dom.messages.scrollTop = dom.messages.scrollHeight;
          // Reflect the real status (a reload used to leave a closed thread looking live).
          if (convInfo) _setClosedBanner(dom, convInfo.status === "closed");
        }
      })
      .catch(function() {
        showLoading(dom, false);
        showNotice(dom, "Couldn't load messages.", function() { fetchHistory(dom, conversationId, opts); });
      });
  }

  // ── Send message ─────────────────────────────────────────────────────────────
  function sendMessage(dom, content) {
    if (!content.trim()) return;
    if (!state.connected) {
      showNotice(dom, "Not connected. Trying to reconnect…");
      return;
    }
    // Defensive guard — the input is disabled while a closed conversation is
    // in view (audit F-17), but guard the send path itself too in case this
    // is ever called some other way (e.g. Enter-key handler race).
    if (state.isCurrentClosed) return;

    // Optimistic render — stamp a temp ID so _syncMessages won't duplicate it
    var tempId = "cf_temp_" + Date.now() + "_" + Math.random().toString(36).slice(2, 7);
    renderMessage(dom, {
      content:    content,
      senderType: "visitor",
      createdAt:  new Date().toISOString(),
      _tempId:    tempId,
    });

    state.socket.emit("visitor:message", {
      content:        content,
      widgetId:       WIDGET_ID,
      conversationId: state.conversationId || undefined,
      clientId:       tempId,
    });

    dom.input.value = "";
    dom.input.style.height = "auto";
  }

  // ── Silent background message sync ──────────────────────────────────────────
  // Called after every message:new socket event. Fetches the latest messages
  // from the REST API and renders any that aren't already in the DOM.
  // Uses the stored lastMsgTs as a `since` cursor so the request only returns
  // new messages — not the entire history.
  function _syncMessages(dom) {
    if (!state.conversationId || !state.visitorToken) return;
    var url = API_BASE + "/api/v1/widget/conversations/" + state.conversationId + "/messages?limit=50";
    if (state.lastMsgTs) {
      url += "&since=" + encodeURIComponent(state.lastMsgTs);
    }
    fetch(url, { headers: { "Authorization": "Bearer " + state.visitorToken } })
      .then(function(r) {
        // If the visitor token has expired, refresh identity then retry once
        if (r.status === 401) {
          return new Promise(function(resolve) {
            registerVisitor(state.config, function(err) {
              if (err) return resolve(null);
              fetch(url, { headers: { "Authorization": "Bearer " + state.visitorToken } })
                .then(function(rr) { resolve(rr.json()); })
                .catch(function() { resolve(null); });
            }, /* isReauth */ true);
          });
        }
        return r.json();
      })
      .then(function(data) {
        if (!data || data.status !== "success" || !data.data.messages) return;
        var msgs = data.data.messages;
        if (!msgs.length) return;

        // Collect all data-msg-id values already in the DOM.
        // Also collect temp nodes (cf_temp_*) so we can replace them
        // with confirmed server IDs rather than duplicating.
        var rendered = {};
        var tempNodes = []; // [{node, content}]
        var existing = dom.messages.querySelectorAll("[data-msg-id]");
        for (var i = 0; i < existing.length; i++) {
          var id = existing[i].getAttribute("data-msg-id");
          rendered[id] = true;
          if (id.indexOf("cf_temp_") === 0) {
            var bubbleEl = existing[i].querySelector(".cf-msg-bubble");
            tempNodes.push({ node: existing[i], content: bubbleEl ? bubbleEl.textContent : "" });
          }
        }

        msgs.forEach(function(m) {
          var id = (m._id || m.id || "").toString();
          if (!id || rendered[id]) return; // already shown — skip

          // Check if this server message matches an optimistic temp bubble
          // by comparing content. If matched, upgrade the temp node's id
          // attribute instead of inserting a new bubble.
          var matched = false;
          for (var j = 0; j < tempNodes.length; j++) {
            if (tempNodes[j].content === (m.content || "").trim() &&
                tempNodes[j].node.getAttribute("data-msg-id").indexOf("cf_temp_") === 0) {
              // Upgrade: replace temp id with real server id
              tempNodes[j].node.setAttribute("data-msg-id", id);
              rendered[id] = true;
              tempNodes.splice(j, 1); // consume — don't match again
              matched = true;
              break;
            }
          }

          if (!matched) {
            renderMessageAtCorrectPosition(dom, m);
            rendered[id] = true;
          }
        });

        // Advance the cursor to the last message we just rendered
        var last = msgs[msgs.length - 1];
        if (last && last.createdAt) {
          lsSet(LS_LAST_MSG_TS, last.createdAt);
          state.lastMsgTs = last.createdAt;
        }
      })
      .catch(function() { /* silent — socket delivery is the primary path */ });
  }
  function autoResize(input) {
    input.style.height = "auto";
    input.style.height = Math.min(input.scrollHeight, 100) + "px";
  }

  // ── Connect Socket.IO ────────────────────────────────────────────────────────
  function connectSocket(dom) {
    if (!window.io) {
      showNotice(dom, "Chat unavailable — socket library failed to load.");
      return;
    }

    var socket = window.io(API_BASE, {
      auth:          { token: state.visitorToken },
      transports:    ["websocket", "polling"],
      reconnection:  true,
      reconnectionAttempts: 10,
      reconnectionDelay:    2000,
    });

    state.socket = socket;

    // ── Connected ─────────────────────────────────────────────────────────────
    socket.on("connect", function() {
      state.connected = true;
      hideNotice(dom);

      // Rejoin conversation room if we have one
      if (state.conversationId) {
        socket.emit("visitor:join", { conversationId: state.conversationId });
        if (state.open) {
          socket.emit("visitor:panel_open", { conversationId: state.conversationId });
        }
      }
    });

    // ── Disconnected ──────────────────────────────────────────────────────────
    socket.on("disconnect", function() {
      state.connected = false;
      showNotice(dom, "Connection lost. Reconnecting…");
    });

    socket.on("connect_error", function() {
      state.connected = false;
      showNotice(dom, "Connection failed. Retrying…");
    });

    socket.on("reconnect", function() {
      hideNotice(dom);
      // Re-check agent online status after reconnect
      _pollOnlineStatus();
      // Catch up on any messages we missed while disconnected using the sync helper.
      // _syncMessages uses the stored lastMsgTs as a since-cursor so it only
      // fetches new messages, not the entire history.
      if (state.conversationId) {
        _syncMessages(dom);
        // If panel is open, mark as read and scroll to bottom
        if (state.open) {
          socket.emit("visitor:read", { conversationId: state.conversationId });
          dom.messages.scrollTop = dom.messages.scrollHeight;
        }
      }
    });

    // ── New message ──────────────────────────────────────────────────────────
    socket.on("message:updated", function(data) {
      if (data && data.message) applyMessageUpdate(dom, data.message);
    });
    socket.on("message:new", function(data) {
      var msg = data.message;
      if (!msg) return;

      // Normalise conversationId — MongoDB ObjectId may arrive as an object
      var rawConvId = data.conversationId || (msg && msg.conversationId);
      var convId = rawConvId && typeof rawConvId === "object"
        ? (rawConvId.$oid || rawConvId._id || rawConvId.id || String(rawConvId))
        : String(rawConvId || "");

      // Save the conversation id ONLY if we didn't already have one — this is
      // how the widget learns the server-assigned id for a brand-new
      // conversation right after its first message. It must NOT overwrite an
      // already-set, different conversationId: a visitor can have several
      // conversations now (audit F-16), so receiving an event about a
      // different one must never silently hijack whichever thread is
      // currently in view.
      if (convId && !state.conversationId) {
        state.conversationId = convId;
        lsSet(LS_CONV_ID, convId);
        socket.emit("visitor:join", { conversationId: convId });
      }

      // Guard against rendering a message for a conversation other than the
      // one currently in view. In practice the visitor socket is normally
      // only joined to the currently-viewed conversation's room, but this
      // keeps the render path correct even if that ever changes.
      if (convId && state.conversationId && convId !== state.conversationId) {
        return;
      }

      // Don't re-render our own optimistic visitor messages via socket echo —
      // the optimistic render already shows them immediately.
      // We still run _syncMessages below so the ID gets stamped on the DOM node.
      if (msg.senderType !== "visitor") {
        renderMessage(dom, msg);
      }

      // Always update lastMsgTs and badge for agent messages
      if (msg.senderType !== "visitor") {
        lsSet(LS_LAST_MSG_TS, msg.createdAt);
        state.lastMsgTs = msg.createdAt;

        if (!state.open) {
          updateBadge(dom, state.unread + 1);
        } else {
          socket.emit("visitor:read", { conversationId: state.conversationId });
        }
      }

      // Background sync: fetch from API to stamp IDs on optimistic messages,
      // catch any messages the socket may have missed, and keep lastMsgTs current.
      _syncMessages(dom);
    });

    socket.on("visitor:joined", function(data) {
    });

    // The server refused a message (too fast, too many new chats, too long). The
    // optimistic bubble is not a real message: take it back out, give the text back
    // to the input so nothing the visitor typed is lost, and say why.
    socket.on("visitor:message_rejected", function(data) {
      data = data || {};
      var bubble = data.clientId
        ? dom.messages.querySelector('.cf-msg[data-msg-id="' + String(data.clientId).replace(/"/g, "") + '"]')
        : null;
      if (bubble) {
        var b = bubble.querySelector(".cf-msg-bubble");
        var text = b ? b.textContent : "";
        bubble.parentNode.removeChild(bubble);
        if (text && !dom.input.value) dom.input.value = text;
        // The previous bubble may have hidden its time in favour of the removed one.
        var msgs = dom.messages.querySelectorAll(".cf-msg");
        if (msgs.length) msgs[msgs.length - 1].classList.remove("cf-hide-time");
      }
      var msg = data.reason === "too_long"
        ? "That message is too long. Please shorten it."
        : data.reason === "too_many_conversations"
          ? "You've started several chats recently. Please continue in your existing chat or try again later."
          : "You're sending messages too quickly. Please wait a moment.";
      showNotice(dom, msg);
      clearTimeout(state.rejectNoticeTimer);
      state.rejectNoticeTimer = setTimeout(function() { hideNotice(dom); },
        Math.min(15000, Math.max(4000, Number(data.retryAfterMs) || 0)));
    });
    socket.on("agent:typing", function(data) {
      if (!data.isTyping) {
        dom.typing.classList.remove("cf-show");
        state.agentTyping = false;
        return;
      }
      state.agentTyping = true;
      dom.typing.classList.add("cf-show");
      dom.messages.scrollTop = dom.messages.scrollHeight;

      // Auto-hide after 4s if no further typing event
      clearTimeout(state.agentTypingTimer);
      state.agentTypingTimer = setTimeout(function() {
        dom.typing.classList.remove("cf-show");
        state.agentTyping = false;
      }, 4000);
    });

    socket.on("agent:status_change", function(data) {
      var online = !!data.isOnline;
      dom.statusDot.className = online ? "" : "cf-offline";
      dom.statusText.textContent = online
        ? "Online — ready to chat"
        : (state.config &&
          state.config.settings &&
          state.config.settings.offlineMessage
            ? state.config.settings.offlineMessage
            : "We'll reply soon");
    });

    // ── Agent online / offline (real-time presence) ───────────────────────────
    // The server emits agent:online / agent:offline to the tenant room only.
    // Visitor sockets join the conversation room, not the tenant room, so these
    // events never reach the widget directly. We solve this with a lightweight
    // polling interval on the init endpoint so the header status stays accurate
    // without requiring a full page refresh.
    //
    // Interval sizing: this is presence UI, not message delivery (the socket +
    // _syncMessages cover that), so it doesn't need to be tight. Polling every
    // 10s from every open tab — even ones just sitting idle in the background —
    // plus the message-sync interval below meant a single visitor could burn
    // 12-24 requests/min against the API's shared per-IP rate limit before any
    // real chat activity happened at all; two or three visitors behind the same
    // NAT'd/office-wifi IP could exhaust the budget purely from polling and get
    // everyone on that IP 429'd. Slowed to 30s and skipped entirely while the
    // tab is backgrounded (document.hidden) — see AUDIT_2026-09-21.md F-03.
    function _pollOnlineStatus() {
      if (document.hidden) return;
      fetch(API_BASE + "/api/v1/widget/init/" + WIDGET_ID)
        .then(function(r) { return r.json(); })
        .then(function(data) {
          if (data.status === "success") {
            var online = !!data.data.isOnline;
            dom.statusDot.className = online ? "" : "cf-offline";
            dom.statusText.textContent = online
              ? "Online — ready to chat"
              : (state.config && state.config.settings && state.config.settings.offlineMessage
                  ? state.config.settings.offlineMessage
                  : "We'll reply soon");
            _updateOperatingHoursUI(dom);
          }
        })
        .catch(function() { /* keep last known state on error */ });
    }
    setInterval(_pollOnlineStatus, 30000);
    // Poll immediately on return to the tab instead of waiting up to 30s, since
    // presence may well have changed while backgrounded.
    document.addEventListener("visibilitychange", function() {
      if (!document.hidden) _pollOnlineStatus();
    });

    // ── Background message sync while panel is open ────────────────────────────
    // Guards against missed socket events during brief network hiccups. Same
    // rate-limit-budget reasoning as above — skip while the tab is hidden.
    setInterval(function() {
      if (state.open && state.conversationId && !document.hidden) {
        _syncMessages(dom);
      }
    }, 10000);

    // ── Conversation closed ───────────────────────────────────────────────────
    // Payload: { conversationId, closedBy, closedAt }. A visitor can have
    // several conversations now (audit F-16) — only react if this event is
    // about the one currently in view; a close on a background conversation
    // (not currently open in the thread view) is simply reflected next time
    // the visitor opens the conversation list, no live handling needed for
    // it since the widget doesn't stay joined to rooms it isn't viewing.
    //
    // Deliberately does NOT clear state.conversationId/localStorage the way
    // this used to — the visitor should still be able to SEE the now-closed
    // conversation (audit F-17), just not send into it. "Forgetting" it
    // entirely only happens via an explicit startNewChat().
    socket.on("conversation:closed", function(data) {
      var closedId = data && data.conversationId ? String(data.conversationId) : null;
      if (closedId && closedId !== state.conversationId) return;

      renderMessage(dom, {
        content:       data && data.closedBy === "visitor" ? "You ended this conversation." : "This conversation has been closed.",
        _isSystemNotice: true,
        createdAt:     new Date().toISOString(),
      });
      _setClosedBanner(dom, true);
    });

    // ── Message read receipt ─────────────────────────────────────────────────
    socket.on("message:read", function() {
      // Could add read tick UI here in a future iteration
    });
  }

  // ── Wire events ─────────────────────────────────────────────────────────────
  function wireEvents(dom) {
    // Toggle panel
    dom.bubble.addEventListener("click", function() {
      state.open ? closePanel(dom) : openPanel(dom);
    });

    // Close button in header
    qs("#cf-header-close").addEventListener("click", function() {
      closePanel(dom);
    });

    // Send on button click
    dom.send.addEventListener("click", function() {
      sendMessage(dom, dom.input.value);
    });

    // Send on Enter (not Shift+Enter)
    dom.input.addEventListener("keydown", function(e) {
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        sendMessage(dom, dom.input.value);
      }
    });

    // Visitor typing indicator
    dom.input.addEventListener("input", function() {
      autoResize(dom.input);
      if (!state.conversationId || !state.socket || !state.connected) return;
      state.socket.emit("visitor:typing", {
        conversationId: state.conversationId,
        isTyping: true,
      });
      clearTimeout(state.typingTimer);
      state.typingTimer = setTimeout(function() {
        if (state.socket && state.conversationId) {
          state.socket.emit("visitor:typing", {
            conversationId: state.conversationId,
            isTyping: false,
          });
        }
      }, 2000);
    });

    // Pre-chat identity card (audit F-20)
    dom.preGo.addEventListener("click", function() { submitPrechat(dom); });
    dom.preSkip.addEventListener("click", function() { _finishPrechat(dom); });
    [dom.preName, dom.preEmail].forEach(function(inp) {
      inp.addEventListener("keydown", function(e) { if (e.key === "Enter") { e.preventDefault(); submitPrechat(dom); } });
    });

    // Cross-tab unread sync (audit F-21): another tab of the same site
    // changed the unread count (e.g. the visitor read the message there).
    window.addEventListener("storage", function(e) {
      if (e.key !== LS_UNREAD_SYNC || !e.newValue) return;
      try {
        var d = JSON.parse(e.newValue);
        if (d.conv && state.conversationId && d.conv !== state.conversationId) return;
        updateBadge(dom, d.count || 0, true);
      } catch (err) {}
    });

    // Mark as read when panel gains focus
    dom.panel.addEventListener("click", function() {
      if (state.conversationId && state.socket && state.connected && state.unread > 0) {
        state.socket.emit("visitor:read", { conversationId: state.conversationId });
        updateBadge(dom, 0);
      }
    });

    // ── Header overflow menu (audit F-14/F-15/F-16/F-17) ───────────────────────
    dom.menuBtn.addEventListener("click", function(e) {
      e.stopPropagation();
      dom.menuEndChat.disabled = !state.conversationId || state.isCurrentClosed;
      dom.menuDropdown.classList.toggle("cf-show");
    });
    // Close the dropdown on any click outside it (menu button already
    // stopPropagation()s its own click so it doesn't immediately re-close).
    document.addEventListener("click", function(e) {
      if (!dom.menuDropdown.contains(e.target)) _closeMenu(dom);
    });

    dom.menuHistory.addEventListener("click", function() { showListView(dom); });
    dom.menuNewChat.addEventListener("click", function() { startNewChat(dom); });
    dom.menuEndChat.addEventListener("click", function() { endCurrentChat(dom); _closeMenu(dom); });
    dom.menuReport.addEventListener("click", function() { showReportView(dom); });

    dom.closedNewChatBtn.addEventListener("click", function() { startNewChat(dom); });

    dom.reportSubmit.addEventListener("click", function() { submitReport(dom); });
    dom.reportCancel.addEventListener("click", function() { showThreadView(dom); });
  }

  // ── Load Socket.IO from CDN ──────────────────────────────────────────────────
  function loadSocketIO(callback) {
    if (window.io) return callback();
    var script = document.createElement("script");
    script.src = SOCKET_IO_CDN;
    script.async = true;
    script.onload = callback;
    script.onerror = function() {
      console.warn("[ChatFlow] Failed to load Socket.IO from CDN");
      callback(); // continue — socket will be unavailable but UI still renders
    };
    document.head.appendChild(script);
  }

  // ── Register visitor with the API ────────────────────────────────────────────
  // `isReauth`: true when this call is a silent token-refresh retry (from
  // _syncMessages's 401 handling), not the initial boot(). On a reauth call
  // we must NOT run the existingConversation auto-resume logic below — a
  // visitor can now be viewing any of several conversations (audit F-16),
  // and blindly re-adopting "the" default active conversation on token
  // refresh would silently switch their view out from under them if they
  // were looking at a different one via the conversation list.
  function registerVisitor(config, callback, isReauth) {
    var body = {
      widgetId:  WIDGET_ID,
      visitorId: state.visitorId || undefined,
      currentPage: window.location.href,
      browser: navigator.userAgent,
      // The server only reads `metadata` — name/email given at the top level
      // of cfg.visitor used to be silently dropped, so fold them in here.
      metadata: cfg.visitor
        ? Object.assign({}, cfg.visitor.metadata,
            cfg.visitor.name  ? { name:  cfg.visitor.name }  : null,
            cfg.visitor.email ? { email: cfg.visitor.email } : null)
        : undefined,
    };

    // A visitorId alone can't resume a session (it isn't a credential): send the
    // token the server issued for it. An expired token is still accepted for
    // re-auth within the server's resume window.
    var regHeaders = { "Content-Type": "application/json" };
    if (state.visitorToken) regHeaders["Authorization"] = "Bearer " + state.visitorToken;

    fetch(API_BASE + "/api/v1/widget/visitor", {
      method:  "POST",
      headers: regHeaders,
      body:    JSON.stringify(body),
    })
      .then(function(r) { return r.json(); })
      .then(function(data) {
        if (data.status !== "success") throw new Error(data.message);
        var d = data.data;
        // Persist identity
        lsSet(LS_VISITOR_ID,    d.visitor.visitorId);
        lsSet(LS_VISITOR_TOKEN, d.visitorToken);
        if (state.visitorId !== d.visitor.visitorId) identity.sent = null; // a new visitor needs the token again
        var prevVisitorId = confirmedVisitorId;
        state.visitorId    = d.visitor.visitorId;
        state.visitorToken = d.visitorToken;
        confirmedVisitorId = d.visitor.visitorId;
        // A token is bound to one visitor id: when the id changed (stale session replaced by a new
        // visitor), the host must mint a new one, so ask the provider again.
        var idChanged = !!prevVisitorId && prevVisitorId !== confirmedVisitorId;
        if (typeof cfg.identityTokenProvider === "function" && (identity.token === null || idChanged)) refreshIdentity();
        else sendIdentity();
        if (prevVisitorId !== confirmedVisitorId) notifyVisitorId();
        if (!identity.timer && typeof cfg.identityTokenProvider === "function") {
          identity.timer = setInterval(refreshIdentity, 10 * 60 * 1000);
        }

        // Restore conversation if one exists — always trust the server's response
        // over stale localStorage. The server returns the active pending/open
        // conversation for this visitor, which is the authoritative source.
        // Skipped entirely on a reauth call — see isReauth comment above.
        if (!isReauth && d.existingConversation) {
          var rawId = d.existingConversation.conversationId;
          var serverConvId = rawId && typeof rawId === "object"
            ? (rawId.$oid || rawId._id || rawId.id || String(rawId))
            : String(rawId || "");
          // If the server gave us a different (or first-time) conversationId,
          // reset lastMsgTs so we load the full history rather than a partial since-window.
          if (state.conversationId !== serverConvId) {
            state.conversationId = serverConvId;
            lsSet(LS_CONV_ID, serverConvId);
            // Wipe the stale timestamp so fetchHistory loads the full 50 messages
            lsDel(LS_LAST_MSG_TS);
            state.lastMsgTs = null;
          }
          if (d.existingConversation.unreadByVisitor > 0) {
            state.unread = d.existingConversation.unreadByVisitor;
          }
        }
        callback(null, d);
      })
      .catch(function(err) {
        callback(err);
      });
  }

  // ── Verified identity (optional) ────────────────────────────────────────────
  // The host page's own backend signs a short-lived token bound to this visitor; the widget
  // only carries it to ChatFlow, which passes it on for verification. It is never shown or logged.
  //   ChatFlow.identify(token)            // after login (call again before it expires; "" / null on logout)
  //   ChatFlowConfig.identityToken        // or set before the script loads
  //   ChatFlowConfig.identityTokenProvider = function (visitorId) { return fetchTokenPromise; }  // refreshed every 10 min
  //
  // The token's `vid` claim must equal this visitor's id, so the host needs to read it:
  //   ChatFlow.getVisitorId()             // id once the visitor is registered with ChatFlow, else null
  //   ChatFlow.onVisitorId(function (id) {})  // now if already known, and again if the id ever changes
  //   ChatFlowConfig.onVisitorId = function (id) {}   // same, usable before the script loads
  //   identityTokenProvider(visitorId)    // the provider also receives the id (extra argument; old providers ignore it)
  var confirmedVisitorId = null; // set only after the server confirmed it this page load (localStorage may be stale)
  var visitorIdListeners = typeof cfg.onVisitorId === "function" ? [cfg.onVisitorId] : [];
  function callVisitorIdListener(fn) {
    try { fn(confirmedVisitorId); } catch (e) { console.warn("[ChatFlow] onVisitorId callback failed:", e && e.message); }
  }
  function notifyVisitorId() { visitorIdListeners.slice().forEach(callVisitorIdListener); }
  var identity = { token: cfg.identityToken ? String(cfg.identityToken) : null, sent: null, timer: null };

  function sendIdentity() {
    if (!state.visitorToken || identity.token === null || identity.token === identity.sent) return;
    var t = identity.token;
    fetch(API_BASE + "/api/v1/widget/visitor/identify", {
      method:  "POST",
      headers: { "Content-Type": "application/json", "Authorization": "Bearer " + state.visitorToken },
      body:    JSON.stringify({ identityToken: t }),
    }).then(function(r) { if (r.ok) identity.sent = t; }).catch(function() {});
  }

  function refreshIdentity() {
    if (typeof cfg.identityTokenProvider !== "function") return;
    try {
      Promise.resolve(cfg.identityTokenProvider(state.visitorId)).then(function(tok) {
        identity.token = tok ? String(tok) : "";
        sendIdentity();
      }).catch(function() {});
    } catch (e) { /* host provider failed: keep the current token */ }
  }

  window.ChatFlow = window.ChatFlow || {};
  window.ChatFlow.getVisitorId = function() { return confirmedVisitorId; };
  window.ChatFlow.onVisitorId = function(fn) {
    if (typeof fn !== "function") return;
    visitorIdListeners.push(fn);
    if (confirmedVisitorId) callVisitorIdListener(fn);
  };
  window.ChatFlow.identify = function(token) {
    identity.token = token ? String(token) : "";
    sendIdentity();
  };

  // ── Bootstrap ───────────────────────────────────────────────────────────────
  function boot() {
    // 1. Fetch widget config
    fetch(API_BASE + "/api/v1/widget/init/" + WIDGET_ID)
      .then(function(r) { return r.json(); })
      .then(function(data) {
        if (data.status !== "success") throw new Error(data.message || "Widget not found");
        state.config = data.data;
        state.ready  = true;

        // 2. Build DOM
        var dom = buildDOM(state.config);

        // Set initial unread badge (from localStorage)
        if (state.unread > 0) updateBadge(dom, state.unread);

        // 3. Register visitor (or resume session)
        registerVisitor(state.config, function(err, reg) {
          if (err) {
            console.warn("[ChatFlow] Visitor registration failed:", err.message);
            return;
          }

          // Pre-chat identity card: only for a visitor we know nothing about
          // and who hasn't chatted yet; once per visitor; tenants can opt out
          // with ChatFlowConfig.prechatForm = false (audit F-20). Details the host
          // system already supplied (ChatFlowConfig.visitor -> stored server-side)
          // are never asked for again: any of name / email / phone counts as known.
          var md = (reg && reg.visitor && reg.visitor.metadata) || {};
          if (cfg.prechatForm !== false && !reg.existingConversation &&
              !md.name && !md.email && !md.phone && !lsGet(LS_PRECHAT)) {
            _setPrechat(dom, true);
          }

          // 4. Load Socket.IO then connect
          loadSocketIO(function() {
            connectSocket(dom);

            // 5. If returning visitor with existing conversation, load history
            if (state.conversationId) {
              fetchHistory(dom, state.conversationId, { fromBoot: true });
            } else {
              showLoading(dom, false);
            }
          });
        });

        // 6. Wire UI events (independent of async flow)
        wireEvents(dom);
      })
      .catch(function(err) {
        console.warn("[ChatFlow] Failed to initialise widget:", err.message);
      });
  }

  // ── Run when DOM is ready ────────────────────────────────────────────────────
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }

})(window, document);

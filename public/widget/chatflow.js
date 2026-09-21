/*!
 * chatflow.js — Self-contained embed widget
 * Phase 9 | ChatFlow Live Chat | v1.1.0
 *
 * Usage:
 *   <script>
 *     window.ChatFlowConfig = { widgetId: "cf_xxxxxxxxxxxx" };
 *   </script>
 *   <script src="https://your-api.chatflow.app/widget/chatflow.js" async></script>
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
    conversationId: cfg.conversationId || lsGet(LS_CONV_ID),
    lastMsgTs:      lsGet(LS_LAST_MSG_TS),
    agentTyping:    false,
    agentTypingTimer: null,
    typingTimer:    null,
    unread:         0,
    config:         null,
    socket:         null,
    messages:       [],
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
    "  #cf-bubble { bottom: 20px !important; }",
    "}",

    /* ── Header ── */
    "#cf-header { padding: 16px 20px !important; display: flex !important; align-items: center !important; gap: 12px !important; flex-shrink: 0 !important; min-height: 72px !important;",
    "  background: currentColor !important; }",
    "#cf-header-avatar { width: 44px !important; height: 44px !important; border-radius: 50% !important; background: rgba(255,255,255,.22) !important;",
    "  display: flex !important; align-items: center !important; justify-content: center !important; flex-shrink: 0 !important;",
    "  border: 2px solid rgba(255,255,255,.3) !important; }",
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

    /* ── Messages area ── */
    "#cf-messages { flex: 1 !important; overflow-y: auto !important; padding: 20px 16px 8px !important; display: flex !important; flex-direction: column !important;",
    "  gap: 4px !important; scroll-behavior: smooth !important; background: #f8fafc !important; }",
    "#cf-messages::-webkit-scrollbar { width: 4px; }",
    "#cf-messages::-webkit-scrollbar-track { background: transparent; }",
    "#cf-messages::-webkit-scrollbar-thumb { background: #cbd5e1; border-radius: 4px; }",

    /* ── Welcome message ── */
    "#cf-welcome { text-align: center; padding: 20px 20px 12px; }",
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
    "#cf-spinner { width: 30px; height: 30px; border: 3px solid #e2e8f0; border-radius: 50%;",
    "  border-top-color: currentColor; animation: cf-spin .65s linear infinite; }",
    "#cf-loading-text { font-size: 13px; color: #94a3b8; }",
    "@keyframes cf-spin { to { transform: rotate(360deg); } }",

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
  var ICON_CLOSE = "M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z";
  var ICON_SEND  = "M2.01 21L23 12 2.01 3 2 10l15 2-15 2z";
  var ICON_AGENT = "M12 12c2.7 0 4.8-2.1 4.8-4.8S14.7 2.4 12 2.4 7.2 4.5 7.2 7.2 9.3 12 12 12zm0 2.4c-3.2 0-9.6 1.6-9.6 4.8v2.4h19.2v-2.4c0-3.2-6.4-4.8-9.6-4.8z";

  // ── Inject CSS ──────────────────────────────────────────────────────────────
  function injectStyles(color) {
    // Remove any previously injected style to avoid duplicates on re-init
    var old = document.getElementById("cf-styles");
    if (old) old.parentNode.removeChild(old);

    var styleEl = document.createElement("style");
    styleEl.id = "cf-styles";
    styleEl.textContent = CSS.replace(/currentColor/g, color || "#6366f1");

    // Append to <body> so our rules come AFTER all <head> stylesheets
    // in the cascade, giving us the highest specificity without needing
    // to add !important to every single property.
    // Falls back to <head> if body isn't available yet.
    (document.body || document.head).appendChild(styleEl);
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

    var chatIcon  = svgIcon(ICON_CHAT);  chatIcon.classList.add("cf-chat-icon");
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
    avatarEl.appendChild(svgIcon(ICON_AGENT));

    var statusDot  = el("span", { id: "cf-status-dot",  class: config.isOnline ? "" : "cf-offline" });
    var statusText = el("span", { id: "cf-status-text" });
    statusText.textContent = config.isOnline ? "Online — ready to chat" : (config.settings.offlineMessage || "We'll reply soon");

    var headerInfo = el("div", { id: "cf-header-info" }, [
      el("div", { id: "cf-header-name", html: config.name || "Support" }),
      el("div", { id: "cf-header-status" }, [statusDot, statusText]),
    ]);

    var closeBtn = el("button", { id: "cf-header-close", "aria-label": "Close chat" });
    closeBtn.appendChild(svgIcon(ICON_CLOSE));

    var header = el("div", { id: "cf-header", style: "background:" + color }, [
      avatarEl, headerInfo, closeBtn,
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
    messagesEl.appendChild(welcomeEl);
    messagesEl.appendChild(typingEl);

    // Loading spinner (shown while fetching history)
    var loadingEl = el("div", { id: "cf-loading" }, [
      el("div", { id: "cf-spinner", style: "border-top-color:" + color }),
      el("div", { id: "cf-loading-text", html: "Loading messages…" }),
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
    var footer = el("div", { id: "cf-footer" }, [
      noticeEl,
      el("div", { id: "cf-input-row" }, [attachBtn, inputEl, sendBtn]),
      config.settings.showBranding !== false ? branding : null,
    ]);
    footer.appendChild(fileInput);

    _updateOperatingHoursUI({
      input: inputEl, send: sendBtn, statusDot: statusDot, statusText: statusText
    });

    panel.appendChild(header);
    panel.appendChild(loadingEl);
    panel.appendChild(messagesEl);
    panel.appendChild(footer);

    // Wrapper
    var wrapper = el("div", { id: "cf-widget" });
    wrapper.appendChild(badge);
    wrapper.appendChild(bubble);
    wrapper.appendChild(panel);

    document.body.appendChild(wrapper);
    // Inject styles AFTER appending to body so the <style> tag is last
    // in document order, giving it the highest cascade priority over
    // any framework CSS (Tailwind, Bootstrap, Next.js global styles, etc.)
    injectStyles(color);

    attachBtn.addEventListener("click", function() { fileInput.click(); });
    fileInput.addEventListener("change", function() {
      if (!fileInput.files || !fileInput.files[0]) return;
      if (!state.conversationId || !state.visitorToken) return;
      var form = new FormData();
      form.append("conversationId", state.conversationId);
      form.append("file", fileInput.files[0]);
      var name = fileInput.files[0].name || "";
      form.append("content", name);
      attachBtn.disabled = true;
      _appendSystemNote(dom, "Uploading: " + name);
      fetch(API_BASE + "/api/v1/upload", {
        method: "POST",
        headers: { "Authorization": "Bearer " + state.visitorToken },
        body: form,
      })
      .then(function(r) { return r.json().then(function(j){ return {status:r.status, body:j}; }); })
      .then(function(res) {
        attachBtn.disabled = false; fileInput.value = "";
        if (res.status >= 200 && res.status < 300 && res.body && res.body.status === "success") {
          var msg = res.body.data && res.body.data.message ? res.body.data.message : null;
          if (msg) {
            try {
              renderMessage(dom, msg, true);
              _appendSystemNote(dom, "Upload success: " + (msg.type || "file"));
            } catch (e) {
              console.warn("[ChatFlow] render upload message error", e);
            }
          } else {
            _appendSystemNote(dom, "Upload succeeded");
          }
        } else {
          var m = (res.body && res.body.message) ? res.body.message : "Upload failed";
          _appendSystemNote(dom, "Upload error: " + m);
        }
      })
      .catch(function(err) {
        attachBtn.disabled = false; fileInput.value = "";
        _appendSystemNote(dom, "Upload error: " + (err && err.message ? err.message : "network"));
      });
    });

    return { bubble: bubble, badge: badge, panel: panel, messages: messagesEl,
             input: inputEl, send: sendBtn, notice: noticeEl, loading: loadingEl,
             typing: typingEl, welcome: welcomeEl, statusDot: statusDot, statusText: statusText };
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
    var oh = state.config.settings.operatingHours;
    var open = _isWithinOperatingHours(oh);
    if (!open) {
      dom.input.disabled = true;
      dom.send.disabled = true;
      dom.input.placeholder = state.config.settings.offlineMessage || "We're currently offline.";
      dom.statusDot.className = "cf-offline";
    } else if (dom.input.placeholder !== "Conversation closed") {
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
      } else {
        bubble = el("div", { class: "cf-msg-bubble", html: _escapeHtml(msg.content) });
      }
      var timeEl = el("div", { class: "cf-msg-time" });
      timeEl.textContent = fmtTime(msg.createdAt || Date.now());

      var msgAttrs = { class: "cf-msg " + (isVisitor ? "cf-visitor" : "cf-agent") };
      // Stamp the server _id (or a temp id for optimistic messages) so
      // _syncMessages can deduplicate — temp ids are prefixed "cf_temp_"
      var msgId = (msg._id || msg.id || msg._tempId || "").toString();
      if (msgId) msgAttrs["data-msg-id"] = msgId;
      // Stamp timestamp so renderMessageAtCorrectPosition can sort by time
      if (msg.createdAt) msgAttrs["data-ts"] = String(new Date(msg.createdAt).getTime());

      var msgEl = el("div", msgAttrs, [bubble, timeEl]);
      dom.messages.insertBefore(msgEl, typingEl);
      _updateTimestamps(dom, msgEl);
    }

    if (scroll !== false) {
      dom.messages.scrollTop = dom.messages.scrollHeight;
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
    var msgAttrs = { class: "cf-msg " + (isVisitor ? "cf-visitor" : "cf-agent") };
    if (msgId) msgAttrs["data-msg-id"] = msgId;
    msgAttrs["data-ts"] = String(ts);
    var msgEl = el("div", msgAttrs, [bubble, timeEl]);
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
  function updateBadge(dom, count) {
    state.unread = count;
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
  function showNotice(dom, text) {
    dom.notice.textContent = text;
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

  // ── Fetch conversation history via REST ─────────────────────────────────────
  function fetchHistory(dom, conversationId) {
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
        if (data.status === "success" && data.data.messages) {
          var msgs = data.data.messages;
          msgs.forEach(function(m) { renderMessage(dom, m, false); });
          if (msgs.length) {
            var last = msgs[msgs.length - 1];
            lsSet(LS_LAST_MSG_TS, last.createdAt);
            state.lastMsgTs = last.createdAt;
          }
          dom.messages.scrollTop = dom.messages.scrollHeight;
        }
      })
      .catch(function() {
        showLoading(dom, false);
        showNotice(dom, "Couldn't load messages. Check your connection.");
      });
  }

  // ── Send message ─────────────────────────────────────────────────────────────
  function sendMessage(dom, content) {
    if (!content.trim()) return;
    if (!state.connected) {
      showNotice(dom, "Not connected. Trying to reconnect…");
      return;
    }

    // Optimistic render — stamp a temp ID so _syncMessages won't duplicate it
    var tempId = "cf_temp_" + Date.now();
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
            });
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
    socket.on("message:new", function(data) {
      var msg = data.message;
      if (!msg) return;

      // Normalise conversationId — MongoDB ObjectId may arrive as an object
      var rawConvId = data.conversationId || (msg && msg.conversationId);
      var convId = rawConvId && typeof rawConvId === "object"
        ? (rawConvId.$oid || rawConvId._id || rawConvId.id || String(rawConvId))
        : String(rawConvId || "");

      // Save the conversation id from the first message if we didn't have one,
      // then join the conversation room so subsequent agent messages arrive.
      if (convId && (!state.conversationId || state.conversationId !== convId)) {
        state.conversationId = convId;
        lsSet(LS_CONV_ID, convId);
        socket.emit("visitor:join", { conversationId: convId });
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
    socket.on("conversation:closed", function() {
      renderMessage(dom, {
        content:       "This conversation has been closed.",
        _isSystemNotice: true,
        createdAt:     new Date().toISOString(),
      });
      dom.input.disabled = true;
      dom.send.disabled  = true;
      dom.input.placeholder = "Conversation closed";
      // Clear stored conversation so a new one can start
      lsDel(LS_CONV_ID);
      lsDel(LS_LAST_MSG_TS);
      state.conversationId = null;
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

    // Mark as read when panel gains focus
    dom.panel.addEventListener("click", function() {
      if (state.conversationId && state.socket && state.connected && state.unread > 0) {
        state.socket.emit("visitor:read", { conversationId: state.conversationId });
        updateBadge(dom, 0);
      }
    });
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
  function registerVisitor(config, callback) {
    var body = {
      widgetId:  WIDGET_ID,
      visitorId: state.visitorId || undefined,
      currentPage: window.location.href,
      browser: navigator.userAgent,
      name: cfg.visitor ? cfg.visitor.name : undefined,
      email: cfg.visitor ? cfg.visitor.email : undefined,
      metadata: cfg.visitor ? cfg.visitor.metadata : undefined,
    };

    fetch(API_BASE + "/api/v1/widget/visitor", {
      method:  "POST",
      headers: { "Content-Type": "application/json" },
      body:    JSON.stringify(body),
    })
      .then(function(r) { return r.json(); })
      .then(function(data) {
        if (data.status !== "success") throw new Error(data.message);
        var d = data.data;
        // Persist identity
        lsSet(LS_VISITOR_ID,    d.visitor.visitorId);
        lsSet(LS_VISITOR_TOKEN, d.visitorToken);
        state.visitorId    = d.visitor.visitorId;
        state.visitorToken = d.visitorToken;

        // Restore conversation if one exists — always trust the server's response
        // over stale localStorage. The server returns the active pending/open
        // conversation for this visitor, which is the authoritative source.
        if (d.existingConversation) {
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
        registerVisitor(state.config, function(err) {
          if (err) {
            console.warn("[ChatFlow] Visitor registration failed:", err.message);
            return;
          }

          // 4. Load Socket.IO then connect
          loadSocketIO(function() {
            connectSocket(dom);

            // 5. If returning visitor with existing conversation, load history
            if (state.conversationId) {
              fetchHistory(dom, state.conversationId);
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

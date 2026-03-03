(() => {
  const qs = (id) => document.getElementById(id);
  const token = new URLSearchParams(location.search).get("token") || "";
  const apiBase = location.origin + "/api/v1";
  const passwordEl = qs("password");
  const submitBtn = qs("submitBtn");
  const cancelBtn = qs("cancelBtn");
  const errEl = qs("error");
  const okEl = qs("success");

  const show = (el, text) => { el.textContent = text || ""; el.style.display = "block"; };
  const hide = (el) => { el.style.display = "none"; el.textContent = ""; };

  cancelBtn.addEventListener("click", () => { location.href = "/"; });

  submitBtn.addEventListener("click", () => {
    hide(errEl); hide(okEl);
    const pwd = passwordEl.value || "";
    if (pwd.length < 8) { show(errEl, "Password must be at least 8 characters."); return; }
    if (!token) { show(errEl, "Invite token is missing."); return; }
    submitBtn.disabled = true;
    fetch(apiBase + "/agents/accept-invite", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token, password: pwd })
    })
    .then((r) => r.json().then((j) => ({ status: r.status, body: j })))
    .then((res) => {
      submitBtn.disabled = false;
      if (res.status >= 200 && res.status < 300 && res.body && res.body.status === "success") {
        show(okEl, "Account activated successfully. You can now log in.");
        setTimeout(() => { location.href = "/"; }, 2000);
      } else {
        show(errEl, (res.body && res.body.message) ? res.body.message : "Activation failed.");
      }
    })
    .catch(() => {
      submitBtn.disabled = false;
      show(errEl, "Network error. Please try again.");
    });
  });
})(); 

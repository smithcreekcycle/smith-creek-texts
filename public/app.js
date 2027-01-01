// Shared by every app page: the "Signed in as" picker and the Inbox badge
// in the menu. No inline scripts anywhere (the Content-Security-Policy
// forbids them), so everything interactive lives in /static/*.js.
(function () {
  "use strict";
  var csrf = document.querySelector('meta[name="csrf-token"]');
  var token = csrf ? csrf.getAttribute("content") : "";

  var me = document.getElementById("me-select");
  if (me) {
    me.addEventListener("change", function () {
      fetch("/api/inbox/me", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": token },
        body: JSON.stringify({ staffName: me.value }),
        credentials: "same-origin",
      }).then(function () {
        window.dispatchEvent(new window.CustomEvent("staffchange", { detail: me.value }));
      });
    });
  }

  // The inbox page updates the badge itself; other pages ask once a minute.
  var badge = document.querySelector('[data-badge="inbox"]');
  function refreshBadge() {
    if (!badge || document.body.classList.contains("page-inbox")) return;
    fetch("/api/inbox/conversations?filter=needs_reply", { credentials: "same-origin" })
      .then(function (r) {
        return r.ok ? r.json() : null;
      })
      .then(function (data) {
        if (!data || !data.counts) return;
        badge.textContent = data.counts.needsReply ? data.counts.needsReply + " new" : "";
        badge.setAttribute("data-n", data.counts.needsReply || "");
      })
      .catch(function () {});
  }
  refreshBadge();
  setInterval(refreshBadge, 60000);
})();

// The Inbox screen. Draws the conversation list, the conversation and the
// customer panel from /api/inbox/*, and keeps them up to date by asking
// again every few seconds.
//
// Everything from the server is put on the page with textContent or as
// element attributes, never as HTML, so a customer's text can't inject
// anything into the page.
(function () {
  "use strict";

  var root = document.getElementById("inbox");
  if (!root) return;
  var token = document.querySelector('meta[name="csrf-token"]').getAttribute("content");

  var LIST_EVERY_MS = 5000;
  var THREAD_EVERY_MS = 4000;
  var MAX_BODY = 1600;

  var state = {
    filter: "all",
    search: "",
    phone: null,
    conversations: [],
    counts: {},
    thread: null,
    threadKey: "",
    replies: null,
    noteMode: false,
    attachment: null, // { token, url }
  };

  // ---- Small helpers ----

  function el(tag, attrs) {
    var node = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (k) {
        var v = attrs[k];
        if (v == null || v === false) return;
        if (k === "text") node.textContent = v;
        else if (k === "className") node.className = v;
        else if (k.indexOf("on") === 0) node.addEventListener(k.slice(2), v);
        else node.setAttribute(k, v === true ? "" : v);
      });
    }
    for (var i = 2; i < arguments.length; i++) {
      var child = arguments[i];
      if (child == null || child === false) continue;
      node.appendChild(typeof child === "string" ? document.createTextNode(child) : child);
    }
    return node;
  }

  function clear(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  var timeFmt = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Vancouver", hour: "numeric", minute: "2-digit" });
  var dayFmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Vancouver",
    weekday: "long",
    month: "short",
    day: "numeric",
  });
  var shortDayFmt = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Vancouver", weekday: "short" });
  var dateFmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Vancouver",
    month: "short",
    day: "numeric",
    year: "numeric",
  });
  var dayKeyFmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Vancouver",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });

  function dayKey(d) {
    return dayKeyFmt.format(d);
  }

  function when(iso) {
    var d = new Date(iso);
    var mins = Math.round((Date.now() - d.getTime()) / 60000);
    if (mins < 1) return "now";
    if (mins < 60) return mins + " min";
    if (dayKey(d) === dayKey(new Date())) return timeFmt.format(d);
    var yesterday = new Date(Date.now() - 86400000);
    if (dayKey(d) === dayKey(yesterday)) return "Yesterday";
    if (Date.now() - d.getTime() < 6 * 86400000) return shortDayFmt.format(d);
    return dateFmt.format(d);
  }

  function dayLabel(iso) {
    var d = new Date(iso);
    if (dayKey(d) === dayKey(new Date())) return "Today";
    if (dayKey(d) === dayKey(new Date(Date.now() - 86400000))) return "Yesterday";
    return dayFmt.format(d);
  }

  function prettyPhone(p) {
    var m = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(p || "");
    return m ? m[1] + "-" + m[2] + "-" + m[3] : p;
  }

  function money(cents) {
    return cents == null ? "" : "$" + (cents / 100).toFixed(2).replace(/\B(?=(\d{3})+\.)/g, ",");
  }

  function firstName(name) {
    return name ? String(name).split(" ")[0] : "";
  }

  function toast(message, bad) {
    var t = el("div", { className: "toast" + (bad ? " bad" : ""), role: "status", text: message });
    document.body.appendChild(t);
    setTimeout(
      function () {
        t.remove();
      },
      bad ? 6000 : 3000,
    );
  }

  function api(method, url, body, opts) {
    var headers = { "X-CSRF-Token": token };
    var payload;
    if (opts && opts.raw) {
      headers["Content-Type"] = opts.contentType;
      payload = body;
    } else if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      payload = JSON.stringify(body);
    }
    return fetch(url, { method: method, headers: headers, body: payload, credentials: "same-origin" }).then(
      function (r) {
        if (r.status === 401 || r.redirected) {
          window.location.href = "/login";
          throw new Error("Logged out");
        }
        return r
          .json()
          .catch(function () {
            return {};
          })
          .then(function (data) {
            if (!r.ok) {
              var err = new Error(data.error || "Something went wrong.");
              err.code = data.code;
              throw err;
            }
            return data;
          });
      },
    );
  }

  function updateUrl() {
    var params = new URLSearchParams();
    if (state.filter !== "all") params.set("filter", state.filter);
    if (state.phone) params.set("phone", state.phone);
    var q = params.toString();
    window.history.replaceState(window.history.state, "", "/inbox" + (q ? "?" + q : ""));
  }

  // ---- Conversation list ----

  var listEl = document.getElementById("list");
  var searchEl = document.getElementById("search");

  function preview(c) {
    if (!c.last) return "";
    if (c.last.kind === "voicemail") return "Voicemail";
    var body = c.last.body || (c.last.numMedia ? "Photo" : "");
    if (c.last.inbound) return (c.last.numMedia && c.last.body ? "Photo · " : "") + body;
    return "You: " + body;
  }

  function renderList() {
    clear(listEl);
    if (state.conversations.length === 0) {
      listEl.appendChild(
        el("p", {
          className: "muted pad",
          text: state.search ? "No conversations match." : state.filter === "all" ? "No texts yet." : "Nothing here.",
        }),
      );
    }
    state.conversations.forEach(function (c) {
      var tags = el("div", { className: "convo-tags" });
      if (c.optedOut) tags.appendChild(el("span", { className: "tag tag-red", text: "Opted out" }));
      else if (c.flag) tags.appendChild(el("span", { className: "tag tag-orange", text: c.flag }));
      else if (c.needsReply) tags.appendChild(el("span", { className: "tag tag-orange", text: "Needs reply" }));
      if (c.assignedTo) tags.appendChild(el("span", { className: "tag tag-off", text: c.assignedTo }));
      var row = el(
        "button",
        {
          type: "button",
          className: "convo" + (c.phone === state.phone ? " selected" : "") + (c.unread ? " unread" : ""),
          onclick: function () {
            openConversation(c.phone);
          },
        },
        el("span", { className: "convo-name", text: c.name || prettyPhone(c.phone) }),
        el("span", { className: "convo-time", text: c.lastAt ? when(c.lastAt) : "" }),
        el("span", { className: "convo-preview", text: preview(c) }),
        tags.childNodes.length ? tags : null,
      );
      listEl.appendChild(row);
    });
    document.querySelectorAll("[data-count]").forEach(function (span) {
      var n = state.counts[span.getAttribute("data-count")];
      span.textContent = n ? String(n) : "";
    });
    var badge = document.querySelector('[data-badge="inbox"]');
    if (badge) {
      badge.textContent = state.counts.needsReply ? state.counts.needsReply + " new" : "";
      badge.setAttribute("data-n", state.counts.needsReply || "");
    }
    document.title =
      (state.counts.needsReply ? "(" + state.counts.needsReply + ") " : "") + "Inbox - Smith Creek Texts";
  }

  var listTimer = null;
  function loadList() {
    clearTimeout(listTimer);
    var params = new URLSearchParams({ filter: state.filter });
    if (state.search) params.set("q", state.search);
    return api("GET", "/api/inbox/conversations?" + params.toString())
      .then(function (data) {
        state.conversations = data.conversations;
        state.counts = data.counts;
        renderList();
      })
      .catch(function (err) {
        if (state.conversations.length === 0) {
          clear(listEl);
          listEl.appendChild(el("p", { className: "muted pad", text: "Couldn't load conversations: " + err.message }));
        }
      })
      .finally(function () {
        listTimer = setTimeout(loadList, document.hidden ? LIST_EVERY_MS * 4 : LIST_EVERY_MS);
      });
  }

  document.querySelectorAll(".filter").forEach(function (b) {
    b.addEventListener("click", function () {
      state.filter = b.getAttribute("data-filter");
      document.querySelectorAll(".filter").forEach(function (x) {
        x.classList.toggle("active", x === b);
      });
      updateUrl();
      loadList();
    });
  });

  var searchTimer = null;
  searchEl.addEventListener("input", function () {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(function () {
      state.search = searchEl.value.trim();
      loadList();
    }, 250);
  });

  // ---- Conversation ----

  var pane = document.getElementById("thread-pane");
  var side = document.getElementById("side-pane");
  var refs = {};

  // On a phone one pane shows at a time, so opening a conversation or the
  // customer panel is a step the Back gesture should undo, not a reason to
  // leave the app.
  var onePane = window.matchMedia("(max-width: 760px)");

  function openConversation(phone) {
    if (phone === state.phone && state.thread) return;
    if (onePane.matches && !root.classList.contains("show-thread")) {
      window.history.pushState({ pane: "thread" }, "", window.location.href);
    }
    window.dispatchEvent(new window.CustomEvent("conversationopen", { detail: phone }));
    state.phone = phone;
    state.thread = null;
    state.threadKey = "";
    state.noteMode = false;
    state.attachment = null;
    root.classList.add("show-thread");
    updateUrl();
    renderList();
    buildThreadFrame();
    loadThread(true);
  }

  function buildThreadFrame() {
    clear(pane);
    refs = {};
    refs.title = el("h2", { text: prettyPhone(state.phone) });
    refs.sub = el("div", { className: "thread-sub", text: "" });
    refs.assign = el("select", { "aria-label": "Assigned to", onchange: onAssign });
    refs.done = el("button", { type: "button", className: "btn btn-small", onclick: onDone, text: "Mark done" });
    var head = el(
      "div",
      { className: "thread-head" },
      el("button", { type: "button", className: "btn btn-small back", onclick: closeConversation, text: "← Back" }),
      el("div", { className: "thread-title" }, refs.title, refs.sub),
      el(
        "div",
        { className: "thread-actions" },
        refs.assign,
        refs.done,
        el("button", {
          type: "button",
          className: "btn btn-small side-toggle",
          onclick: function () {
            if (onePane.matches) window.history.pushState({ pane: "side" }, "", window.location.href);
            root.classList.add("show-side");
          },
          text: "Customer",
        }),
      ),
    );
    refs.banners = el("div");
    refs.messages = el("div", { className: "messages", "aria-live": "polite" });
    pane.appendChild(head);
    pane.appendChild(refs.banners);
    pane.appendChild(refs.messages);
    pane.appendChild(buildComposer());
    clear(side);
    side.appendChild(el("p", { className: "muted", text: "Loading customer..." }));
  }

  function closeConversation() {
    if (window.history.state && window.history.state.pane) window.history.back();
    else showList();
  }

  function closeSide() {
    if (window.history.state && window.history.state.pane === "side") window.history.back();
    else root.classList.remove("show-side");
  }

  // Back to the list. The conversation is let go of, so a text that arrives
  // now shows as unread instead of being quietly marked read.
  function showList() {
    root.classList.remove("show-thread");
    root.classList.remove("show-side");
    if (!onePane.matches) return;
    clearTimeout(threadTimer);
    state.phone = null;
    state.thread = null;
    updateUrl();
    loadList();
  }

  window.addEventListener("popstate", function (e) {
    var pane = e.state && e.state.pane;
    if (pane === "side") return;
    if (pane === "thread") root.classList.remove("show-side");
    else if (root.classList.contains("show-thread")) showList();
  });

  var threadTimer = null;
  function loadThread(first) {
    clearTimeout(threadTimer);
    var phone = state.phone;
    if (!phone) return;
    return api("GET", "/api/inbox/thread?phone=" + encodeURIComponent(phone))
      .then(function (t) {
        if (phone !== state.phone) return;
        var key = JSON.stringify([t.items, t.scheduled, t.optedOut, t.assignedTo, t.customer, t.consent, t.followup]);
        var changed = key !== state.threadKey;
        state.thread = t;
        state.threadKey = key;
        if (first || changed) renderThread(first);
        if (first || changed) markRead(phone);
      })
      .catch(function (err) {
        if (first) {
          clear(refs.messages);
          refs.messages.appendChild(
            el("p", { className: "muted", text: "Couldn't load this conversation: " + err.message }),
          );
        }
      })
      .finally(function () {
        if (phone === state.phone)
          threadTimer = setTimeout(loadThread, document.hidden ? THREAD_EVERY_MS * 4 : THREAD_EVERY_MS);
      });
  }

  function markRead(phone) {
    api("POST", "/api/inbox/read", { phone: phone }).catch(function () {});
    state.conversations.forEach(function (c) {
      if (c.phone === phone) c.unread = false;
    });
  }

  function customerName() {
    var c = state.thread && state.thread.customer;
    return c && !c.error && c.name ? c.name : null;
  }

  function statusText(item) {
    if (item.inbound) return timeFmt.format(new Date(item.at));
    var s = item.status;
    var map = {
      delivered: "Delivered",
      sent: "Sent",
      queued: "Sending",
      accepted: "Sending",
      sending: "Sending",
      read: "Read",
      undelivered: "Not delivered",
      failed: "Failed",
    };
    var label = map[s] || s || "";
    if (item.errorCode) label += " (error " + item.errorCode + ")";
    return timeFmt.format(new Date(item.at)) + " · " + label;
  }

  function kindLabel(item) {
    switch (item.kind) {
      case "staff":
        return item.from || "Shop";
      case "scheduled":
        return (item.from || "Shop") + " · sent later";
      case "pay_link":
        return (item.from || "Shop") + " · pay link";
      case "receipt":
        return (item.from || "Shop") + " · receipt";
      case "consent_confirmation":
        return "Automatic · texting confirmation";
      case "feedback_ask":
        return "Automatic · feedback question";
      case "feedback_review":
        return "Automatic · Google review ask";
      case "feedback_followup":
        return "Automatic · feedback follow-up";
      case "other_system":
        return "Sent from another system (Hubtiger)";
      default:
        return item.from || "Shop";
    }
  }

  function openImage(src) {
    var box = el(
      "div",
      {
        className: "lightbox",
        onclick: function () {
          box.remove();
        },
      },
      el("img", { src: src, alt: "Photo" }),
    );
    document.body.appendChild(box);
  }

  function renderThread(first) {
    var t = state.thread;
    var name = customerName();
    refs.title.textContent = name || prettyPhone(t.phone);
    var subBits = [prettyPhone(t.phone)];
    if (t.customer && !t.customer.error && t.customer.customerSince)
      subBits.push("Customer since " + new Date(t.customer.customerSince).getFullYear());
    refs.sub.textContent = subBits.join(" · ");

    // Assignment
    clear(refs.assign);
    refs.assign.appendChild(el("option", { value: "", text: "Unassigned" }));
    (window.SCT_STAFF || []).forEach(function (n) {
      refs.assign.appendChild(el("option", { value: n, text: "Assigned: " + n, selected: n === t.assignedTo }));
    });
    var convo = state.conversations.find(function (c) {
      return c.phone === t.phone;
    });
    refs.done.textContent = convo && !convo.needsReply ? "Reopen" : "Mark done";
    refs.done.setAttribute("data-mode", convo && !convo.needsReply ? "reopen" : "done");

    // Banners
    clear(refs.banners);
    if (t.optedOut) {
      refs.banners.appendChild(
        el("p", {
          className: "banner banner-red",
          text: "This customer texted STOP. Texting is blocked until they text START.",
        }),
      );
    }
    if (t.followup) {
      refs.banners.appendChild(
        el("p", {
          className: "banner banner-yellow",
          text: t.followup.label + ". Follow up with this customer, then mark done.",
        }),
      );
    }
    refreshConsentBox();

    // Messages
    var box = refs.messages;
    var nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 120;
    clear(box);
    if (t.items.length === 0) {
      box.appendChild(
        el(
          "div",
          { className: "empty-state" },
          el("div", { className: "marker", text: "New conversation" }),
          el("p", { className: "muted", text: "Nothing sent or received with this number yet." }),
        ),
      );
    }
    var lastDay = null;
    t.items.forEach(function (item) {
      var d = dayKey(new Date(item.at));
      if (d !== lastDay) {
        box.appendChild(el("div", { className: "day", text: dayLabel(item.at) }));
        lastDay = d;
      }
      if (item.type === "note") {
        box.appendChild(
          el(
            "div",
            { className: "note" },
            el("div", { className: "note-head", text: "Team note · customer can't see this" }),
            el("div", { text: (item.from ? item.from + ": " : "") + item.body }),
            el("div", { className: "msg-meta", text: timeFmt.format(new Date(item.at)) }),
          ),
        );
        return;
      }
      if (item.type === "voicemail") {
        var vm = el(
          "div",
          { className: "voicemail" },
          el("div", {
            className: "msg-label",
            text: "Voicemail" + (item.seconds ? " · " + item.seconds + " sec" : ""),
          }),
        );
        if (item.hasRecording)
          vm.appendChild(el("audio", { controls: true, preload: "none", src: "/api/inbox/voicemail/" + item.id }));
        vm.appendChild(el("div", { className: "msg-meta", text: timeFmt.format(new Date(item.at)) }));
        box.appendChild(vm);
        return;
      }
      var failed = !item.inbound && (item.status === "failed" || item.status === "undelivered");
      var msg = el("div", {
        className:
          "msg " +
          (item.inbound ? "in" : "out") +
          (item.kind === "other_system" ? " other" : "") +
          (failed ? " failed" : ""),
      });
      if (!item.inbound) msg.appendChild(el("div", { className: "msg-label", text: kindLabel(item) }));
      if (item.body) msg.appendChild(el("div", { className: "bubble", text: item.body }));
      item.media.forEach(function (m) {
        if (m.shown) {
          var src = "/api/inbox/media/" + item.sid + "/" + m.sid;
          msg.appendChild(
            el("img", {
              src: src,
              alt: "Photo",
              loading: "lazy",
              onclick: function () {
                openImage(src);
              },
            }),
          );
        } else {
          msg.appendChild(el("div", { className: "bubble", text: "[Attachment that can't be shown here]" }));
        }
      });
      msg.appendChild(el("div", { className: "msg-meta" + (failed ? " bad" : ""), text: statusText(item) }));
      box.appendChild(msg);
    });
    t.scheduled.forEach(function (s) {
      var label =
        s.status === "pending"
          ? "Scheduled for " + dayLabel(s.sendAt) + " " + timeFmt.format(new Date(s.sendAt))
          : s.status === "missed"
            ? "Not sent: the app was asleep when this was due"
            : "Not sent: " + (s.error || "failed");
      box.appendChild(
        el(
          "div",
          { className: "scheduled " + s.status },
          el("div", { className: "msg-label", text: (s.from || "Shop") + " · " + label }),
          el("div", { text: s.body }),
          el("button", {
            type: "button",
            className: "link-button",
            text: "Cancel",
            onclick: function () {
              cancelScheduled(s.id);
            },
          }),
        ),
      );
    });
    if (first || nearBottom) box.scrollTop = box.scrollHeight;

    refs.composerLabel.textContent = state.noteMode
      ? "Team note · only the team sees this"
      : "Reply to " +
        (firstName(name) || prettyPhone(t.phone)) +
        " as " +
        (window.SCT_ME || "the shop") +
        ", from the shop number";
    refs.send.disabled = t.optedOut && !state.noteMode;
    renderSide();
  }

  // ---- Composer ----

  function buildComposer() {
    refs.text = el("textarea", {
      rows: "3",
      maxlength: String(MAX_BODY),
      placeholder: "Type a reply",
      "aria-label": "Message",
    });
    refs.chars = el("span", { className: "chars" });
    refs.text.addEventListener("input", updateChars);
    refs.text.addEventListener("keydown", function (e) {
      if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        onSend();
      }
    });
    refs.composerLabel = el("div", { className: "composer-label" });
    refs.attachment = el("div", { className: "attachment" });
    refs.consent = el("div");
    refs.file = el("input", {
      type: "file",
      accept: "image/jpeg,image/png,image/gif",
      hidden: true,
      onchange: onPhoto,
    });
    refs.send = el("button", { type: "button", className: "btn btn-orange", text: "Send", onclick: onSend });
    refs.noteBtn = el("button", { type: "button", className: "btn btn-small", text: "Team note", onclick: toggleNote });

    var repliesPop = el("div", { className: "pop", hidden: true });
    var payPop = el("div", { className: "pop", hidden: true });
    var laterPop = el("div", { className: "pop", hidden: true });
    refs.pops = [repliesPop, payPop, laterPop];

    function popButton(label, pop, fill) {
      return el(
        "div",
        { className: "menu-pop" },
        el("button", {
          type: "button",
          className: "btn btn-small",
          text: label,
          onclick: function () {
            var open = pop.hidden;
            refs.pops.forEach(function (p) {
              p.hidden = true;
            });
            if (open) {
              fill(pop);
              pop.hidden = false;
            }
          },
        }),
        pop,
      );
    }

    refs.composer = el(
      "div",
      { className: "composer" },
      refs.consent,
      refs.composerLabel,
      refs.text,
      refs.attachment,
      el(
        "div",
        { className: "composer-tools" },
        popButton("Saved replies", repliesPop, fillReplies),
        el("button", {
          type: "button",
          className: "btn btn-small",
          text: "Photo",
          onclick: function () {
            refs.file.click();
          },
        }),
        popButton("Pay link", payPop, fillPayLink),
        popButton("Send later", laterPop, fillLater),
        refs.noteBtn,
        refs.file,
        el("span", { className: "spacer" }),
        refs.chars,
        refs.send,
      ),
    );
    updateChars();
    return refs.composer;
  }

  function updateChars() {
    var n = refs.text.value.length;
    // A text over 160 characters goes as several, which Twilio bills separately.
    var parts = n === 0 ? 0 : n <= 160 ? 1 : Math.ceil(n / 153);
    refs.chars.textContent = n ? n + " / " + MAX_BODY + (parts > 1 ? " · " + parts + " texts" : "") : "";
  }

  function needsConsent() {
    var t = state.thread;
    if (!t || t.hasHistory || t.consent.app) return false;
    return !(t.consent.shopify && t.consent.shopify.agreed);
  }

  function refreshConsentBox() {
    clear(refs.consent);
    if (state.noteMode || !needsConsent()) return;
    var said = state.thread.consent.shopify;
    refs.consentSelect = el(
      "select",
      { "aria-label": "How they agreed" },
      el("option", { value: "", text: "How did they agree?" }),
      el("option", { value: "in_store", text: "In store" }),
      el("option", { value: "phone", text: "On the phone" }),
    );
    refs.consentCheck = el("input", { type: "checkbox" });
    refs.consent.appendChild(
      el(
        "div",
        { className: "consent-box" },
        el("strong", {
          text:
            said && said.agreed === false
              ? "Their Shopify note says NO to texts."
              : "This number has never texted the shop.",
        }),
        el(
          "label",
          {},
          refs.consentCheck,
          el("span", {
            text: "I read them the texting consent script and they said yes. The confirmation text goes out first, then this message.",
          }),
        ),
        refs.consentSelect,
      ),
    );
  }

  function toggleNote() {
    state.noteMode = !state.noteMode;
    refs.composer.classList.toggle("note-mode", state.noteMode);
    refs.noteBtn.textContent = state.noteMode ? "Back to text" : "Team note";
    refs.send.textContent = state.noteMode ? "Save note" : "Send";
    refs.text.placeholder = state.noteMode ? "Only the team sees this" : "Type a reply";
    if (state.thread) renderThread(false);
  }

  function onPhoto() {
    var file = refs.file.files[0];
    refs.file.value = "";
    if (!file) return;
    if (["image/jpeg", "image/png", "image/gif"].indexOf(file.type) === -1)
      return toast("Attach a JPEG, PNG or GIF photo.", true);
    if (file.size > 4.5 * 1024 * 1024) return toast("Photos can be at most 4.5 MB.", true);
    clear(refs.attachment);
    refs.attachment.appendChild(el("span", { className: "muted", text: "Uploading photo..." }));
    // A data: URL for the preview (the page's security policy doesn't allow blob: images).
    var preview = new Promise(function (resolve) {
      var reader = new FileReader();
      reader.onload = function () {
        resolve(reader.result);
      };
      reader.onerror = function () {
        resolve(null);
      };
      reader.readAsDataURL(file);
    });
    file
      .arrayBuffer()
      .then(function (buf) {
        return api("POST", "/api/inbox/photo", buf, { raw: true, contentType: file.type });
      })
      .then(function (r) {
        return preview.then(function (url) {
          return { token: r.token, url: url };
        });
      })
      .then(function (att) {
        state.attachment = att;
        showAttachment();
      })
      .catch(function (err) {
        clear(refs.attachment);
        toast(err.message, true);
      });
  }

  function showAttachment() {
    clear(refs.attachment);
    if (!state.attachment) return;
    if (state.attachment.url)
      refs.attachment.appendChild(el("img", { src: state.attachment.url, alt: "Photo to send" }));
    else refs.attachment.appendChild(el("span", { text: "Photo attached" }));
    refs.attachment.appendChild(
      el("button", {
        type: "button",
        className: "link-button",
        text: "Remove photo",
        onclick: function () {
          state.attachment = null;
          showAttachment();
        },
      }),
    );
  }

  function consentChoice() {
    if (!needsConsent()) return { ok: true, method: null };
    if (!refs.consentCheck || !refs.consentCheck.checked || !refs.consentSelect.value) {
      toast("Tick the consent box and say how they agreed before the first text.", true);
      return { ok: false };
    }
    return { ok: true, method: refs.consentSelect.value };
  }

  function busy(on) {
    refs.send.disabled = on;
  }

  function afterSend() {
    refs.text.value = "";
    state.attachment = null;
    showAttachment();
    updateChars();
    loadThread();
    loadList();
  }

  function onSend() {
    var text = refs.text.value.trim();
    if (state.noteMode) {
      if (!text) return;
      busy(true);
      api("POST", "/api/inbox/note", { phone: state.phone, body: text })
        .then(function () {
          refs.text.value = "";
          updateChars();
          toggleNote();
          loadThread();
        })
        .catch(function (err) {
          toast(err.message, true);
        })
        .finally(function () {
          busy(false);
        });
      return;
    }
    if (!text && !state.attachment) return;
    var consent = consentChoice();
    if (!consent.ok) return;
    busy(true);
    api("POST", "/api/inbox/send", {
      phone: state.phone,
      body: text,
      mediaToken: state.attachment ? state.attachment.token : null,
      consentMethod: consent.method,
    })
      .then(function () {
        afterSend();
      })
      .catch(function (err) {
        toast(err.message, true);
      })
      .finally(function () {
        busy(false);
      });
  }

  function fillReplies(pop) {
    clear(pop);
    pop.appendChild(el("p", { className: "muted", text: "Loading..." }));
    var load = state.replies ? Promise.resolve({ replies: state.replies }) : api("GET", "/api/inbox/saved-replies");
    load
      .then(function (r) {
        state.replies = r.replies;
        clear(pop);
        if (!r.replies.length) {
          pop.appendChild(el("p", { className: "muted", text: "No saved replies yet. Add them in Settings." }));
          return;
        }
        r.replies.forEach(function (reply) {
          pop.appendChild(
            el(
              "button",
              {
                type: "button",
                className: "item",
                onclick: function () {
                  var text = reply.body.replace(/\[first name\]/gi, firstName(customerName()) || "there");
                  refs.text.value = refs.text.value ? refs.text.value + " " + text : text;
                  updateChars();
                  pop.hidden = true;
                  refs.text.focus();
                },
              },
              el("div", { className: "item-title", text: reply.title }),
              el("div", { className: "item-body", text: reply.body }),
            ),
          );
        });
      })
      .catch(function (err) {
        clear(pop);
        pop.appendChild(el("p", { className: "muted", text: err.message }));
      });
  }

  function fillPayLink(pop) {
    clear(pop);
    var amount = el("input", {
      type: "number",
      step: "0.01",
      min: "0.50",
      max: "10000",
      placeholder: "Amount, e.g. 300.00",
      required: true,
    });
    var note = el("input", { type: "text", maxlength: "200", placeholder: "What it's for (the customer sees this)" });
    var go = el("button", { type: "submit", className: "btn btn-orange", text: "Text the pay link" });
    function submit(e, allowDuplicate) {
      if (e) e.preventDefault();
      go.disabled = true;
      api("POST", "/api/inbox/pay-link", {
        phone: state.phone,
        amount: amount.value,
        note: note.value,
        allowDuplicate: Boolean(allowDuplicate),
      })
        .then(function (r) {
          if (r.outcome === "sent") {
            pop.hidden = true;
            toast("Pay link texted.");
            loadThread();
            return;
          }
          if (r.outcome === "duplicate") {
            if (
              window.confirm(
                "The same amount went to this number in the last couple of minutes. Send another link anyway?",
              )
            )
              submit(null, true);
            return;
          }
          if (r.outcome === "in_progress") {
            toast("That link is already being sent.", true);
            return;
          }
          if (r.outcome === "sms_failed") {
            toast("The invoice was created but the text didn't send. Link: " + r.url, true);
          }
        })
        .catch(function (err) {
          toast(err.message, true);
        })
        .finally(function () {
          go.disabled = false;
        });
    }
    pop.appendChild(
      el(
        "form",
        { onsubmit: submit },
        el("strong", { text: "Text a payment link" }),
        amount,
        note,
        go,
        el("span", { className: "muted", text: "A paid deposit goes on the customer's account as store credit." }),
      ),
    );
    amount.focus();
  }

  function fillLater(pop) {
    clear(pop);
    var input = el("input", { type: "datetime-local", required: true });
    var go = el("button", { type: "submit", className: "btn btn-black", text: "Schedule" });
    pop.appendChild(
      el(
        "form",
        {
          onsubmit: function (e) {
            e.preventDefault();
            var text = refs.text.value.trim();
            if (!text && !state.attachment) return toast("Type the message first.", true);
            var consent = consentChoice();
            if (!consent.ok) return;
            var sendAt = new Date(input.value);
            if (isNaN(sendAt.getTime())) return toast("Pick a date and time.", true);
            go.disabled = true;
            api("POST", "/api/inbox/schedule", {
              phone: state.phone,
              body: text,
              mediaToken: state.attachment ? state.attachment.token : null,
              consentMethod: consent.method,
              sendAt: sendAt.toISOString(),
            })
              .then(function () {
                pop.hidden = true;
                toast("Scheduled.");
                afterSend();
              })
              .catch(function (err) {
                toast(err.message, true);
              })
              .finally(function () {
                go.disabled = false;
              });
          },
        },
        el("strong", { text: "Send this text later" }),
        input,
        go,
        el("span", {
          className: "muted",
          text: "Sends the message you've typed at that time (your computer's time zone). The app has to be awake: a text more than 30 minutes late is not sent.",
        }),
      ),
    );
  }

  function cancelScheduled(id) {
    api("POST", "/api/inbox/scheduled/cancel", { phone: state.phone, id: id })
      .then(function () {
        toast("Cancelled.");
        loadThread();
      })
      .catch(function (err) {
        toast(err.message, true);
      });
  }

  function onAssign() {
    api("POST", "/api/inbox/assign", { phone: state.phone, staffName: refs.assign.value || null })
      .then(function () {
        loadList();
      })
      .catch(function (err) {
        toast(err.message, true);
      });
  }

  function onDone() {
    var reopen = refs.done.getAttribute("data-mode") === "reopen";
    api("POST", reopen ? "/api/inbox/reopen" : "/api/inbox/done", { phone: state.phone })
      .then(function () {
        toast(reopen ? "Reopened." : "Marked done.");
        loadList().then(function () {
          if (state.thread) renderThread(false);
        });
      })
      .catch(function (err) {
        toast(err.message, true);
      });
  }

  // ---- Customer panel ----

  function kv(k, v) {
    return el("div", { className: "kv" }, el("span", { text: k }), el("span", { text: v }));
  }

  function renderSide() {
    clear(side);
    side.appendChild(
      el("button", {
        type: "button",
        className: "btn btn-small side-close",
        text: "Close",
        onclick: closeSide,
      }),
    );
    var t = state.thread;
    var c = t.customer;
    var card = el("div", { className: "side-card" }, el("div", { className: "side-label", text: "Customer" }));
    if (c && c.error) {
      card.appendChild(el("p", { className: "muted", text: "Couldn't reach Shopify just now." }));
    } else if (!c) {
      card.appendChild(el("h3", { text: prettyPhone(t.phone) }));
      card.appendChild(el("p", { className: "muted", text: "No Shopify customer has this number." }));
    } else {
      card.appendChild(el("h3", { text: c.name || "Unnamed customer" }));
      card.appendChild(
        el("div", {
          className: "muted",
          text:
            prettyPhone(t.phone) +
            (c.customerSince ? " · Customer since " + new Date(c.customerSince).getFullYear() : ""),
        }),
      );
      if (c.email) card.appendChild(el("div", { className: "muted", text: c.email }));
    }
    var consentText;
    if (t.optedOut) consentText = "Opted out (texted STOP)";
    else if (c && !c.error && c.consent)
      consentText = c.consent.agreed
        ? "Agreed to texts" + (c.consent.detail ? " · " + c.consent.detail : "")
        : "Said NO to texts";
    else if (t.consent.app)
      consentText =
        "Agreed to texts · " +
        (t.consent.app.method === "phone" ? "by phone" : "in store") +
        ", " +
        dateFmt.format(new Date(t.consent.app.at)) +
        (t.consent.app.by ? ", " + t.consent.app.by : "");
    else if (t.hasHistory) consentText = "Texted the shop";
    else consentText = "No consent on record";
    card.appendChild(el("div", { className: "kv" }, el("span", { text: "Texts" }), el("span", { text: consentText })));
    side.appendChild(card);

    var store = el(
      "div",
      { className: "side-card" },
      el("h3", {}, el("span", { text: "Store" }), el("span", { className: "tag tag-ok", text: "Shopify" })),
    );
    if (c && !c.error) {
      store.appendChild(kv("Orders so far", String(c.orders)));
      if (c.spentCents != null) store.appendChild(kv("Spent", money(c.spentCents)));
      // Deposits live here: what they can put toward their next bill.
      if (c.storeCreditCents) store.appendChild(kv("On account (store credit)", money(c.storeCreditCents)));
      if (c.lastOrder) {
        store.appendChild(el("div", { className: "side-label", text: "Last order" }));
        var lo = c.lastOrder;
        var line = el(
          "div",
          {},
          lo.adminUrl
            ? el("a", { href: lo.adminUrl, target: "_blank", rel: "noopener noreferrer", text: lo.name })
            : lo.name,
          " · " + when(lo.at),
        );
        store.appendChild(line);
        store.appendChild(
          el("div", {
            className: "muted",
            text: [
              money(lo.totalCents),
              (lo.payment || "").toLowerCase().replace(/_/g, " "),
              (lo.fulfillment || "").toLowerCase().replace(/_/g, " "),
            ]
              .filter(Boolean)
              .join(" · "),
          }),
        );
      }
      if (c.adminUrl)
        store.appendChild(
          el("a", {
            className: "btn btn-small",
            href: c.adminUrl,
            target: "_blank",
            rel: "noopener noreferrer",
            text: "Open customer in Shopify",
          }),
        );
    } else {
      store.appendChild(el("p", { className: "muted", text: "Nothing to show." }));
    }
    side.appendChild(store);

    side.appendChild(
      el(
        "div",
        { className: "side-card" },
        el("h3", {}, el("span", { text: "Workshop job" }), el("span", { className: "tag tag-off", text: "Hubtiger" })),
        el("p", {
          className: "muted",
          text: "Hubtiger doesn't share job details with this app yet. This customer's replies are passed on to Hubtiger.",
        }),
      ),
    );
  }

  // ---- New text ----

  function openNewText() {
    var dialog = el("dialog");
    var input = el("input", { type: "search", placeholder: "Name, email or phone number", autocomplete: "off" });
    var results = el("div", { className: "results" });
    var timer = null;
    function choose(phone) {
      dialog.close();
      dialog.remove();
      openConversation(phone);
    }
    function search() {
      var q = input.value.trim();
      clear(results);
      var asNumber = q.replace(/[^\d+]/g, "");
      if (/^\+?1?\d{10}$/.test(asNumber) || /^\+\d{8,15}$/.test(asNumber)) {
        var e164 = asNumber.charAt(0) === "+" ? asNumber : asNumber.length === 10 ? "+1" + asNumber : "+" + asNumber;
        results.appendChild(
          el(
            "button",
            {
              type: "button",
              onclick: function () {
                choose(e164);
              },
            },
            el("strong", { text: "Text " + prettyPhone(e164) }),
          ),
        );
      }
      if (q.length < 2) return;
      api("GET", "/api/inbox/customers?q=" + encodeURIComponent(q))
        .then(function (r) {
          r.customers.forEach(function (c) {
            results.appendChild(
              el(
                "button",
                {
                  type: "button",
                  disabled: !c.phone,
                  onclick: function () {
                    if (c.phone) choose(c.phone);
                  },
                },
                el("strong", { text: c.name || "Unnamed" }),
                el("div", {
                  className: "muted",
                  text:
                    (c.phone ? prettyPhone(c.phone) : "No phone number on file") +
                    (c.consent ? (c.consent.agreed ? " · agreed to texts" : " · said NO to texts") : ""),
                }),
              ),
            );
          });
          if (!r.customers.length && !results.childNodes.length)
            results.appendChild(
              el("p", { className: "muted pad", text: "No customers found. Type the full phone number to text it." }),
            );
        })
        .catch(function (err) {
          results.appendChild(el("p", { className: "muted pad", text: err.message }));
        });
    }
    input.addEventListener("input", function () {
      clearTimeout(timer);
      timer = setTimeout(search, 300);
    });
    dialog.appendChild(
      el(
        "div",
        { className: "dialog-body" },
        el("h2", { text: "New text" }),
        el("p", { className: "muted", text: "Find a Shopify customer, or type a phone number." }),
        input,
        results,
        el(
          "div",
          { className: "dialog-actions" },
          el("button", {
            type: "button",
            className: "btn",
            text: "Cancel",
            onclick: function () {
              dialog.close();
              dialog.remove();
            },
          }),
        ),
      ),
    );
    document.body.appendChild(dialog);
    dialog.showModal();
    input.focus();
  }

  document.getElementById("new-text").addEventListener("click", openNewText);
  document.addEventListener("click", function (e) {
    if (!refs.pops) return;
    refs.pops.forEach(function (p) {
      if (!p.hidden && !p.parentNode.contains(e.target)) p.hidden = true;
    });
  });
  window.addEventListener("staffchange", function (e) {
    window.SCT_ME = e.detail;
    loadList();
    if (state.thread) renderThread(false);
  });

  // ---- Start ----

  var meSelect = document.getElementById("me-select");
  window.SCT_ME = meSelect ? meSelect.value : null;
  window.SCT_STAFF = meSelect
    ? Array.prototype.map.call(meSelect.options, function (o) {
        return o.value;
      })
    : [];

  var params = new URLSearchParams(window.location.search);
  var startFilter = params.get("filter");
  if (["needs_reply", "unread", "mine"].indexOf(startFilter) !== -1) {
    state.filter = startFilter;
    document.querySelectorAll(".filter").forEach(function (x) {
      x.classList.toggle("active", x.getAttribute("data-filter") === startFilter);
    });
  }
  loadList();
  var startPhone = params.get("phone");
  if (params.get("new") === "1") {
    updateUrl();
    openNewText();
  }
  if (startPhone && /^\+\d{8,15}$/.test(startPhone)) {
    // Opened straight into a conversation (an alert was tapped): put the
    // list underneath it, so Back goes there.
    if (onePane.matches) window.history.replaceState(null, "", "/inbox");
    openConversation(startPhone);
  }
  document.addEventListener("visibilitychange", function () {
    if (!document.hidden) {
      loadList();
      if (state.phone) loadThread();
    }
  });
})();

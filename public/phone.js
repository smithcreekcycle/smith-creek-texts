// Installing the app on a phone and turning its alerts on and off. Runs on
// every page; shows a small bar on phones that haven't done it yet, and
// drives the "Phone app" card in Settings.
(function () {
  "use strict";
  if (!("serviceWorker" in navigator)) return;

  var csrf = document.querySelector('meta[name="csrf-token"]');
  var token = csrf ? csrf.getAttribute("content") : "";
  var canAlert = "PushManager" in window && "Notification" in window;
  var installEvent = null;
  var registration = null;
  var bar = document.getElementById("phone-bar");
  var card = document.getElementById("phone-app");

  function installed() {
    return window.matchMedia("(display-mode: standalone)").matches;
  }

  function post(url, body) {
    return fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-CSRF-Token": token },
      body: JSON.stringify(body),
      credentials: "same-origin",
    }).then(function (r) {
      if (r.redirected) throw new Error("Log in again first.");
      return r
        .json()
        .catch(function () {
          return {};
        })
        .then(function (data) {
          if (!r.ok) throw new Error(data.error || "Something went wrong. Try again.");
          return data;
        });
    });
  }

  function keyBytes(base64url) {
    var text = atob((base64url + "===".slice((base64url.length + 3) % 4)).replace(/-/g, "+").replace(/_/g, "/"));
    return Uint8Array.from(text, function (c) {
      return c.charCodeAt(0);
    });
  }

  function deviceName() {
    var ua = navigator.userAgent;
    return /Android/.test(ua) ? "Android phone" : /iPhone|iPad/.test(ua) ? "iPhone" : "Computer";
  }

  function current() {
    return registration.pushManager.getSubscription();
  }

  function save(sub) {
    var json = sub.toJSON();
    return post("/api/push/subscribe", { endpoint: json.endpoint, keys: json.keys, device: deviceName() });
  }

  function turnOn() {
    return Notification.requestPermission()
      .then(function (answer) {
        if (answer !== "granted") throw new Error("Alerts weren't allowed.");
        return fetch("/api/push/key", { credentials: "same-origin" });
      })
      .then(function (r) {
        return r.json();
      })
      .then(function (data) {
        return registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: keyBytes(data.publicKey),
        });
      })
      .then(function (sub) {
        return save(sub).then(
          function () {
            return post("/api/push/test", { endpoint: sub.endpoint });
          },
          function (err) {
            // The server doesn't know this phone, so don't claim alerts are on.
            return sub.unsubscribe().then(function () {
              throw err;
            });
          },
        );
      });
  }

  function turnOff() {
    return current().then(function (sub) {
      if (!sub) return;
      return post("/api/push/unsubscribe", { endpoint: sub.endpoint }).then(function () {
        return sub.unsubscribe();
      });
    });
  }

  function install() {
    if (!installEvent) return Promise.resolve();
    var event = installEvent;
    installEvent = null;
    event.prompt();
    return event.userChoice;
  }

  // "Not now" is remembered on this phone. Storage can be missing or throw.
  function dismissed(what) {
    try {
      return window.localStorage.getItem("texts-dismissed-" + what) === "1";
    } catch (e) {
      return false;
    }
  }
  function dismiss(what) {
    try {
      window.localStorage.setItem("texts-dismissed-" + what, "1");
    } catch (e) {
      /* fine: it will be offered again */
    }
  }

  function showBar(what, text, label, action) {
    bar.textContent = "";
    var words = document.createElement("span");
    words.textContent = text;
    var go = document.createElement("button");
    go.type = "button";
    go.className = "btn btn-small btn-orange";
    go.textContent = label;
    go.addEventListener("click", function () {
      go.disabled = true;
      action()
        .then(refresh)
        .catch(function (err) {
          words.textContent = err.message;
          go.remove();
        });
    });
    var no = document.createElement("button");
    no.type = "button";
    no.className = "link-button";
    no.textContent = "Not now";
    no.addEventListener("click", function () {
      dismiss(what);
      refresh();
    });
    bar.append(words, go, no);
    bar.hidden = false;
  }

  function refreshBar() {
    if (!bar) return;
    bar.hidden = true;
    if (!window.matchMedia("(max-width: 760px)").matches) return;
    if (!installed() && installEvent && !dismissed("install")) {
      showBar("install", "Put Texts on this phone as an app.", "Install", install);
    } else if (installed() && canAlert && Notification.permission === "default" && !dismissed("alerts")) {
      showBar("alerts", "Get an alert when a customer texts.", "Turn on", turnOn);
    }
  }

  function refreshCard() {
    if (!card) return Promise.resolve();
    var part = function (name) {
      return card.querySelector('[data-phone="' + name + '"]');
    };
    var home = card.getAttribute("data-origin");
    var away = Boolean(home) && home !== window.location.origin;
    part("away").hidden = !away;
    part("install").hidden = away || installed() || !installEvent;
    part("how").hidden = away || installed() || Boolean(installEvent);
    part("installed").hidden = !installed();
    return (canAlert && !away ? current() : Promise.resolve(null)).then(function (sub) {
      var on = Boolean(sub) && Notification.permission === "granted";
      var blocked = canAlert && Notification.permission === "denied";
      part("alerts-on").hidden = !on;
      part("alerts-off").hidden = on || blocked || away || !canAlert;
      part("blocked").hidden = !blocked || away;
    });
  }

  function refresh() {
    refreshBar();
    return refreshCard();
  }

  function wire(name, action, done) {
    var button = card && card.querySelector('[data-action="' + name + '"]');
    if (!button) return;
    var status = card.querySelector('[data-phone="status"]');
    button.addEventListener("click", function () {
      button.disabled = true;
      status.textContent = "";
      action()
        .then(function () {
          status.textContent = done;
        })
        .catch(function (err) {
          status.textContent = err.message;
        })
        .finally(function () {
          button.disabled = false;
          refresh();
        });
    });
  }

  window.addEventListener("beforeinstallprompt", function (event) {
    event.preventDefault();
    installEvent = event;
    refresh();
  });
  window.addEventListener("appinstalled", function () {
    installEvent = null;
    refresh();
  });

  // Opening a conversation clears its alert from the phone's tray.
  var opened = null;
  function clearAlert(phone) {
    opened = phone;
    if (!registration || !registration.getNotifications) return;
    registration
      .getNotifications({ tag: "text:" + phone })
      .then(function (list) {
        list.forEach(function (n) {
          n.close();
        });
      })
      .catch(function () {});
  }
  window.addEventListener("conversationopen", function (event) {
    clearAlert(event.detail);
  });

  navigator.serviceWorker
    .register("/sw.js")
    .then(function () {
      return navigator.serviceWorker.ready;
    })
    .then(function (reg) {
      registration = reg;
      wire("install", install, "");
      wire("on", turnOn, "Done. A test alert is on its way.");
      wire("off", turnOff, "Alerts are off on this device.");
      wire(
        "test",
        function () {
          return current().then(function (sub) {
            return post("/api/push/test", { endpoint: sub.endpoint });
          });
        },
        "Sent. It should arrive in a few seconds.",
      );
      refresh();
      // The app was opened straight into a conversation, before this ran.
      opened = opened || new URLSearchParams(window.location.search).get("phone");
      if (opened) clearAlert(opened);
      // Keeps the server's record of this phone (and how long its login
      // lasts) current.
      if (canAlert && Notification.permission === "granted") {
        return current().then(function (sub) {
          return sub ? save(sub) : null;
        });
      }
    })
    .catch(function () {
      /* The website works the same without it. */
    });
})();

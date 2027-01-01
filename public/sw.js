// The part of the app that runs when it isn't open: shows alerts, opens the
// right conversation when one is tapped, and says so when there's no signal.
//
// It deliberately keeps no customer data on the phone. The only things saved
// are the offline page, the stylesheet and the icon.
"use strict";

var CACHE = "texts-shell-1";
var SHELL = ["/offline", "/static/app.css", "/static/icons/icon-192.png"];

self.addEventListener("install", function (event) {
  event.waitUntil(
    caches
      .open(CACHE)
      .then(function (cache) {
        return cache.addAll(SHELL);
      })
      .then(function () {
        return self.skipWaiting();
      }),
  );
});

self.addEventListener("activate", function (event) {
  event.waitUntil(
    caches
      .keys()
      .then(function (names) {
        return Promise.all(
          names
            .filter(function (n) {
              return n !== CACHE;
            })
            .map(function (n) {
              return caches.delete(n);
            }),
        );
      })
      .then(function () {
        return self.clients.claim();
      }),
  );
});

// Pages always come from the network. If there isn't one, say so; the saved
// stylesheet and icon are only used for that page.
self.addEventListener("fetch", function (event) {
  var request = event.request;
  if (request.method !== "GET") return;
  if (request.mode === "navigate") {
    event.respondWith(
      fetch(request).catch(function () {
        return caches.match("/offline");
      }),
    );
    return;
  }
  var url = new URL(request.url);
  if (url.origin === self.location.origin && SHELL.indexOf(url.pathname) !== -1) {
    event.respondWith(
      fetch(request).catch(function () {
        return caches.match(url.pathname);
      }),
    );
  }
});

// Only ever a page of this app.
function ownPath(value) {
  return typeof value === "string" && /^\/(?!\/)/.test(value) ? value : "/inbox";
}

self.addEventListener("push", function (event) {
  var data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch (e) {
    data = {};
  }
  event.waitUntil(
    alreadyReading(data.url).then(function (reading) {
      if (!reading) return show(data);
    }),
  );
});

// Whether that very conversation is open in front of someone right now.
function alreadyReading(path) {
  var match = /^\/inbox\?phone=([^&]+)/.exec(String(path || ""));
  if (!match) return Promise.resolve(false);
  return self.clients
    .matchAll({ type: "window" })
    .then(function (windows) {
      return windows.some(function (w) {
        return (
          w.visibilityState === "visible" && w.focused && new URL(w.url).search.indexOf("phone=" + match[1]) !== -1
        );
      });
    })
    .catch(function () {
      return false;
    });
}

function show(data) {
  return self.registration.showNotification(String(data.title || "Smith Creek Texts"), {
    body: String(data.body || ""),
    icon: "/static/icons/icon-192.png",
    badge: "/static/icons/badge-96.png",
    // A second text from the same customer replaces the first alert, and
    // still buzzes.
    tag: data.tag ? String(data.tag) : undefined,
    renotify: Boolean(data.tag),
    data: { url: ownPath(data.url) },
  });
}

self.addEventListener("notificationclick", function (event) {
  event.notification.close();
  var url = new URL(ownPath(event.notification.data && event.notification.data.url), self.location.origin).href;
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(function (windows) {
      var open = windows[0];
      if (!open) return self.clients.openWindow(url);
      return open
        .navigate(url)
        .then(function (client) {
          return (client || open).focus();
        })
        .catch(function () {
          return self.clients.openWindow(url);
        });
    }),
  );
});

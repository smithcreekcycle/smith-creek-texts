// What turns the website into an app on a phone: the manifest (name, icon,
// shortcuts), the service worker (receives alerts), an offline page, and the
// API a phone uses to turn alerts on and off.
//
// The first three are public, like the login page: a browser asks for them
// before anyone has logged in, and they say nothing about the shop's
// customers. The API needs a login and, for changes, the CSRF token.

const express = require("express");
const path = require("path");
const { z } = require("zod");
const asyncHandler = require("./asyncHandler");
const auth = require("../auth");
const security = require("../security");
const { isPushEndpoint } = require("../push");

const staffOnly = [auth.requireCanada, auth.requireAuth];

const icon = (file, sizes, purpose) => ({ src: `/static/icons/${file}`, sizes, type: "image/png", purpose });

const MANIFEST = {
  id: "/",
  name: "Smith Creek Texts",
  short_name: "Texts",
  description: "Customer texts, deposits and payment links for Smith Creek Cycle staff.",
  lang: "en-CA",
  start_url: "/inbox",
  scope: "/",
  display: "standalone",
  background_color: "#111111",
  theme_color: "#111111",
  // A login link or an alert opens in the app that's already running.
  launch_handler: { client_mode: "navigate-existing" },
  prefer_related_applications: false,
  icons: [
    icon("icon-192.png", "192x192", "any"),
    icon("icon-512.png", "512x512", "any"),
    icon("maskable-192.png", "192x192", "maskable"),
    icon("maskable-512.png", "512x512", "maskable"),
  ],
  // Hold the icon on the home screen to get these.
  shortcuts: [
    { name: "New text", url: "/inbox?new=1" },
    { name: "Needs reply", url: "/inbox?filter=needs_reply" },
    { name: "Send a payment link", short_name: "Payment link", url: "/payments/send" },
    { name: "Deposits", url: "/payments" },
  ].map((s) => ({ ...s, icons: [icon("icon-192.png", "192x192", "any")] })),
};

const OFFLINE_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Offline - Smith Creek Texts</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<link href="/static/app.css" rel="stylesheet">
</head>
<body>
<div class="offline">
<img src="/static/icons/icon-192.png" width="72" height="72" alt="">
<h1>No connection</h1>
<p>Texts needs the internet. Check the signal or wifi, then try again.</p>
<p><a class="btn btn-orange" href="/inbox">Try again</a></p>
</div>
</body>
</html>`;

const base64url = z
  .string()
  .max(200)
  .regex(/^[A-Za-z0-9_-]+=*$/);
const subscribeSchema = z.object({
  endpoint: z.string().refine(isPushEndpoint),
  keys: z.object({ p256dh: base64url, auth: base64url }),
  device: z.string().max(60).optional(),
});
const endpointSchema = z.object({ endpoint: z.string().refine(isPushEndpoint) });

function createPhoneAppRouter() {
  const router = express.Router();

  router.get("/manifest.webmanifest", (_req, res) => {
    res.set("Cache-Control", "public, max-age=3600");
    res.type("application/manifest+json").send(JSON.stringify(MANIFEST));
  });

  // Served from the top so it covers the whole app, and never cached so an
  // update reaches every phone the next time it's opened.
  router.get("/sw.js", (_req, res) => {
    res.set("Cache-Control", "no-cache");
    res.sendFile(path.join(__dirname, "..", "..", "public", "sw.js"));
  });

  router.get("/offline", (_req, res) => res.type("html").send(OFFLINE_PAGE));

  return router;
}

// Mounted after the session middleware.
function createPushApiRouter({ db, push }) {
  const router = express.Router();
  const write = [...staffOnly, security.staffActionLimiter, security.verifyCsrf];

  function parse(schema, req, res) {
    const parsed = schema.safeParse(req.body || {});
    if (parsed.success) return parsed.data;
    res.status(400).json({ error: "That phone's alert details weren't in the expected form." });
    return null;
  }

  router.get(
    "/api/push/key",
    staffOnly,
    asyncHandler(async (_req, res) => res.json({ publicKey: await push.publicKey() })),
  );

  // Turns alerts on for this phone, and keeps it current: the app calls this
  // each time it opens, so the phone's login time is always the latest.
  router.post(
    "/api/push/subscribe",
    ...write,
    asyncHandler(async (req, res) => {
      const d = parse(subscribeSchema, req, res);
      if (!d) return;
      const loggedInAt = Number(req.session.authedAt) || Date.now();
      await db.savePushSubscription({
        endpoint: d.endpoint,
        p256dh: d.keys.p256dh,
        auth: d.keys.auth,
        email: req.session.authedEmail,
        device: d.device || null,
        sessionExpiresAt: new Date(loggedInAt + auth.SESSION_MAX_AGE_MS),
      });
      // So logging out can turn this phone's alerts off.
      req.session.pushEndpoint = d.endpoint;
      res.json({ ok: true });
    }),
  );

  router.post(
    "/api/push/unsubscribe",
    ...write,
    asyncHandler(async (req, res) => {
      const d = parse(endpointSchema, req, res);
      if (!d) return;
      await db.deletePushSubscription(d.endpoint);
      delete req.session.pushEndpoint;
      res.json({ ok: true });
    }),
  );

  router.post(
    "/api/push/test",
    ...write,
    asyncHandler(async (req, res) => {
      const d = parse(endpointSchema, req, res);
      if (!d) return;
      const ok = await push.test(d.endpoint);
      res
        .status(ok ? 200 : 502)
        .json(ok ? { ok: true } : { error: "The test alert couldn't be sent. Turn alerts off and on again." });
    }),
  );

  return router;
}

module.exports = { createPhoneAppRouter, createPushApiRouter, MANIFEST };

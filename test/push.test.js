// Tests for the phone app: who gets an alert and what it says (src/push.js),
// and the routes a phone uses (src/routes/phoneApp.js).

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const express = require("express");
const { createPush, isPushEndpoint } = require("../src/push");
const { createPhoneAppRouter, createPushApiRouter, MANIFEST } = require("../src/routes/phoneApp");

const quiet = { log() {}, warn() {}, error() {} };
const FCM = "https://fcm.googleapis.com/fcm/send/abc123";

function makeWorld({ subs = [], fail = {} } = {}) {
  const w = { subs, sent: [], settings: {}, made: 0 };
  w.db = {
    getSetting: async (k) => (w.settings[k] ? { value: w.settings[k] } : null),
    getOrCreateSetting: async (k, v) => (w.settings[k] = w.settings[k] || v),
    getPushSubscriptions: async () => w.subs,
    getPushSubscription: async (e) => w.subs.find((s) => s.endpoint === e) || null,
    deletePushSubscription: async (e) => void (w.subs = w.subs.filter((s) => s.endpoint !== e)),
    savePushSubscription: async (s) => void w.subs.push(s),
    markPushSent: async () => {},
  };
  w.push = createPush({
    db: w.db,
    webpush: {
      generateVAPIDKeys: () => ({ publicKey: `pub${++w.made}`, privateKey: "priv" }),
      sendNotification: async (sub, payload, options) => {
        if (fail[sub.endpoint]) throw Object.assign(new Error("x"), { statusCode: fail[sub.endpoint] });
        w.sent.push({ endpoint: sub.endpoint, options, ...JSON.parse(payload) });
      },
    },
    customers: {
      namesForPhones: async (p) => new Map(p[0] === "+12505550122" ? [[p[0], { name: "Tessa Vaughan" }]] : []),
    },
    subject: "https://example.test",
    allowedEmails: ["info@example.ca"],
    logger: quiet,
  });
  return w;
}
const sub = (over = {}) => ({
  endpoint: FCM,
  p256dh: "p",
  auth: "a",
  email: "info@example.ca",
  session_expires_at: new Date(Date.now() + 60_000),
  ...over,
});

test("a text alerts every logged-in phone with the customer's name and opens their conversation", async () => {
  const w = makeWorld({ subs: [sub(), sub({ endpoint: `${FCM}2` })] });
  assert.equal(await w.push.incomingText({ from: "+12505550122", body: "Is it ready?", messageSid: "SM1" }), 2);
  assert.equal(w.sent[0].title, "Tessa Vaughan");
  assert.equal(w.sent[0].body, "Is it ready?");
  assert.equal(w.sent[0].url, "/inbox?phone=%2B12505550122");
  assert.equal(w.sent[0].options.urgency, "high");
  assert.equal(
    await w.push.incomingText({ from: "+12505550122", body: "Is it ready?", messageSid: "SM1" }),
    0,
    "a repeat webhook is silent",
  );
});

test("once a phone's login has run out, its alerts say nothing about the customer", async () => {
  const w = makeWorld({ subs: [sub({ session_expires_at: new Date(Date.now() - 1) })] });
  await w.push.incomingText({ from: "+12505550122", body: "My address is 12 Elm St", messageSid: "SM2" });
  const text = JSON.stringify({ ...w.sent[0], options: null });
  assert.doesNotMatch(text, /Tessa|Elm|2505550122/);
});

test("a login that's no longer allowed gets nothing; an uninstalled phone is forgotten", async () => {
  const w = makeWorld({
    subs: [sub({ email: "gone@example.ca" }), sub({ endpoint: `${FCM}dead` }), sub({ endpoint: `${FCM}busy` })],
    fail: { [`${FCM}dead`]: 410, [`${FCM}busy`]: 500 },
  });
  assert.equal(await w.push.notify({ title: "t", body: "b" }), 0);
  assert.deepEqual(
    w.subs.map((s) => s.endpoint),
    [FCM, `${FCM}busy`],
  );
});

test("an alert that can't be sent never throws at whoever asked for it", async () => {
  const w = makeWorld();
  w.db.getPushSubscriptions = async () => {
    throw new Error("database down");
  };
  assert.equal(await w.push.notify({ title: "t", body: "b" }), 0);
});

test("photos, unknown numbers and long messages read sensibly", async () => {
  const w = makeWorld({ subs: [sub()] });
  await w.push.incomingText({ from: "+12505550199", body: "", numMedia: "1", messageSid: "SM3" });
  assert.equal(w.sent[0].title, "250-555-0199");
  assert.equal(w.sent[0].body, "Sent a photo");
  await w.push.incomingText({ from: "+12505550199", body: "x".repeat(900), messageSid: "SM4" });
  assert.ok(w.sent[1].body.length <= 180);
});

test("the server's push keys are made once and kept", async () => {
  const w = makeWorld();
  assert.equal(await w.push.publicKey(), "pub1");
  const again = makeWorld();
  again.settings = w.settings;
  assert.equal(await again.push.publicKey(), "pub1");
});

test("only real push services are accepted as an address to send to", () => {
  for (const ok of [
    FCM,
    "https://fcm.googleapis.com/wp/x",
    "https://jmt17.google.com/fcm/send/x",
    "https://updates.push.services.mozilla.com/wpush/v2/x",
    "https://web.push.apple.com/x",
  ])
    assert.equal(isPushEndpoint(ok), true, ok);
  for (const bad of [
    "http://fcm.googleapis.com/x",
    "https://fcm.googleapis.com.evil.example/x",
    "https://evil.example/fcm.googleapis.com",
    "https://user:pw@fcm.googleapis.com/x",
    "https://fcm.googleapis.com:8443/x",
    "https://169.254.169.254/latest/meta-data",
    "https://localhost/x",
    "javascript:alert(1)",
    "",
    null,
  ])
    assert.equal(isPushEndpoint(bad), false, String(bad));
});

async function serve({ session }) {
  process.env.GEO_RESTRICT_ENABLED = "false";
  const w = makeWorld({ subs: [] });
  const app = express();
  app.use(express.json());
  app.use(createPhoneAppRouter());
  app.use((req, _res, next) => {
    req.session = session;
    next();
  });
  app.use(createPushApiRouter({ db: w.db, push: w.push }));
  const server = await new Promise((r) => {
    const s = app.listen(0, "127.0.0.1", () => r(s));
  });
  return { w, url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) };
}

test("the install files are public, and every icon they name exists", async () => {
  const s = await serve({ session: {} });
  try {
    const m = await fetch(`${s.url}/manifest.webmanifest`);
    assert.match(m.headers.get("content-type"), /manifest\+json/);
    assert.equal((await m.json()).start_url, "/inbox");
    const sw = await fetch(`${s.url}/sw.js`);
    assert.equal(sw.headers.get("cache-control"), "no-cache");
    assert.match(sw.headers.get("content-type"), /javascript/);
    assert.equal((await fetch(`${s.url}/offline`)).status, 200);
    for (const i of MANIFEST.icons) {
      assert.ok(fs.existsSync(path.join(__dirname, "..", "public", i.src.replace("/static/", ""))), i.src);
    }
  } finally {
    await s.close();
  }
});

test("turning alerts on needs a login, the CSRF token and a real push address", async () => {
  const body = { endpoint: FCM, keys: { p256dh: "abc", auth: "def" } };
  const send = (url, data, csrf) =>
    fetch(`${url}/api/push/subscribe`, {
      method: "POST",
      redirect: "manual",
      headers: { "Content-Type": "application/json", ...(csrf ? { "X-CSRF-Token": csrf } : {}) },
      body: JSON.stringify(data),
    });
  const realWarn = console.warn;
  console.warn = () => {};
  const out = await serve({ session: {} });
  const session = { authedEmail: "info@example.ca", csrfToken: "t".repeat(64), authedAt: Date.now() - 86_400_000 };
  const inn = await serve({ session });
  try {
    assert.equal((await send(out.url, body, "t".repeat(64))).status, 302);
    assert.equal((await send(inn.url, body)).status, 403);
    assert.equal((await send(inn.url, { ...body, endpoint: "https://evil.example/x" }, session.csrfToken)).status, 400);
    assert.equal(inn.w.subs.length, 0);
    assert.equal((await send(inn.url, body, session.csrfToken)).status, 200);
    assert.equal(inn.w.subs[0].email, "info@example.ca");
    const days = (inn.w.subs[0].sessionExpiresAt - Date.now()) / 86_400_000;
    assert.ok(days > 3.9 && days < 4.1, "counted from when the login started, not from now");
    assert.equal(session.pushEndpoint, FCM);
  } finally {
    console.warn = realWarn;
    await out.close();
    await inn.close();
  }
});

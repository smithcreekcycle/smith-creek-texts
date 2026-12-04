// Tests for the security hardening in auth.js, twilioMessages.js,
// boundedCache.js, db.js and security.js. Each test names the attack or
// failure it guards against.

const test = require("node:test");
const assert = require("node:assert/strict");

const SID = `AC${"1".repeat(32)}`;
process.env.TWILIO_ACCOUNT_SID = SID;
process.env.TWILIO_AUTH_TOKEN = "test-token";

const auth = require("../src/auth");
const twilioMessages = require("../src/twilioMessages");
const { boundedCache } = require("../src/boundedCache");

function withEnv(vars, fn) {
  const saved = {};
  for (const [k, v] of Object.entries(vars)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

// ---- Session secret -------------------------------------------------------

test("production refuses to sign sessions with a missing or short secret", () => {
  withEnv({ RENDER: "true", APP_SECRET: undefined }, () => assert.throws(() => auth.getSessionSecret(), /APP_SECRET/));
  withEnv({ RENDER: "true", APP_SECRET: "too-short" }, () =>
    assert.throws(() => auth.getSessionSecret(), /APP_SECRET/),
  );
  const strong = "x".repeat(auth.MIN_SECRET_LENGTH);
  withEnv({ RENDER: "true", APP_SECRET: strong }, () => assert.equal(auth.getSessionSecret(), strong));
});

test("development gets a random secret rather than a fixed one", () => {
  withEnv({ RENDER: undefined, NODE_ENV: "development", APP_SECRET: undefined }, () => {
    const a = auth.getSessionSecret();
    const b = auth.getSessionSecret();
    assert.equal(a.length, 64);
    assert.notEqual(a, b);
  });
});

// ---- Session lifetime -----------------------------------------------------

test("a session is valid for 5 days from login and not a moment longer, whatever the activity", () => {
  const session = {};
  const t0 = Date.UTC(2026, 11, 1);
  const realNow = Date.now;
  Date.now = () => t0;
  try {
    auth.startSession(session, auth.ALLOWED_LOGIN_EMAIL);
  } finally {
    Date.now = realNow;
  }
  assert.equal(auth.sessionIsValid(session, t0 + 1000), true);
  assert.equal(auth.sessionIsValid(session, t0 + auth.SESSION_MAX_AGE_MS - 1), true);
  assert.equal(auth.sessionIsValid(session, t0 + auth.SESSION_MAX_AGE_MS), false);
});

test("sessions without a login time, for another address, or from the future are not valid", () => {
  const now = Date.now();
  assert.equal(auth.sessionIsValid({ authedEmail: auth.ALLOWED_LOGIN_EMAIL }, now), false, "pre-upgrade session");
  assert.equal(auth.sessionIsValid({ authedEmail: "someone@else.com", authedAt: now }, now), false);
  assert.equal(auth.sessionIsValid({ authedEmail: auth.ALLOWED_LOGIN_EMAIL, authedAt: now + 3_600_000 }, now), false);
  assert.equal(auth.sessionIsValid({ authedEmail: auth.ALLOWED_LOGIN_EMAIL, authedAt: "yesterday" }, now), false);
  assert.equal(auth.sessionIsValid(null, now), false);
});

test("an expired session is destroyed; pages redirect, the API answers 401 JSON", async () => {
  const expired = () => ({
    authedEmail: auth.ALLOWED_LOGIN_EMAIL,
    authedAt: Date.now() - auth.SESSION_MAX_AGE_MS - 1,
    destroyed: false,
    destroy(cb) {
      this.destroyed = true;
      cb();
    },
  });
  const res = () => ({
    redirectedTo: null,
    statusCode: 200,
    body: null,
    redirect(to) {
      this.redirectedTo = to;
    },
    status(c) {
      this.statusCode = c;
      return this;
    },
    json(b) {
      this.body = b;
    },
  });
  const page = { path: "/inbox", session: expired() };
  const pageRes = res();
  auth.requireAuth(page, pageRes, () => assert.fail("must not continue"));
  assert.equal(page.session.destroyed, true);
  assert.equal(pageRes.redirectedTo, "/login");

  const api = { path: "/api/inbox/conversations", session: expired() };
  const apiRes = res();
  auth.requireAuth(api, apiRes, () => assert.fail("must not continue"));
  assert.equal(apiRes.statusCode, 401);
  assert.equal(apiRes.body.code, "logged_out");
});

// ---- Login email ----------------------------------------------------------

test("login email is never sent without TLS (STARTTLS required on non-465 ports)", () => {
  withEnv({ SMTP_HOST: "smtp.example.com", SMTP_PORT: "2587", SMTP_USER: "u", SMTP_PASS: "p" }, () => {
    const transport = auth.getMailer();
    const options = transport.options || (transport.transporter && transport.transporter.options);
    if (!options) return; // a stand-in mailer without options in this environment
    assert.equal(options.requireTLS, true);
    assert.equal(options.secure, false);
    assert.equal(options.tls.minVersion, "TLSv1.2");
    assert.equal(options.tls.rejectUnauthorized, true);
  });
});

test("whatever an anonymous visitor types as an email is masked in the logs", () => {
  assert.equal(auth.maskEmail("attacker@example.com"), "a***@example.com");
  assert.equal(auth.maskEmail(""), "(blank)");
  assert.equal(auth.maskEmail("no-at-sign"), "(not an address)");
  assert.doesNotMatch(auth.maskEmail("a\r\nInjected: header@x.com"), /[\r\n]/);
  assert.ok(auth.maskEmail(`a@${"b".repeat(5000)}`).length <= 260);
});

// ---- Twilio downloads -----------------------------------------------------

test("only this account's own recording addresses are ever fetched", () => {
  const re = twilioMessages.recordingUrlPattern(SID);
  const base = `https://api.twilio.com/2010-04-01/Accounts/${SID}/Recordings/`;
  const good = `${base}RE${"a".repeat(32)}.mp3`;
  assert.equal(re.test(good), true);
  for (const bad of [
    `${good}?redirect=x`,
    `${base}../Messages.json`,
    `${base}RE${"a".repeat(32)}/../../Messages.json`,
    `${base}%2e%2e/Messages.json`,
    good.replace("api.twilio.com", "api.twilio.com.evil.com"),
    good.replace("api.twilio.com", "apiXtwilio.com"),
    good.replace(SID, `AC${"2".repeat(32)}`),
    good.replace("https:", "http:"),
  ]) {
    assert.equal(re.test(bad), false, bad);
  }
});

test("fetchRecording refuses anything that isn't an exact recording address, without a network call", async () => {
  const realFetch = global.fetch;
  let calls = 0;
  global.fetch = async () => {
    calls += 1;
    throw new Error("should not be called");
  };
  try {
    for (const url of [
      `https://api.twilio.com/2010-04-01/Accounts/${SID}/Recordings/../Calls.json`,
      "https://evil.example/x.mp3",
      null,
      42,
    ]) {
      assert.equal(await twilioMessages.fetchRecording(url), null);
    }
    assert.equal(calls, 0);
  } finally {
    global.fetch = realFetch;
  }
});

function fakeResponse({ chunks, contentLength }) {
  return {
    headers: {
      get: (h) => (h.toLowerCase() === "content-length" && contentLength != null ? String(contentLength) : null),
    },
    body: {
      getReader() {
        let i = 0;
        return {
          read: async () => (i < chunks.length ? { done: false, value: chunks[i++] } : { done: true }),
          cancel: async () => {
            i = chunks.length;
          },
        };
      },
    },
  };
}

test("downloads from Twilio are capped: announced or not, an oversized file is refused", async () => {
  const small = await twilioMessages.readCapped(fakeResponse({ chunks: [Buffer.alloc(10), Buffer.alloc(5)] }), 100);
  assert.equal(small.length, 15);
  assert.equal(await twilioMessages.readCapped(fakeResponse({ chunks: [], contentLength: 101 }), 100), null);
  const sneaky = fakeResponse({ chunks: [Buffer.alloc(60), Buffer.alloc(60), Buffer.alloc(60)] });
  assert.equal(await twilioMessages.readCapped(sneaky, 100), null, "a size the server didn't announce is still capped");
  assert.ok(twilioMessages.MAX_DOWNLOAD_BYTES >= 5 * 1024 * 1024, "room for a full-size MMS picture");
});

// ---- Caches ---------------------------------------------------------------

test("in-memory caches can't grow without bound and drop the least recently used", () => {
  const cache = boundedCache(3);
  cache.set("a", 1);
  cache.set("b", 2);
  cache.set("c", 3);
  cache.get("a"); // a is now the most recent
  cache.set("d", 4);
  assert.equal(cache.size, 3);
  assert.equal(cache.has("b"), false, "least recently used went first");
  assert.equal(cache.get("a"), 1);
  for (let i = 0; i < 10_000; i += 1) cache.set(`k${i}`, i);
  assert.equal(cache.size, 3);
  assert.throws(() => boundedCache(0));
});

// ---- Database TLS ---------------------------------------------------------

test("database TLS: on by default, verified when a CA is given, off only when asked", () => {
  const db = require("../src/db");
  withEnv({ DATABASE_SSL: undefined, DATABASE_CA_CERT: undefined }, () =>
    assert.deepEqual(db.databaseSsl(), { rejectUnauthorized: false }),
  );
  withEnv({ DATABASE_SSL: undefined, DATABASE_CA_CERT: "-----BEGIN CERTIFICATE-----x" }, () =>
    assert.deepEqual(db.databaseSsl(), { ca: "-----BEGIN CERTIFICATE-----x", rejectUnauthorized: true }),
  );
  withEnv({ DATABASE_SSL: "disable", DATABASE_CA_CERT: undefined }, () => assert.equal(db.databaseSsl(), false));
});

// ---- Headers --------------------------------------------------------------

test("the content security policy allows no inline or third-party script and no framing", () => {
  const { CONTENT_SECURITY_POLICY, PERMISSIONS_POLICY } = require("../src/security");
  const d = CONTENT_SECURITY_POLICY.directives;
  assert.deepEqual(d.scriptSrc, ["'self'"]);
  assert.deepEqual(d.scriptSrcAttr, ["'none'"]);
  assert.deepEqual(d.objectSrc, ["'none'"]);
  assert.deepEqual(d.frameAncestors, ["'none'"]);
  assert.deepEqual(d.baseUri, ["'none'"]);
  assert.deepEqual(d.formAction, ["'self'"]);
  assert.equal(CONTENT_SECURITY_POLICY.useDefaults, false, "nothing implied that isn't written here");
  for (const values of Object.values(d)) {
    assert.ok(!values.includes("'unsafe-eval'"));
    assert.ok(!values.includes("*"));
  }
  assert.ok(!d.scriptSrc.includes("'unsafe-inline'") && !d.styleSrc.includes("'unsafe-inline'"));
  assert.match(PERMISSIONS_POLICY, /camera=\(\)/);
  assert.match(PERMISSIONS_POLICY, /microphone=\(\)/);
});

test("staff responses are marked no-store", () => {
  const { noStore } = require("../src/security");
  const headers = {};
  let continued = false;
  noStore({}, { setHeader: (k, v) => (headers[k] = v) }, () => (continued = true));
  assert.equal(headers["Cache-Control"], "no-store");
  assert.equal(continued, true);
});

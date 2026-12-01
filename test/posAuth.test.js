const test = require("node:test");
const assert = require("node:assert");
const crypto = require("crypto");
const { verifySessionToken, PosAuthError } = require("../src/posAuth");

const SECRET = "shpss_test_secret_value";
const CLIENT_ID = "abc123clientid";
const SHOP = "smith-creek-cycle.myshopify.com";
const NOW = Date.UTC(2026, 11, 1, 20, 0, 0);
const nowSec = Math.floor(NOW / 1000);
const opts = { clientId: CLIENT_ID, clientSecret: SECRET, shopDomain: SHOP, now: NOW };

const b64 = (o) => Buffer.from(typeof o === "string" ? o : JSON.stringify(o)).toString("base64url");
function sign(claims, { secret = SECRET, header = { alg: "HS256", typ: "JWT" } } = {}) {
  const head = `${b64(header)}.${b64(claims)}`;
  return `${head}.${crypto.createHmac("sha256", secret).update(head).digest("base64url")}`;
}
const good = (over = {}) => ({
  iss: `https://${SHOP}/admin`,
  dest: `https://${SHOP}`,
  aud: CLIENT_ID,
  sub: "74219",
  exp: nowSec + 60,
  nbf: nowSec - 1,
  iat: nowSec - 1,
  jti: "9d1f",
  sid: "sess",
  ...over,
});
const reason = (fn) => {
  try {
    fn();
  } catch (err) {
    assert.ok(err instanceof PosAuthError, err);
    return err.reason;
  }
  return "accepted";
};

test("accepts a properly signed token for this app and store", () => {
  assert.deepEqual(verifySessionToken(sign(good()), opts), { shop: SHOP, userId: "74219", sessionId: "sess" });
});

test("accepts aud given as a list containing this app", () => {
  assert.equal(verifySessionToken(sign(good({ aud: ["other", CLIENT_ID] })), opts).shop, SHOP);
});

test("rejects a token signed with another secret", () => {
  assert.equal(
    reason(() => verifySessionToken(sign(good(), { secret: "nope" }), opts)),
    "bad_signature",
  );
});

test("rejects alg none and other algorithms", () => {
  const unsigned = `${b64({ alg: "none" })}.${b64(good())}.`;
  assert.equal(
    reason(() => verifySessionToken(unsigned, opts)),
    "bad_alg",
  );
  const noneSigned = sign(good(), { header: { alg: "none" } });
  assert.equal(
    reason(() => verifySessionToken(noneSigned, opts)),
    "bad_alg",
  );
  assert.equal(
    reason(() => verifySessionToken(sign(good(), { header: { alg: "HS512" } }), opts)),
    "bad_alg",
  );
});

test("rejects a tampered payload", () => {
  const [h, , s] = sign(good()).split(".");
  const forged = `${h}.${b64(good({ dest: "https://evil.myshopify.com", iss: "https://evil.myshopify.com/admin" }))}.${s}`;
  assert.equal(
    reason(() => verifySessionToken(forged, opts)),
    "bad_signature",
  );
});

test("rejects expired and not-yet-valid tokens, with a little clock leeway", () => {
  assert.equal(
    reason(() => verifySessionToken(sign(good({ exp: nowSec - 11 })), opts)),
    "expired",
  );
  assert.equal(
    reason(() => verifySessionToken(sign(good({ exp: nowSec - 5 })), opts)),
    "accepted",
  );
  assert.equal(
    reason(() => verifySessionToken(sign(good({ nbf: nowSec + 11 })), opts)),
    "not_yet_valid",
  );
  assert.equal(
    reason(() => verifySessionToken(sign(good({ exp: undefined })), opts)),
    "expired",
  );
  assert.equal(
    reason(() => verifySessionToken(sign(good({ exp: nowSec + 3600, iat: nowSec })), opts)),
    "too_long_lived",
  );
});

test("rejects tokens for another app or another store", () => {
  assert.equal(
    reason(() => verifySessionToken(sign(good({ aud: "other-app" })), opts)),
    "wrong_app",
  );
  const other = "someone-else.myshopify.com";
  assert.equal(
    reason(() => verifySessionToken(sign(good({ dest: `https://${other}`, iss: `https://${other}/admin` })), opts)),
    "wrong_shop",
  );
  assert.equal(
    reason(() => verifySessionToken(sign(good({ iss: "https://someone-else.myshopify.com/admin" })), opts)),
    "wrong_issuer",
  );
  assert.equal(
    reason(() => verifySessionToken(sign(good({ dest: `http://${SHOP}`, iss: `http://${SHOP}/admin` })), opts)),
    "wrong_issuer",
  );
});

test("rejects junk and refuses to run unconfigured", () => {
  for (const junk of [undefined, "", "a.b", "a.b.c.d", "x".repeat(5000), "!!!.???.***"]) {
    assert.notEqual(
      reason(() => verifySessionToken(junk, opts)),
      "accepted",
      String(junk).slice(0, 20),
    );
  }
  assert.equal(
    reason(() => verifySessionToken(sign(good()), { ...opts, clientSecret: "" })),
    "not_configured",
  );
});

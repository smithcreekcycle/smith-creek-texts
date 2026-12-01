// Checks the session token Shopify POS attaches to requests from the
// "Texts" POS extension. No cookies and no login: POS signs a short-lived
// token (about a minute) with this app's client secret, so only Shopify can
// mint one, and only for this app and this store.
//
// Rules, from Shopify's session-token documentation:
//   - HS256 signature with the app's client secret
//   - exp in the future, nbf in the past
//   - aud is this app's client ID
//   - iss and dest point at the same store, and it's ours

const crypto = require("crypto");

// A few seconds either way for the tablet's clock versus the server's.
const LEEWAY_SECONDS = 10;
// POS tokens last a minute; anything claiming to live longer is refused.
const MAX_LIFETIME_SECONDS = 5 * 60;

class PosAuthError extends Error {
  constructor(reason) {
    super("Not authorised");
    this.name = "PosAuthError";
    this.reason = reason;
  }
}

function b64urlDecode(part) {
  if (!/^[A-Za-z0-9_-]+$/.test(part)) throw new PosAuthError("bad_encoding");
  return Buffer.from(part, "base64url");
}

function hostOf(value) {
  try {
    const url = new URL(String(value));
    return url.protocol === "https:" ? url.hostname.toLowerCase() : null;
  } catch {
    return null;
  }
}

function verifySessionToken(token, { clientId, clientSecret, shopDomain, now = Date.now() }) {
  if (!clientId || !clientSecret || !shopDomain) throw new PosAuthError("not_configured");
  if (typeof token !== "string" || token.length > 4096) throw new PosAuthError("missing");
  const parts = token.split(".");
  if (parts.length !== 3) throw new PosAuthError("malformed");

  let header;
  let claims;
  try {
    header = JSON.parse(b64urlDecode(parts[0]).toString("utf8"));
    claims = JSON.parse(b64urlDecode(parts[1]).toString("utf8"));
  } catch (err) {
    if (err instanceof PosAuthError) throw err;
    throw new PosAuthError("malformed");
  }
  if (!header || header.alg !== "HS256") throw new PosAuthError("bad_alg");
  if (!claims || typeof claims !== "object") throw new PosAuthError("malformed");

  // Signature, compared in constant time.
  const expected = crypto.createHmac("sha256", clientSecret).update(`${parts[0]}.${parts[1]}`).digest();
  const given = b64urlDecode(parts[2]);
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) {
    throw new PosAuthError("bad_signature");
  }

  const nowSec = Math.floor(now / 1000);
  if (!Number.isFinite(claims.exp) || claims.exp + LEEWAY_SECONDS < nowSec) throw new PosAuthError("expired");
  if (!Number.isFinite(claims.nbf) || claims.nbf - LEEWAY_SECONDS > nowSec) throw new PosAuthError("not_yet_valid");
  if (Number.isFinite(claims.iat) && claims.exp - claims.iat > MAX_LIFETIME_SECONDS) {
    throw new PosAuthError("too_long_lived");
  }

  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!audiences.includes(clientId)) throw new PosAuthError("wrong_app");

  const dest = hostOf(claims.dest);
  const iss = hostOf(claims.iss);
  if (!dest || !iss || dest !== iss) throw new PosAuthError("wrong_issuer");
  if (dest !== String(shopDomain).toLowerCase()) throw new PosAuthError("wrong_shop");

  return { shop: dest, userId: claims.sub ? String(claims.sub) : null, sessionId: claims.sid || null };
}

module.exports = { verifySessionToken, PosAuthError, LEEWAY_SECONDS };

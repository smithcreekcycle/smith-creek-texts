// Security middleware and helpers shared across server.js.
//
// This file is deliberately boring: every function here does one
// well-understood thing (verify a signature, cap a rate, set a header) so a
// reviewer can audit the whole security posture of the app in one place.

const crypto = require("crypto");
const helmet = require("helmet");
const rateLimit = require("express-rate-limit");
const twilio = require("twilio");

// ---- HTTP security headers -------------------------------------------------
//
// Spelled out rather than left to helmet's defaults, so a reviewer can see the
// whole policy here and a helmet upgrade can't quietly change it.
//
//   scripts   only this app's own files (/static/*.js); no inline script, no eval
//   styles    this app's stylesheet and Google Fonts' CSS; style="" attributes are
//             allowed (the payment pages use them) but <style> blocks are not
//   fonts     Google Fonts' font files
//   images    this app (proxied Twilio media) and data: (the photo preview
//             before upload); media (voicemails) only from this app
//   framing   nobody may frame any page (clickjacking)
//   forms     may only post back to this app
const GOOGLE_FONTS_CSS = "https://fonts.googleapis.com";
const GOOGLE_FONTS_FILES = "https://fonts.gstatic.com";

const CONTENT_SECURITY_POLICY = {
  useDefaults: false,
  directives: {
    defaultSrc: ["'self'"],
    scriptSrc: ["'self'"],
    scriptSrcAttr: ["'none'"],
    styleSrc: ["'self'", GOOGLE_FONTS_CSS],
    styleSrcElem: ["'self'", GOOGLE_FONTS_CSS],
    styleSrcAttr: ["'unsafe-inline'"],
    fontSrc: ["'self'", GOOGLE_FONTS_FILES],
    imgSrc: ["'self'", "data:"],
    mediaSrc: ["'self'"],
    connectSrc: ["'self'"],
    objectSrc: ["'none'"],
    baseUri: ["'none'"],
    formAction: ["'self'"],
    frameAncestors: ["'none'"],
    upgradeInsecureRequests: [],
  },
};

// Browser features this app never uses, switched off so an injected script
// (if one ever got in) couldn't use them either.
const PERMISSIONS_POLICY = [
  "accelerometer=()",
  "camera=()",
  "display-capture=()",
  "geolocation=()",
  "gyroscope=()",
  "microphone=()",
  "payment=()",
  "usb=()",
  "interest-cohort=()",
].join(", ");

function securityHeaders() {
  const base = helmet({
    contentSecurityPolicy: CONTENT_SECURITY_POLICY,
    frameguard: { action: "deny" },
    // One year, the value HSTS preload lists expect. Render serves only HTTPS.
    strictTransportSecurity: { maxAge: 31536000, includeSubDomains: true },
    referrerPolicy: { policy: "no-referrer" },
    crossOriginOpenerPolicy: { policy: "same-origin" },
    crossOriginResourcePolicy: { policy: "same-origin" },
  });
  return function headers(req, res, next) {
    res.setHeader("Permissions-Policy", PERMISSIONS_POLICY);
    base(req, res, next);
  };
}

// Pages and API answers for logged-in staff carry customer names, numbers and
// messages. No browser or proxy cache may keep a copy. Routes that set their
// own Cache-Control afterwards (proxied photos, the public photo URL) win.
function noStore(_req, res, next) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Pragma", "no-cache");
  next();
}

// ---- Rate limiting ----------------------------------------------------------
//
// Defense in depth, not the primary control. The login flow's real
// protection is the single allowed address plus short-lived, single-use,
// 256-bit tokens (see auth.js); these limiters exist to blunt scripted abuse
// and keep one misbehaving client from drowning out logs or the mail
// provider.

// A handful of login attempts per IP every 15 minutes is generous for a
// legitimate user (who needs at most one) and annoying for a script.
const loginRequestLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: "Too many login attempts from this address. Try again in a few minutes.",
});

// Verifying a token is naturally rarer than requesting one, but allow a bit
// more headroom since email prefetching/scanning by some mail clients can
// generate an extra hit or two on the same link.
const loginVerifyLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: "Too many attempts. Try again in a few minutes.",
});

// Staff-only routes still get a light limiter - nobody on the team should
// ever hit this ceiling, but it stops a stuck browser tab or buggy script
// from hammering Stripe/Twilio/Shopify on our behalf.
const staffActionLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: "Too many requests. Please slow down.",
});

// A generous backstop for every other route (including the Twilio/Stripe
// webhooks, which are additionally protected by signature verification
// below). This is about surviving a flood, not distinguishing good traffic
// from bad.
const globalLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 300,
  standardHeaders: true,
  legacyHeaders: false,
});

// ---- Twilio webhook signature verification ---------------------------------
//
// Twilio signs every webhook request with HMAC-SHA1 over the full URL plus
// the sorted POST params, keyed by the account's auth token (see
// https://www.twilio.com/docs/usage/webhooks/webhooks-security). Without
// this check, anyone who finds these URLs could post fake incoming
// messages, fake call recordings, or fake status callbacks. express.raw/
// urlencoded already parsed req.body by the time this runs, which is fine -
// validateRequest wants the parsed params, not the raw bytes.
function requireTwilioSignature(req, res, next) {
  const authToken = process.env.TWILIO_AUTH_TOKEN;
  if (!authToken) {
    // Fail closed: an unconfigured auth token means we cannot verify
    // anything, so treat every request as untrusted rather than accepting
    // it by default.
    console.error("TWILIO_AUTH_TOKEN is not set; rejecting webhook request for safety", {
      path: req.path,
    });
    return res.sendStatus(403);
  }

  const signature = req.headers["x-twilio-signature"];
  const url = `${req.protocol}://${req.get("host")}${req.originalUrl}`;
  const valid = signature && twilio.validateRequest(authToken, signature, url, req.body || {});

  if (!valid) {
    console.warn("Rejected a webhook request with a missing or invalid Twilio signature", {
      path: req.path,
      ip: req.ip,
    });
    return res.sendStatus(403);
  }

  next();
}

// ---- CSRF protection for staff-facing forms --------------------------------
//
// Synchronizer token pattern: each authenticated session gets one random
// token stored server-side (in the session itself, which already lives in
// Postgres via connect-pg-simple). Every staff form embeds it as a hidden
// field; every state-changing staff POST checks it matches before doing
// anything. The session cookie's `sameSite: lax` already blocks most
// cross-site POSTs in modern browsers, but that's a browser behavior we're
// relying on, not a control this app enforces itself - a real token closes
// the gap for older/misconfigured clients and is the standard defense here.
//
// Login/logout aren't included: logging in isn't a session-authenticated
// action yet (there's no token to check against), and the one state change
// a forged logout could cause is forcibly logging the single staff user
// out - mildly annoying, not a security issue - so this focuses on the
// routes that actually move money or change stored data.
function csrfToken(req) {
  if (!req.session.csrfToken) {
    req.session.csrfToken = crypto.randomBytes(32).toString("hex");
  }
  return req.session.csrfToken;
}

function verifyCsrf(req, res, next) {
  const expected = req.session && req.session.csrfToken;
  // Forms send the token as a field; the inbox's own requests send it as
  // a header (and are JSON, which another site can't send without the
  // browser asking this app's permission first).
  const provided = (req.body && req.body._csrf) || (req.headers && req.headers["x-csrf-token"]);
  const valid =
    typeof expected === "string" &&
    typeof provided === "string" &&
    expected.length === provided.length &&
    crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(provided));

  if (!valid) {
    console.warn("Rejected a request with a missing or invalid CSRF token", {
      path: req.path,
      ip: req.ip,
    });
    return res
      .status(403)
      .type("html")
      .send(
        "<!doctype html><title>Forbidden</title><p>Your session may have expired, or this form was submitted from somewhere it shouldn't have been. Go back and try again.</p>",
      );
  }

  next();
}

module.exports = {
  securityHeaders,
  noStore,
  CONTENT_SECURITY_POLICY,
  PERMISSIONS_POLICY,
  loginRequestLimiter,
  loginVerifyLimiter,
  staffActionLimiter,
  globalLimiter,
  requireTwilioSignature,
  csrfToken,
  verifyCsrf,
};

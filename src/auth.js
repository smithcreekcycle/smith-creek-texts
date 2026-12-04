// Staff authentication: who may log in, how, and for how long.
//
//   * One address may log in (ALLOWED_LOGIN_EMAIL, default info@smithcreekcycle.ca).
//   * Login is a single-use emailed link: 256-bit random token, stored only as a
//     SHA-256 hash, valid 15 minutes (db.js).
//   * Login emails are rate limited per IP (security.js) AND for the whole app
//     (here), so nobody can flood the shop's mailbox from many addresses.
//   * A session lasts at most 5 days from the moment of login. Activity does
//     not extend it.
//   * Staff pages and login are limited to IPs in Canada or the US (see
//     requireCanada for exactly what that does and doesn't mean).

const crypto = require("crypto");
const nodemailer = require("nodemailer");
const geoip = require("geoip-lite");
const db = require("./db");

const ALLOWED_LOGIN_EMAIL = String(process.env.ALLOWED_LOGIN_EMAIL || "info@smithcreekcycle.ca")
  .trim()
  .toLowerCase();

const TOKEN_TTL_MINUTES = 15;
const SESSION_MAX_AGE_MS = 5 * 24 * 60 * 60 * 1000;

// Whole-app limits on login emails, whoever asks: at most LOGIN_EMAILS_PER_WINDOW
// in any LOGIN_EMAIL_WINDOW_MINUTES, and never two within
// LOGIN_EMAIL_COOLDOWN_SECONDS. A real person needs one.
const LOGIN_EMAILS_PER_WINDOW = 5;
const LOGIN_EMAIL_WINDOW_MINUTES = 15;
const LOGIN_EMAIL_COOLDOWN_SECONDS = 30;

// The shortest session secret accepted in production (Render generates 256-bit
// values; see render.yaml).
const MIN_SECRET_LENGTH = 32;

// Kill switch in case the geo check ever misfires and locks everyone out
// (geo-IP databases are approximate): GEO_RESTRICT_ENABLED=false in Render.
const GEO_RESTRICT_ENABLED = process.env.GEO_RESTRICT_ENABLED !== "false";
const ALLOWED_COUNTRIES = new Set(["CA", "US"]);

function isProduction() {
  return process.env.NODE_ENV === "production" || process.env.RENDER === "true";
}

function getAppBaseUrl() {
  return String(process.env.APP_BASE_URL || "https://smith-creek-texts.onrender.com").replace(/\/+$/, "");
}

// Signs session cookies. In production a missing or short secret stops the
// app from starting (server.js) rather than signing with something weak; in
// development a random one is used, which logs everyone out on restart.
function getSessionSecret() {
  const secret = process.env.APP_SECRET;
  if (secret && secret.length >= MIN_SECRET_LENGTH) return secret;
  if (isProduction()) {
    throw new Error(`APP_SECRET must be set to at least ${MIN_SECRET_LENGTH} characters in production.`);
  }
  return crypto.randomBytes(32).toString("hex");
}

// An address for the logs that's useful for spotting abuse without recording
// whatever an anonymous visitor typed in full.
function maskEmail(value) {
  const text = String(value || "").slice(0, 254);
  const at = text.lastIndexOf("@");
  if (at < 1) return text ? "(not an address)" : "(blank)";
  return `${text[0]}***${text.slice(at)}`.replace(/[^\x20-\x7e]/g, "?");
}

function getMailer() {
  const host = process.env.SMTP_HOST;
  const port = parseInt(process.env.SMTP_PORT || "587", 10);
  const user = process.env.SMTP_USER;
  const pass = process.env.SMTP_PASS;
  if (!host || !user || !pass) return null;
  const implicitTls = port === 465;
  return nodemailer.createTransport({
    host,
    port,
    secure: implicitTls,
    // On a STARTTLS port, refuse to continue unless the connection is upgraded
    // to TLS. Without this, someone in the middle who strips STARTTLS from the
    // server's greeting would receive the SMTP password in plain text.
    requireTLS: !implicitTls,
    tls: { minVersion: "TLSv1.2", rejectUnauthorized: true, servername: host },
    auth: { user, pass },
    connectionTimeout: 15_000,
    greetingTimeout: 10_000,
    socketTimeout: 20_000,
  });
}

async function sendLoginLink(email, token) {
  const link = `${getAppBaseUrl()}/login/verify?token=${token}`;
  const transporter = getMailer();
  if (!transporter) {
    // The link itself is never logged: anyone with log access could use it.
    throw new Error("Email sending isn't configured. Set SMTP_HOST, SMTP_USER and SMTP_PASS.");
  }
  await transporter.sendMail({
    from: process.env.SMTP_FROM || "Smith Creek Texts <no-reply@smithcreekcycle.ca>",
    to: email,
    subject: "Your Smith Creek Texts login link",
    text: `Click this link to log in (it expires in ${TOKEN_TTL_MINUTES} minutes):\n\n${link}\n\nIf you didn't request this, you can ignore this email.`,
    html: `<p>Click below to log in. This link expires in ${TOKEN_TTL_MINUTES} minutes.</p>
<p><a href="${link}">Log in to Smith Creek Texts</a></p>
<p style="color:#777; font-size: 0.9em;">If you didn't request this, you can ignore this email.</p>`,
  });
}

// Never reveals whether an address is allowed or whether a limit was hit: the
// login page says "check your email" either way.
async function requestLoginLink(rawEmail) {
  const normalized = typeof rawEmail === "string" ? rawEmail.trim().toLowerCase() : "";
  if (normalized !== ALLOWED_LOGIN_EMAIL) {
    console.warn("[login] link requested for a non-allowed address", { attempted: maskEmail(rawEmail) });
    return { sent: false, reason: "not_allowed" };
  }
  const recent = await db.countRecentLoginTokens({
    windowMinutes: LOGIN_EMAIL_WINDOW_MINUTES,
    cooldownSeconds: LOGIN_EMAIL_COOLDOWN_SECONDS,
  });
  if (recent.inCooldown || recent.inWindow >= LOGIN_EMAILS_PER_WINDOW) {
    console.warn("[login] login email not sent: app-wide limit reached", recent);
    return { sent: false, reason: "limited" };
  }
  const token = crypto.randomBytes(32).toString("hex");
  const expiresAt = new Date(Date.now() + TOKEN_TTL_MINUTES * 60 * 1000);
  await db.createLoginToken(token, normalized, expiresAt);
  await sendLoginLink(normalized, token);
  return { sent: true };
}

// Consumes a token (single use). Returns the email on success, null if the
// token is missing, expired, or already used.
async function verifyToken(token) {
  if (typeof token !== "string" || !token) return null;
  return db.consumeLoginToken(token);
}

// Called right after a successful login, on the freshly regenerated session.
function startSession(session, email) {
  session.authedEmail = email;
  session.authedAt = Date.now();
}

// True if this session belongs to a logged-in person and is still inside its
// 5 days. A session from before authedAt existed counts as expired.
function sessionIsValid(session, now = Date.now()) {
  if (!session || typeof session.authedEmail !== "string" || session.authedEmail !== ALLOWED_LOGIN_EMAIL) {
    return false;
  }
  const at = session.authedAt;
  return Number.isFinite(at) && at <= now + 60_000 && now - at < SESSION_MAX_AGE_MS;
}

function wantsJson(req) {
  return req.path.startsWith("/api/");
}

function requireAuth(req, res, next) {
  if (sessionIsValid(req.session)) return next();
  const finish = () =>
    wantsJson(req)
      ? res.status(401).json({ error: "You're logged out. Reload the page to log in again.", code: "logged_out" })
      : res.redirect("/login");
  // An expired session is destroyed outright, not just ignored.
  if (req.session && req.session.authedEmail) return req.session.destroy(() => finish());
  return finish();
}

// Limits staff pages and login to Canada and the US, by the client IP that
// Render's proxy reports (server.js trusts exactly one proxy hop, so a client
// can't choose it with X-Forwarded-For).
//
// What this is and isn't: a filter against drive-by traffic from elsewhere,
// not an authentication control. geoip-lite's offline database can't place
// the shared ranges privacy relays use (iCloud Private Relay, Cloudflare
// WARP), so an address it can't place is allowed rather than locking the
// owner out; the login itself (one address, single-use emailed link) is the
// real control. US addresses are allowed because the owner's devices
// sometimes resolve there.
function requireCanada(req, res, next) {
  if (!GEO_RESTRICT_ENABLED) return next();
  const ip = req.ip;
  const geo = ip ? geoip.lookup(ip) : null;
  const country = geo && geo.country ? geo.country : null;
  if (country === null || ALLOWED_COUNTRIES.has(country)) return next();
  console.warn("[geo] blocked a request from outside Canada/US", { country, path: req.path });
  if (wantsJson(req)) return res.status(403).json({ error: "Not available from your location." });
  return res.status(403).type("html").send(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Access restricted</title></head>
<body style="font-family: sans-serif; max-width: 480px; margin: 60px auto; text-align:center;">
<h1>Access restricted</h1>
<p>This page is only available from Canada or the United States.</p>
</body></html>`);
}

module.exports = {
  ALLOWED_LOGIN_EMAIL,
  TOKEN_TTL_MINUTES,
  SESSION_MAX_AGE_MS,
  LOGIN_EMAILS_PER_WINDOW,
  MIN_SECRET_LENGTH,
  isProduction,
  getAppBaseUrl,
  getSessionSecret,
  getMailer,
  maskEmail,
  requestLoginLink,
  verifyToken,
  startSession,
  sessionIsValid,
  requireAuth,
  requireCanada,
};

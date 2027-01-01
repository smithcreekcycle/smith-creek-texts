// Alerts on the shop's phones: a customer texted, left a voicemail, or paid a
// deposit. Uses the browser's own push service (Google's, on Android), so
// there is no app store, no extra account and nothing to pay for.
//
// What travels: each alert is encrypted for one phone before it leaves this
// server; the push service carries it without being able to read it.
//
// Who gets one: phones that turned alerts on while logged in. When that
// login runs out, the phone still buzzes, but without the customer's name or
// message, until someone logs in on it again. Logging out stops it.
//
// Everything external is passed in, so this can be tested with fakes.

const auth = require("./auth");

const KEYS_SETTING = "push_vapid_keys";
const SEND_TIMEOUT_MS = 10_000;
const MAX_BODY = 180;
// A text that couldn't be delivered to a switched-off phone for half a day
// is old news; the inbox still has it.
const TTL_SECONDS = 12 * 60 * 60;

// The server posts to an address a browser gave it. Only real push services
// are accepted, so that can't be aimed at anything else.
const PUSH_HOSTS = [
  /^fcm\.googleapis\.com$/,
  /^jmt17\.google\.com$/, // the same service for beta and test builds of Chrome
  /^(?:[a-z0-9-]+\.)*push\.services\.mozilla\.com$/,
  /^(?:[a-z0-9-]+\.)*push\.apple\.com$/,
  /^(?:[a-z0-9-]+\.)*notify\.windows\.com$/,
];

function isPushEndpoint(value) {
  if (typeof value !== "string" || value.length > 1000) return false;
  let url;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return (
    url.protocol === "https:" &&
    !url.port &&
    !url.username &&
    !url.password &&
    PUSH_HOSTS.some((h) => h.test(url.hostname))
  );
}

function prettyPhone(e164) {
  const m = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(String(e164 || ""));
  return m ? `${m[1]}-${m[2]}-${m[3]}` : String(e164 || "Unknown number");
}

function shorten(text) {
  const clean = String(text || "")
    .replace(/\s+/g, " ")
    .trim();
  return clean.length > MAX_BODY ? `${clean.slice(0, MAX_BODY - 3)}...` : clean;
}

// Push services want to know who is sending, as an https address. Anything
// else (a local test address) would have every alert refused.
function contactAddress(baseUrl) {
  return /^https:\/\//.test(String(baseUrl || "")) ? baseUrl : "https://text.smithcreekcycle.ca";
}

function createPush({
  db,
  webpush,
  customers,
  subject = contactAddress(auth.getAppBaseUrl()),
  allowedEmails = auth.ALLOWED_LOGIN_EMAILS,
  logger = console,
  now = () => new Date(),
}) {
  let keys = null;
  const seenMessages = new Set();

  // The key pair that identifies this server to the push services. Made once
  // and kept in the database, so nobody has to set anything up.
  async function getKeys() {
    if (keys) return keys;
    const saved = await db.getSetting(KEYS_SETTING);
    const json = saved
      ? saved.value
      : await db.getOrCreateSetting(KEYS_SETTING, JSON.stringify(webpush.generateVAPIDKeys()));
    if (!json) throw new Error("Push keys aren't available");
    keys = JSON.parse(json);
    return keys;
  }

  async function publicKey() {
    return (await getKeys()).publicKey;
  }

  async function sendTo(sub, payload) {
    const { publicKey: pub, privateKey } = await getKeys();
    try {
      await webpush.sendNotification(
        { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
        JSON.stringify(payload),
        {
          vapidDetails: { subject, publicKey: pub, privateKey },
          TTL: TTL_SECONDS,
          urgency: "high",
          timeout: SEND_TIMEOUT_MS,
        },
      );
      await db.markPushSent(sub.endpoint);
      return true;
    } catch (err) {
      // Gone: the app was uninstalled or alerts were turned off on the phone.
      if (err && (err.statusCode === 404 || err.statusCode === 410)) {
        await db.deletePushSubscription(sub.endpoint);
        return false;
      }
      logger.warn("[push] a phone couldn't be reached", {
        status: (err && err.statusCode) || null,
        error: err && err.message,
      });
      return false;
    }
  }

  // Sends one alert to every phone. Never rejects: an alert is never worth
  // failing the thing it's about.
  async function notify({ title, body, url = "/inbox", tag = null }) {
    try {
      const subs = (await db.getPushSubscriptions()).filter((s) =>
        allowedEmails.includes(String(s.email).toLowerCase()),
      );
      const results = await Promise.all(
        subs.map((sub) => {
          const loggedIn = new Date(sub.session_expires_at).getTime() > now().getTime();
          return sendTo(
            sub,
            loggedIn
              ? { title, body: shorten(body), url, tag }
              : { title: "Something new in Texts", body: "Log in to see it.", url: "/inbox", tag: "logged-out" },
          );
        }),
      );
      return results.filter(Boolean).length;
    } catch (err) {
      logger.error("[push] couldn't send alerts", { error: err.message });
      return 0;
    }
  }

  async function nameFor(phone) {
    try {
      const names = await customers.namesForPhones([phone]);
      const found = names.get(phone);
      return (found && found.name) || prettyPhone(phone);
    } catch {
      return prettyPhone(phone);
    }
  }

  async function incomingText({ from, body, numMedia = 0, messageSid }) {
    if (messageSid) {
      // A webhook Twilio delivers twice buzzes once.
      if (seenMessages.has(messageSid)) return 0;
      seenMessages.add(messageSid);
      if (seenMessages.size > 500) seenMessages.delete(seenMessages.values().next().value);
    }
    const pictures = Number(numMedia) > 0;
    return notify({
      title: await nameFor(from),
      body: body ? body : pictures ? "Sent a photo" : "Sent a text",
      url: `/inbox?phone=${encodeURIComponent(from)}`,
      tag: `text:${from}`,
    });
  }

  async function voicemail({ from, seconds }) {
    return notify({
      title: await nameFor(from),
      body: seconds ? `Left a voicemail (${seconds} seconds)` : "Left a voicemail",
      url: `/inbox?phone=${encodeURIComponent(from)}`,
      tag: `text:${from}`,
    });
  }

  async function test(endpoint) {
    const sub = await db.getPushSubscription(endpoint);
    if (!sub) return false;
    return sendTo(sub, {
      title: "Alerts are on",
      body: "This phone will buzz when a customer texts.",
      url: "/inbox",
      tag: "test",
    });
  }

  return { publicKey, notify, incomingText, voicemail, test, nameFor };
}

module.exports = { createPush, isPushEndpoint, prettyPhone };

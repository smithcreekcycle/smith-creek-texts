// Everything the inbox reads from or sends through Twilio. Conversations are
// read live from Twilio's message log rather than copied into our database,
// so Twilio's retention setting stays the one place message text lives.
//
// Every function takes the Twilio client as an argument (see getClient), so
// tests can pass a fake.

const twilio = require("twilio");

const REQUEST_TIMEOUT_MS = 10_000;

// Twilio ids are fixed-format; anything else never reaches a Twilio URL.
const MESSAGE_SID = /^(SM|MM)[0-9a-f]{32}$/;
const MEDIA_SID = /^ME[0-9a-f]{32}$/;

// The most this app will pull into memory from Twilio for one file. MMS
// pictures are at most 5 MB; a 2-minute voicemail is well under this.
const MAX_DOWNLOAD_BYTES = 10 * 1024 * 1024;

// A recording address exactly as Twilio sends it for this account (with the
// ".mp3" this app adds), and nothing else: no "..", no query, no other path.
function recordingUrlPattern(accountSid) {
  return new RegExp(`^https://api\\.twilio\\.com/2010-04-01/Accounts/${accountSid}/Recordings/RE[0-9a-f]{32}\\.mp3$`);
}
const ACCOUNT_SID = /^AC[0-9a-f]{32}$/;

const SHOWN_AUDIO_TYPES = new Set(["audio/mpeg", "audio/mp3"]);

// Reads a fetch response body, refusing anything over `maxBytes` whether or
// not the server announced its size up front.
async function readCapped(res, maxBytes = MAX_DOWNLOAD_BYTES) {
  const announced = Number(res.headers.get("content-length"));
  if (Number.isFinite(announced) && announced > maxBytes) return null;
  if (!res.body || typeof res.body.getReader !== "function") {
    const whole = Buffer.from(await res.arrayBuffer());
    return whole.length > maxBytes ? null : whole;
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks, total);
}

function basicAuth() {
  const sid = process.env.TWILIO_ACCOUNT_SID;
  return `Basic ${Buffer.from(`${sid}:${process.env.TWILIO_AUTH_TOKEN}`).toString("base64")}`;
}

// Only pictures are shown in the inbox, and only these kinds (what phones
// actually send). Anything else is listed as an attachment, not displayed.
const SHOWN_MEDIA_TYPES = new Set(["image/jpeg", "image/png", "image/gif", "image/webp", "image/heic"]);

function getClient() {
  const sid = process.env.TWILIO_ACCOUNT_SID;
  const token = process.env.TWILIO_AUTH_TOKEN;
  if (!sid || !token) return null;
  return twilio(sid, token, { timeout: REQUEST_TIMEOUT_MS });
}

function shopNumber() {
  return process.env.TWILIO_PHONE_NUMBER || null;
}

// The few fields the inbox uses, in one shape whatever direction the text
// went. `at` is when it was sent, or created if it hasn't gone out yet.
function simplify(m, ourNumber) {
  const inbound = m.direction === "inbound";
  const at = m.dateSent || m.dateCreated;
  return {
    sid: m.sid,
    inbound,
    other: inbound ? m.from : m.to,
    body: m.body || "",
    status: m.status,
    errorCode: m.errorCode || null,
    at: at ? new Date(at).toISOString() : null,
    numMedia: parseInt(m.numMedia || "0", 10) || 0,
    ours: inbound ? m.to === ourNumber : m.from === ourNumber,
  };
}

// The most recent texts to and from the shop number, newest first.
async function listRecent(client, { limit = 400 } = {}) {
  const ourNumber = shopNumber();
  if (!client || !ourNumber) return [];
  const [inbound, outbound] = await Promise.all([
    client.messages.list({ to: ourNumber, limit }),
    client.messages.list({ from: ourNumber, limit }),
  ]);
  return [...inbound, ...outbound]
    .map((m) => simplify(m, ourNumber))
    .filter((m) => m.at)
    .sort((a, b) => (a.at < b.at ? 1 : -1));
}

// Every text between the shop and one number, oldest first.
async function listThread(client, phone, { limit = 300 } = {}) {
  const ourNumber = shopNumber();
  if (!client || !ourNumber) return [];
  const [inbound, outbound] = await Promise.all([
    client.messages.list({ from: phone, to: ourNumber, limit }),
    client.messages.list({ from: ourNumber, to: phone, limit }),
  ]);
  return [...inbound, ...outbound]
    .map((m) => simplify(m, ourNumber))
    .filter((m) => m.at)
    .sort((a, b) => (a.at < b.at ? -1 : 1));
}

// The attachments on one text.
async function listMedia(client, messageSid) {
  if (!client || !MESSAGE_SID.test(messageSid)) return [];
  const media = await client.messages(messageSid).media.list({ limit: 10 });
  return media.map((item) => ({
    sid: item.sid,
    contentType: item.contentType,
    shown: SHOWN_MEDIA_TYPES.has(String(item.contentType || "").toLowerCase()),
  }));
}

// Fetches a picture's bytes from Twilio (which needs the account's
// credentials, so the browser can't load it directly). Resolves to
// { contentType, body } or null.
async function fetchMedia(client, messageSid, mediaSid) {
  if (!client || !MESSAGE_SID.test(messageSid) || !MEDIA_SID.test(mediaSid)) return null;
  // Confirm the text belongs to the shop number before handing over its
  // picture.
  const ourNumber = shopNumber();
  const message = await client.messages(messageSid).fetch();
  if (message.to !== ourNumber && message.from !== ourNumber) return null;

  const sid = process.env.TWILIO_ACCOUNT_SID;
  if (!ACCOUNT_SID.test(String(sid || ""))) return null;
  const res = await fetch(
    `https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages/${messageSid}/Media/${mediaSid}`,
    {
      headers: { Authorization: basicAuth() },
      // Twilio answers with a redirect to short-lived storage; Node drops the
      // Authorization header when it follows a redirect to another host.
      redirect: "follow",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    },
  );
  if (!res.ok) return null;
  const contentType = String(res.headers.get("content-type") || "")
    .split(";")[0]
    .trim()
    .toLowerCase();
  if (!SHOWN_MEDIA_TYPES.has(contentType)) return null;
  const body = await readCapped(res);
  return body ? { contentType, body } : null;
}

// A voicemail recording, fetched with the account's credentials. Only ever
// one of this account's own recording addresses (see recordingUrlPattern).
async function fetchRecording(recordingUrl) {
  const sid = process.env.TWILIO_ACCOUNT_SID;
  if (!ACCOUNT_SID.test(String(sid || "")) || typeof recordingUrl !== "string") return null;
  if (!recordingUrlPattern(sid).test(recordingUrl)) return null;
  const res = await fetch(recordingUrl, {
    headers: { Authorization: basicAuth() },
    redirect: "follow",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!res.ok) return null;
  const contentType = String(res.headers.get("content-type") || "")
    .split(";")[0]
    .trim()
    .toLowerCase();
  if (!SHOWN_AUDIO_TYPES.has(contentType)) return null;
  const body = await readCapped(res);
  return body ? { contentType: "audio/mpeg", body } : null;
}

// Sends a text from the shop number. Resolves to the simplified message.
async function send(client, { to, body, mediaUrls = [], statusCallback }) {
  const from = shopNumber();
  if (!client || !from) {
    const err = new Error("Texting isn't set up (Twilio account or shop number missing).");
    err.expose = true;
    throw err;
  }
  const params = { to, from, body };
  if (mediaUrls.length > 0) params.mediaUrl = mediaUrls;
  if (statusCallback) params.statusCallback = statusCallback;
  const message = await client.messages.create(params);
  return simplify(message, from);
}

// Where the shop number sends incoming texts. Resolves to
//   { found, numberSid, smsUrl, service: { sid, name, inboundUrl, usesNumberWebhook, numberCount } | null }
async function getInboundRouting(client) {
  const ourNumber = shopNumber();
  if (!client || !ourNumber) return { found: false };
  const numbers = await client.incomingPhoneNumbers.list({ phoneNumber: ourNumber, limit: 5 });
  const number = numbers.find((n) => n.phoneNumber === ourNumber);
  if (!number) return { found: false };

  // A number inside a Messaging Service follows the service's incoming
  // setting unless the service is told to defer to each number's own.
  let service = null;
  const services = await client.messaging.v1.services.list({ limit: 20 });
  for (const svc of services) {
    const members = await client.messaging.v1.services(svc.sid).phoneNumbers.list({ limit: 50 });
    if (members.some((m) => m.phoneNumber === ourNumber)) {
      service = {
        sid: svc.sid,
        name: svc.friendlyName,
        inboundUrl: svc.inboundRequestUrl || null,
        usesNumberWebhook: Boolean(svc.useInboundWebhookOnNumber),
        numberCount: members.length,
      };
      break;
    }
  }
  return { found: true, numberSid: number.sid, smsUrl: number.smsUrl || null, service };
}

// Points the shop number's incoming texts at this app. If the number sits
// in a Messaging Service that overrides it, the service is switched to
// defer to the number - but only when the shop number is the service's
// only number, so no other number's routing changes behind anyone's back.
async function routeInboundHere(client, { smsUrl }) {
  const routing = await getInboundRouting(client);
  if (!routing.found) return { ok: false, reason: "number_not_found" };
  if (routing.service && !routing.service.usesNumberWebhook) {
    if (routing.service.numberCount > 1) return { ok: false, reason: "shared_service", routing };
    await client.messaging.v1.services(routing.service.sid).update({ useInboundWebhookOnNumber: true });
  }
  await client.incomingPhoneNumbers(routing.numberSid).update({ smsUrl, smsMethod: "POST" });
  return { ok: true, previousSmsUrl: routing.smsUrl };
}

module.exports = {
  getClient,
  shopNumber,
  simplify,
  listRecent,
  listThread,
  listMedia,
  fetchMedia,
  fetchRecording,
  send,
  getInboundRouting,
  routeInboundHere,
  readCapped,
  recordingUrlPattern,
  MESSAGE_SID,
  MEDIA_SID,
  ACCOUNT_SID,
  MAX_DOWNLOAD_BYTES,
};

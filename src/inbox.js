// The inbox: conversations with customers, built live from Twilio's message
// log plus what this app knows that Twilio doesn't (read state, who owns a
// conversation, team notes, texts waiting to be sent later). Every decision
// about what may be sent, to whom, lives here; routes only translate HTTP.
//
// Everything external is passed in, so the rules can be tested with fakes.

const crypto = require("crypto");
const { normalizePhone } = require("./phone");

// Keywords carriers and Twilio treat as "stop texting me" / "start again".
// Twilio enforces these itself (a send to an opted-out number fails with
// error 21610); the inbox reads them so staff see it before trying.
const STOP_WORDS = new Set(["STOP", "STOPALL", "UNSUBSCRIBE", "CANCEL", "END", "QUIT", "OPTOUT", "REVOKE"]);
const START_WORDS = new Set(["START", "UNSTOP", "YES"]);
const TWILIO_OPTED_OUT = 21610;

// The first text after consent is recorded, word for word as Twilio was
// told (see the staff process doc in the project).
const CONSENT_CONFIRMATION =
  "Smith Creek Cycle: You're signed up for service & order update texts. 2-4 msgs per service or order. Msg & data rates may apply. Reply HELP for help, STOP to opt out.";

const CONSENT_METHODS = { in_store: "in store", phone: "by phone" };

const MAX_BODY = 1600;
const LIST_CACHE_MS = 15_000;
const THREAD_CACHE_MS = 10_000;
const PANEL_CACHE_MS = 60_000;
const SCHEDULE_MAX_DAYS = 30;
// A scheduled text more than this late is not sent (the app was asleep).
const SCHEDULE_LATE_MINUTES = 30;

class InboxError extends Error {
  constructor(message, code) {
    super(message);
    this.name = "InboxError";
    this.code = code;
    this.expose = true;
  }
}

function keyword(body) {
  return String(body || "")
    .trim()
    .toUpperCase()
    .replace(/[^A-Z]/g, "");
}

// Whether a number has opted out, from the texts themselves: the latest
// STOP-type or START-type keyword wins, and a send Twilio refused as
// opted-out counts as a STOP.
function optOutState(messages) {
  let optedOut = false;
  for (const m of messages) {
    if (m.inbound) {
      const word = keyword(m.body);
      if (STOP_WORDS.has(word)) optedOut = true;
      else if (optedOut && START_WORDS.has(word)) optedOut = false;
    } else if (m.errorCode === TWILIO_OPTED_OUT) {
      optedOut = true;
    }
  }
  return optedOut;
}

// Pure. Turns the recent message log (newest first) plus voicemails into
// one row per phone number.
function groupConversations(recent, voicemails) {
  const byPhone = new Map();
  const row = (phone) => {
    if (!byPhone.has(phone)) {
      byPhone.set(phone, { phone, messages: [], lastInboundAt: null, lastAt: null, last: null });
    }
    return byPhone.get(phone);
  };
  for (const m of recent) {
    if (!m.ours || !m.other) continue;
    const r = row(m.other);
    r.messages.push(m);
    if (!r.lastAt || m.at > r.lastAt) {
      r.lastAt = m.at;
      r.last = { kind: "text", inbound: m.inbound, body: m.body, numMedia: m.numMedia, sid: m.sid, status: m.status };
    }
    if (m.inbound && (!r.lastInboundAt || m.at > r.lastInboundAt)) r.lastInboundAt = m.at;
  }
  for (const v of voicemails) {
    const at = new Date(v.last_at).toISOString();
    const r = row(v.from_number);
    if (!r.lastAt || at > r.lastAt) {
      r.lastAt = at;
      r.last = { kind: "voicemail", inbound: true, body: "", numMedia: 0 };
    }
    if (!r.lastInboundAt || at > r.lastInboundAt) r.lastInboundAt = at;
  }
  return [...byPhone.values()].map((r) => ({
    ...r,
    // Oldest first, for the opt-out reading.
    optedOut: optOutState([...r.messages].reverse()),
    inboundCount: r.messages.filter((m) => m.inbound).length,
  }));
}

function createInbox({
  db,
  twilioMessages,
  client,
  customers,
  deposits = null,
  baseUrl,
  logger = console,
  now = () => new Date(),
}) {
  let listCache = null; // { at, recent }
  const threadCache = new Map(); // phone -> { at, messages }
  const panelCache = new Map(); // phone -> { at, value }
  const mediaCache = new Map(); // message sid -> media list (never changes)

  const statusCallback = baseUrl ? `${baseUrl}/webhooks/twilio-status` : undefined;

  function invalidate(phone) {
    listCache = null;
    if (phone) threadCache.delete(phone);
    else threadCache.clear();
  }

  async function recentMessages() {
    const t = now().getTime();
    if (listCache && t - listCache.at < LIST_CACHE_MS) return listCache.recent;
    const recent = await twilioMessages.listRecent(client);
    listCache = { at: t, recent };
    return recent;
  }

  async function threadMessages(phone) {
    const t = now().getTime();
    const cached = threadCache.get(phone);
    if (cached && t - cached.at < THREAD_CACHE_MS) return cached.messages;
    const messages = await twilioMessages.listThread(client, phone);
    threadCache.set(phone, { at: t, messages });
    return messages;
  }

  function requirePhone(raw) {
    const phone = normalizePhone(raw);
    if (!phone) throw new InboxError("That isn't a phone number this app can text.", "bad_phone");
    return phone;
  }

  // ---- Reading ----

  async function listConversations({ filter = "all", search = "", staffName = null } = {}) {
    const [recent, voicemails] = await Promise.all([recentMessages(), db.getRecentVoicemailNumbers()]);
    const rows = groupConversations(recent, voicemails);
    const states = await db.getThreadStates(rows.map((r) => r.phone));

    let conversations = rows.map((r) => {
      const state = states.get(r.phone) || {};
      const resolvedAt = state.resolved_at ? new Date(state.resolved_at).toISOString() : null;
      const readAt = state.last_read_at ? new Date(state.last_read_at).toISOString() : null;
      // A conversation staff were asked to follow up on (a feedback score
      // under 10) stays open until someone marks it done, even though the
      // last text in it is ours.
      const followupAt = state.followup_at ? new Date(state.followup_at).toISOString() : null;
      const followup = Boolean(followupAt && !r.optedOut && (!resolvedAt || resolvedAt < followupAt));
      const needsReply =
        followup ||
        Boolean(r.last && r.last.inbound && !r.optedOut && (!resolvedAt || resolvedAt < r.lastInboundAt));
      return {
        phone: r.phone,
        lastAt: r.lastAt,
        last: r.last,
        needsReply,
        flag: followup ? state.followup_label || "Follow up" : null,
        unread: Boolean(r.lastInboundAt && (!readAt || readAt < r.lastInboundAt)),
        optedOut: r.optedOut,
        assignedTo: state.assigned_to || null,
      };
    });
    conversations.sort((a, b) => (a.lastAt < b.lastAt ? 1 : -1));

    const counts = {
      all: conversations.length,
      needsReply: conversations.filter((c) => c.needsReply).length,
      unread: conversations.filter((c) => c.unread).length,
      mine: staffName ? conversations.filter((c) => c.assignedTo === staffName).length : 0,
    };

    if (filter === "needs_reply") conversations = conversations.filter((c) => c.needsReply);
    else if (filter === "unread") conversations = conversations.filter((c) => c.unread);
    else if (filter === "mine") conversations = conversations.filter((c) => staffName && c.assignedTo === staffName);

    // Names for what will actually be shown, then search.
    const shown = conversations.slice(0, 150);
    const names = await customers.namesForPhones(shown.map((c) => c.phone));
    for (const c of shown) {
      const n = names.get(c.phone);
      c.name = n ? n.name : null;
    }
    const q = String(search || "")
      .trim()
      .toLowerCase();
    let result = shown;
    if (q) {
      const digits = q.replace(/\D/g, "");
      result = shown.filter(
        (c) => (c.name && c.name.toLowerCase().includes(q)) || (digits.length >= 3 && c.phone.includes(digits)),
      );
    }
    return { conversations: result.slice(0, 100), counts };
  }

  async function panelFor(phone) {
    const t = now().getTime();
    const cached = panelCache.get(phone);
    if (cached && t - cached.at < PANEL_CACHE_MS) return cached.value;
    let value;
    try {
      value = await customers.customerPanel(phone);
    } catch (err) {
      logger.warn("[inbox] customer panel lookup failed", { error: err.message });
      return { error: true };
    }
    panelCache.set(phone, { at: t, value });
    return value;
  }

  async function mediaFor(message) {
    if (!message.numMedia) return [];
    if (mediaCache.has(message.sid)) return mediaCache.get(message.sid);
    let media = [];
    try {
      media = await twilioMessages.listMedia(client, message.sid);
      mediaCache.set(message.sid, media);
    } catch (err) {
      logger.warn("[inbox] couldn't list a text's pictures", { error: err.message });
    }
    return media;
  }

  async function getThread(rawPhone) {
    const phone = requirePhone(rawPhone);
    const [messages, voicemails, notes, scheduled, states, consent, panel] = await Promise.all([
      threadMessages(phone),
      db.getVoicemailsFor(phone),
      db.getTeamNotes(phone),
      db.getScheduledFor(phone),
      db.getThreadStates([phone]),
      db.getConsent(phone),
      panelFor(phone),
    ]);
    const meta = await db.getMessageMeta(messages.filter((m) => !m.inbound).map((m) => m.sid));
    const media = await Promise.all(messages.map((m) => mediaFor(m)));

    const items = [
      ...messages.map((m, i) => {
        const info = meta.get(m.sid);
        return {
          type: "text",
          sid: m.sid,
          at: m.at,
          inbound: m.inbound,
          body: m.body,
          status: m.status,
          errorCode: m.errorCode,
          media: media[i].map((x) => ({ sid: x.sid, shown: x.shown })),
          // Outbound texts this app didn't send came from another system on
          // the same Twilio number (Hubtiger, most likely).
          from: m.inbound ? null : info ? info.staff_name : null,
          kind: m.inbound ? "customer" : info ? info.kind : "other_system",
        };
      }),
      ...voicemails.map((v) => ({
        type: "voicemail",
        id: v.call_sid,
        at: new Date(v.received_at).toISOString(),
        seconds: v.duration_seconds,
        hasRecording: v.has_recording,
      })),
      ...notes.map((n) => ({
        type: "note",
        id: n.id,
        at: new Date(n.created_at).toISOString(),
        from: n.staff_name,
        body: n.body,
      })),
    ].sort((a, b) => (a.at < b.at ? -1 : 1));

    const state = states.get(phone) || {};
    const shopifyConsent = panel && !panel.error ? panel.consent : null;
    const followupAt = state.followup_at ? new Date(state.followup_at) : null;
    const followupOpen = Boolean(followupAt && (!state.resolved_at || new Date(state.resolved_at) < followupAt));
    return {
      phone,
      followup: followupOpen ? { label: state.followup_label || "Follow up", at: followupAt.toISOString() } : null,
      items,
      scheduled: scheduled.map((s) => ({
        id: s.id,
        body: s.body,
        from: s.staff_name,
        sendAt: new Date(s.send_at).toISOString(),
        status: s.status,
      })),
      optedOut: optOutState(messages),
      hasHistory: messages.length > 0 || voicemails.length > 0,
      assignedTo: state.assigned_to || null,
      consent: {
        shopify: shopifyConsent,
        app: consent
          ? { method: consent.method, by: consent.staff_name, at: new Date(consent.recorded_at).toISOString() }
          : null,
      },
      customer: panel,
    };
  }

  // ---- Sending ----

  // Shared checks for anything that will text a number. Returns the
  // thread (so callers don't fetch it twice).
  async function checkCanText(phone, { consentMethod, staffName }) {
    const thread = await getThread(phone);
    if (thread.optedOut) {
      throw new InboxError(
        "This customer texted STOP. They have to text START before the shop can text them again.",
        "opted_out",
      );
    }
    const consented =
      thread.hasHistory || thread.consent.app || (thread.consent.shopify && thread.consent.shopify.agreed);
    if (!consented) {
      if (!Object.prototype.hasOwnProperty.call(CONSENT_METHODS, consentMethod || "")) {
        throw new InboxError(
          "This number has never texted the shop and has no consent on record. Ask the customer first, then tick the consent box.",
          "needs_consent",
        );
      }
      if (thread.consent.shopify && thread.consent.shopify.agreed === false) {
        throw new InboxError("The Shopify customer note says this customer said NO to texts.", "said_no");
      }
      await db.recordConsent({ phone, method: consentMethod, staffName });
      // First text after consent: the confirmation, exactly as Twilio was told.
      const confirmation = await twilioMessages.send(client, { to: phone, body: CONSENT_CONFIRMATION, statusCallback });
      await db.recordMessageMeta({ messageSid: confirmation.sid, phone, staffName, kind: "consent_confirmation" });
    }
    return thread;
  }

  function cleanBody(body) {
    const text = String(body == null ? "" : body)
      .replace(/\r\n/g, "\n")
      .trim();
    if (text.length > MAX_BODY) throw new InboxError(`Texts can be at most ${MAX_BODY} characters.`, "too_long");
    return text;
  }

  async function mediaUrlsFor(mediaToken) {
    if (!mediaToken) return [];
    if (!/^[0-9a-f]{64}$/.test(mediaToken)) throw new InboxError("That photo upload isn't valid.", "bad_media");
    const upload = await db.getMediaUpload(mediaToken);
    if (!upload) throw new InboxError("That photo has expired. Attach it again.", "bad_media");
    return [`${baseUrl}/m/${mediaToken}`];
  }

  // What a text sent through sendText may be recorded as.
  const SEND_KINDS = new Set(["staff", "receipt"]);

  async function sendText({
    phone: rawPhone,
    body,
    mediaToken = null,
    staffName,
    consentMethod = null,
    kind = "staff",
  }) {
    const phone = requirePhone(rawPhone);
    const text = cleanBody(body);
    const mediaUrls = await mediaUrlsFor(mediaToken);
    if (!text && mediaUrls.length === 0) throw new InboxError("Type a message or attach a photo.", "empty");
    await checkCanText(phone, { consentMethod, staffName });

    let sent;
    try {
      sent = await twilioMessages.send(client, { to: phone, body: text, mediaUrls, statusCallback });
    } catch (err) {
      invalidate(phone);
      logger.error("[inbox] send failed", { code: err.code || null, status: err.status || null });
      if (err.code === TWILIO_OPTED_OUT) {
        throw new InboxError("This customer has opted out (texted STOP). Twilio blocked the text.", "opted_out");
      }
      throw new InboxError(
        `Twilio didn't accept the text${err.code ? ` (error ${err.code})` : ""}. Nothing was sent.`,
        "twilio_refused",
      );
    }
    await db.recordMessageMeta({ messageSid: sent.sid, phone, staffName, kind: SEND_KINDS.has(kind) ? kind : "staff" });
    invalidate(phone);
    return { sid: sent.sid };
  }

  async function scheduleText({ phone: rawPhone, body, mediaToken = null, staffName, sendAt, consentMethod = null }) {
    const phone = requirePhone(rawPhone);
    const text = cleanBody(body);
    if (!text && !mediaToken) throw new InboxError("Type a message or attach a photo.", "empty");
    await mediaUrlsFor(mediaToken);
    const when = new Date(sendAt);
    const t = now().getTime();
    if (Number.isNaN(when.getTime()) || when.getTime() < t + 60_000) {
      throw new InboxError("Pick a time at least a minute from now.", "bad_time");
    }
    if (when.getTime() > t + SCHEDULE_MAX_DAYS * 86_400_000) {
      throw new InboxError(`Texts can be scheduled up to ${SCHEDULE_MAX_DAYS} days ahead.`, "bad_time");
    }
    await checkCanText(phone, { consentMethod, staffName });
    const row = await db.scheduleText({ phone, body: text, mediaToken, staffName, sendAt: when });
    invalidate(phone);
    return row;
  }

  async function cancelScheduled({ phone: rawPhone, id }) {
    const phone = requirePhone(rawPhone);
    if (!Number.isSafeInteger(id) || id <= 0) throw new InboxError("Unknown scheduled text.", "bad_id");
    const ok = await db.cancelScheduled(id, phone);
    if (!ok) throw new InboxError("That text already went out or was cancelled.", "not_pending");
    invalidate(phone);
  }

  // Sends whatever is due. Called on a timer; never throws.
  async function runScheduled() {
    let due = [];
    try {
      due = await db.claimDueScheduledTexts({ lateMinutes: SCHEDULE_LATE_MINUTES });
    } catch (err) {
      logger.error("[inbox] couldn't read scheduled texts", err.message);
      return { sent: 0, failed: 0 };
    }
    let sent = 0;
    let failed = 0;
    for (const row of due) {
      try {
        const thread = await getThread(row.phone);
        if (thread.optedOut) throw new Error("Customer opted out before it was due");
        const mediaUrls = row.media_token ? [`${baseUrl}/m/${row.media_token}`] : [];
        const message = await twilioMessages.send(client, { to: row.phone, body: row.body, mediaUrls, statusCallback });
        await db.recordMessageMeta({
          messageSid: message.sid,
          phone: row.phone,
          staffName: row.staff_name,
          kind: "scheduled",
        });
        await db.finishScheduledText(row.id, { messageSid: message.sid });
        sent += 1;
      } catch (err) {
        await db
          .finishScheduledText(row.id, { error: err.code ? `Twilio error ${err.code}` : err.message })
          .catch(() => {});
        failed += 1;
      }
      invalidate(row.phone);
    }
    return { sent, failed };
  }

  // A payment link texted from a conversation, through the deposits flow
  // (which creates the invoice and the deposit record).
  async function sendPayLink({ phone: rawPhone, amountCents, note, staffName, allowDuplicate = false }) {
    if (!deposits) throw new InboxError("Payment links aren't set up.", "no_payments");
    const phone = requirePhone(rawPhone);
    await checkCanText(phone, { consentMethod: null, staffName });
    const result = await deposits.sendPaymentLink({ phone, amountCents, note, allowDuplicate });
    if (result.messageSid)
      await db.recordMessageMeta({ messageSid: result.messageSid, phone, staffName, kind: "pay_link" });
    invalidate(phone);
    return result;
  }

  // ---- Housekeeping on a conversation ----

  async function addNote({ phone: rawPhone, body, staffName }) {
    const phone = requirePhone(rawPhone);
    const text = String(body || "").trim();
    if (!text) throw new InboxError("Type a note.", "empty");
    if (text.length > 2000) throw new InboxError("Notes can be at most 2000 characters.", "too_long");
    const note = await db.addTeamNote({ phone, staffName, body: text });
    invalidate(phone);
    return note;
  }

  async function markRead(rawPhone) {
    await db.markThreadRead(requirePhone(rawPhone));
  }

  async function markDone(rawPhone) {
    const phone = requirePhone(rawPhone);
    await db.markResolved(phone);
    invalidate(phone);
  }

  async function reopen(rawPhone) {
    const phone = requirePhone(rawPhone);
    await db.reopenThread(phone);
    invalidate(phone);
  }

  async function assign({ phone: rawPhone, staffName }) {
    const phone = requirePhone(rawPhone);
    if (staffName) {
      const staff = await db.getStaffMembers();
      if (!staff.some((s) => s.name === staffName)) throw new InboxError("Unknown team member.", "bad_staff");
    }
    await db.assignThread(phone, staffName || null);
    invalidate(phone);
  }

  // Stores a photo for sending. Twilio fetches it from /m/<token>.
  async function savePhoto({ contentType, bytes }) {
    const allowed = {
      "image/jpeg": [0xff, 0xd8, 0xff],
      "image/png": [0x89, 0x50, 0x4e, 0x47],
      "image/gif": [0x47, 0x49, 0x46],
    };
    const magic = allowed[contentType];
    // The declared type has to match what the bytes actually are.
    if (!magic || !Buffer.isBuffer(bytes) || bytes.length < 8 || !magic.every((b, i) => bytes[i] === b)) {
      throw new InboxError("Attach a JPEG, PNG or GIF photo.", "bad_media");
    }
    if (bytes.length > 4.5 * 1024 * 1024) throw new InboxError("Photos can be at most 4.5 MB.", "too_big");
    const token = crypto.randomBytes(32).toString("hex");
    await db.saveMediaUpload({ token, contentType, bytes, expiresAt: new Date(now().getTime() + 7 * 86_400_000) });
    return { token };
  }

  return {
    invalidate,
    listConversations,
    getThread,
    sendText,
    scheduleText,
    cancelScheduled,
    runScheduled,
    sendPayLink,
    addNote,
    markRead,
    markDone,
    reopen,
    assign,
    savePhoto,
  };
}

module.exports = {
  createInbox,
  groupConversations,
  optOutState,
  InboxError,
  CONSENT_CONFIRMATION,
  CONSENT_METHODS,
  MAX_BODY,
};

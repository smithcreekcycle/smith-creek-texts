// The purchase feedback loop.
//
// Two automations that share everything but their timing and their switch:
//
//   In store (the till, and quotes paid as draft orders): asked the day
//     after the order is handed over.
//   Online (the website): asked 21 days after the purchase, and never
//     before the order has had a week to arrive.
//
//   A customer's order over $300 is paid and handed over or shipped
//     -> when its automation says so, they get one text asking how happy
//        they were, 1 to 10
//     -> they reply 10: they're thanked and asked for a Google review
//     -> they reply 1 to 9: they're asked what would have made it a 10,
//        and the conversation is flagged in the inbox for staff to follow up
//
// Texting someone who didn't expect it costs more than a missed survey, so
// every rule here leans toward not sending:
//
//   - Each automation is off until someone switches it on (Automatic texts
//     page), and only orders completed after that moment count. Turning
//     one on never reaches back into old orders.
//   - Only customers with a text opt-in on record (the staff process: a
//     "SMS consent: YES" note in Shopify, or consent recorded in this app).
//     A number that only texted the shop first does not count.
//   - Never to a number that replied STOP or whose note says NO.
//   - One survey per customer per cooldown period, and a daily ceiling on
//     how many go out, so no import, bug or replayed webhook can text a
//     crowd.
//   - Imported sales history, test orders, deposits and anything cancelled
//     or refunded below the threshold are left alone.
//   - A text that may or may not have gone out is never sent again.
//
// Webhooks are only a hint to look at an order. Every decision is made on
// the order as Shopify reports it at that moment.
//
// Everything external is passed in, so the rules can be tested with fakes.

const { normalizePhone, maskPhone } = require("./phone");
const { formatDollars } = require("./money");

// The first version had one switch for everything. It is still read, as
// the answer for an automation whose own switch has never been touched.
const SETTING_ENABLED_LEGACY = "feedback_enabled";
const SETTING_ENABLED = { instore: "feedback_enabled_instore", online: "feedback_enabled_online" };
const CHANNELS = ["instore", "online"];
const SETTING_REVIEW_ASK = "feedback_review_ask";
const REVIEW_ASK_MODES = ["tens", "everyone"];

// Smith Creek Cycle's Google Business Profile ("write a review" link).
const DEFAULT_REVIEW_URL = "https://search.google.com/local/writereview?placeid=ChIJ_b2WkOZ1glQRycUJ8ndpYCs";

const STOP_WORDS = new Set(["STOP", "STOPALL", "UNSUBSCRIBE", "CANCEL", "END", "QUIT", "OPTOUT", "REVOKE"]);

function intFromEnv(name, fallback, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n >= min && n <= max ? n : fallback;
}

function listFromEnv(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  return raw
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

function httpsUrlFromEnv(name, fallback) {
  const raw = String(process.env[name] || "").trim();
  return /^https:\/\/[^\s]+$/.test(raw) ? raw : fallback;
}

// Read once at startup. Everything has a default; the environment only
// overrides.
function loadConfig() {
  return {
    // Strictly more than this, on what the customer actually ended up paying.
    minTotalCents: intFromEnv("FEEDBACK_MIN_TOTAL_CENTS", 30000, { min: 100 }),
    // How long after an order is handed over to ask...
    pickupDelayHours: intFromEnv("FEEDBACK_DELAY_HOURS_PICKUP", 24, { max: 24 * 30 }),
    // ...or after it ships, so it has arrived before anyone is asked.
    shippedDelayHours: intFromEnv("FEEDBACK_DELAY_HOURS_SHIPPED", 24 * 7, { max: 24 * 30 }),
    // Online orders: this long after the purchase itself.
    onlineDelayDays: intFromEnv("FEEDBACK_DELAY_DAYS_ONLINE", 21, { max: 120 }),
    // Which automation an order belongs to, by where it was placed.
    onlineSources: listFromEnv("FEEDBACK_ONLINE_SOURCES", ["web"]),
    // Texts only go out between these hours, shop time. The server's copy
    // of the time zone database decides what "shop time" is; one that
    // predates B.C. dropping the November clock change runs an hour late
    // in winter, which is harmless here.
    sendFromHour: intFromEnv("FEEDBACK_SEND_FROM_HOUR", 10, { max: 23 }),
    sendUntilHour: intFromEnv("FEEDBACK_SEND_UNTIL_HOUR", 18, { min: 1, max: 24 }),
    timeZone: process.env.FEEDBACK_TIME_ZONE || "America/Vancouver",
    cooldownDays: intFromEnv("FEEDBACK_COOLDOWN_DAYS", 90, { max: 3650 }),
    dailyCap: intFromEnv("FEEDBACK_DAILY_CAP", 25, { max: 500 }),
    replyWindowDays: intFromEnv("FEEDBACK_REPLY_WINDOW_DAYS", 7, { min: 1, max: 60 }),
    // A due text this late is dropped rather than sent, and an order whose
    // text would already be this late is never queued.
    lateDays: intFromEnv("FEEDBACK_LATE_DAYS", 5, { min: 1, max: 60 }),
    // Where the order was placed: the till, the website, a quote paid as a
    // draft order. Anything created by another app (imports, returns apps)
    // is not a purchase to ask about.
    sources: listFromEnv("FEEDBACK_SOURCES", ["pos", "web", "shopify_draft_order"]),
    excludeTags: listFromEnv("FEEDBACK_EXCLUDE_TAGS", ["lightspeed-import", "lightspeed-manual-entry"]),
    depositSku: String(process.env.DEPOSIT_SKU || "DEPOSIT")
      .trim()
      .toUpperCase(),
    reviewUrl: httpsUrlFromEnv("GOOGLE_REVIEW_URL", DEFAULT_REVIEW_URL),
  };
}

// ---- Pure rules ----------------------------------------------------------------

// Which automation an order belongs to: "online" for the website,
// "instore" for everything else this loop accepts, null for a source it
// doesn't.
function channelOf(source, config) {
  const s = String(source || "").toLowerCase();
  if (!s || !config.sources.includes(s)) return null;
  return config.onlineSources.includes(s) ? "online" : "instore";
}

// Is this an order whose buyer should be asked? Says nothing about the
// customer's consent - that is checked when the text is about to go out -
// or about whether it's too late to ask, which depends on when the text
// would be due (see considerOrder).
//
// Returns one of
//   { decision: "no", reason }            never ask about this order
//   { decision: "wait", reason }          not yet; look again when it changes
//   { decision: "skip", reason }          a real purchase we can't text about (worth counting)
//   { decision: "ask", completedAt }      queue it
function assessOrder(order, config, { enabledAt }) {
  if (!order) return { decision: "no", reason: "not_found" };
  if (order.test) return { decision: "no", reason: "test_order" };
  if (order.cancelled) return { decision: "no", reason: "cancelled" };
  if (!order.source || !config.sources.includes(String(order.source).toLowerCase())) {
    return { decision: "no", reason: "other_source" };
  }
  const tags = order.tags.map((t) => String(t).toLowerCase());
  if (tags.some((t) => config.excludeTags.includes(t))) return { decision: "no", reason: "excluded_tag" };
  if (order.skus.some((sku) => sku.toUpperCase() === config.depositSku)) return { decision: "no", reason: "deposit" };
  if (order.currency && order.currency !== "CAD") return { decision: "no", reason: "other_currency" };
  if (!Number.isSafeInteger(order.totalCents) || order.totalCents <= config.minTotalCents) {
    return { decision: "no", reason: "under_threshold" };
  }
  if (!order.paid) return { decision: "wait", reason: "not_paid" };
  if (!order.fulfilled || !order.fulfilledAt) return { decision: "wait", reason: "not_fulfilled" };

  const completedAt = new Date(order.fulfilledAt);
  // Nothing from before the switch was turned on.
  if (!enabledAt || completedAt.getTime() < new Date(enabledAt).getTime()) {
    return { decision: "no", reason: "before_switch_on" };
  }
  if (!order.customer) return { decision: "skip", reason: "no_customer" };
  if (!order.customer.phone) return { decision: "skip", reason: "no_phone" };
  return { decision: "ask", completedAt };
}

// The hour of the day in the shop's time zone (0-23) and minutes past it.
function localClock(date, timeZone) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const get = (type) => Number(parts.find((p) => p.type === type).value);
  return { hour: get("hour"), minute: get("minute") };
}

function inSendWindow(date, config) {
  const { hour } = localClock(date, config.timeZone);
  return hour >= config.sendFromHour && hour < config.sendUntilHour;
}

// The first moment at or after `date` that falls inside sending hours.
function moveIntoSendWindow(date, config) {
  if (inSendWindow(date, config)) return new Date(date);
  const { hour, minute } = localClock(date, config.timeZone);
  const hoursAhead = hour < config.sendFromHour ? config.sendFromHour - hour : 24 - hour + config.sendFromHour;
  return new Date(date.getTime() + hoursAhead * 3_600_000 - minute * 60_000);
}

// When to ask. In store: the day after it's handed over (a week after it
// ships, for a till sale that was shipped). Online: 21 days after the
// purchase - but a pre-order that ships late still gets its week to arrive.
function dueTime(order, completedAt, config) {
  const delayHours = order.requiresShipping ? config.shippedDelayHours : config.pickupDelayHours;
  let due = completedAt.getTime() + delayHours * 3_600_000;
  if (channelOf(order.source, config) === "online" && order.processedAt) {
    due = Math.max(due, new Date(order.processedAt).getTime() + config.onlineDelayDays * 86_400_000);
  }
  return moveIntoSendWindow(new Date(due), config);
}

// Reads a 1-10 score out of a reply. Deliberately narrow: a short message
// with exactly one number in it, and that number is 1 to 10. "10", "8/10",
// "a 9 for sure", "Ten!" all count. "I'll be there at 5 with 2 bikes", "0",
// "11" and anything long are left for a person to read.
const NUMBER_WORDS = {
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
};

function parseScore(body) {
  const text = String(body == null ? "" : body)
    .trim()
    .toLowerCase();
  if (!text || text.length > 40) return null;
  // "8/10" and "8 out of 10" name the scale, not a second number.
  const cleaned = text.replace(/\s*(\/|out of)\s*(10|ten)\b/g, " ");
  const digits = cleaned.match(/\d+(?:\.\d+)?/g) || [];
  const words = cleaned.match(/\b(one|two|three|four|five|six|seven|eight|nine|ten)\b/g) || [];
  if (digits.length + words.length !== 1) return null;
  if (words.length === 1) return NUMBER_WORDS[words[0]];
  if (!/^\d+$/.test(digits[0])) return null;
  const n = Number(digits[0]);
  return n >= 1 && n <= 10 ? n : null;
}

function isStopWord(body) {
  return STOP_WORDS.has(
    String(body || "")
      .trim()
      .toUpperCase()
      .replace(/[^A-Z]/g, ""),
  );
}

// ---- The texts -----------------------------------------------------------------
// Written to the brand guide's rules for texts: opt-in customers only, two
// or three short sentences, no emoji, name the shop, say how to stop.

function firstNameOf(customerName) {
  const first = String(customerName || "")
    .trim()
    .split(/\s+/)[0];
  // A business name or an initial isn't something to greet by.
  return /^[\p{L}][\p{L}'-]{1,24}$/u.test(first) ? first : null;
}

function askText({ firstName, channel }) {
  const hello = firstName ? `Hi ${firstName}, it's Smith Creek Cycle` : "Hi, it's Smith Creek Cycle";
  // Online customers hear from us three weeks on; in store, the next day.
  const opener = channel === "online" ? "following up on your online order" : "thanks for coming in";
  return `${hello}, ${opener}. On a scale of 1 to 10, how happy were you with us? Reply with a number, or STOP to opt out.`;
}

function tenText({ firstName, reviewUrl }) {
  return `Thanks${firstName ? ` ${firstName}` : ""}, that made our day. Would you put that in a Google review? It helps other riders find the shop: ${reviewUrl}`;
}

function lowText({ firstName, reviewUrl, includeReviewLink }) {
  const base = `Thanks for the straight answer${firstName ? `, ${firstName}` : ""}. What would have made it a 10? Reply here and one of us will get back to you.`;
  return includeReviewLink ? `${base} If you'd rather leave a Google review, here's the link: ${reviewUrl}` : base;
}

// ---- The service ---------------------------------------------------------------

function createFeedback({
  db,
  twilioMessages,
  client,
  orders,
  customers,
  inbox,
  baseUrl,
  config = loadConfig(),
  logger = console,
  now = () => new Date(),
}) {
  const statusCallback = baseUrl ? `${baseUrl}/webhooks/twilio-status` : undefined;

  // { channels: { instore: { enabled, enabledAt }, online: {...} }, enabled, reviewAsk }
  // `enabled` at the top is "either automation is on".
  async function getSettings() {
    const [legacy, instore, online, reviewAsk] = await Promise.all([
      db.getSetting(SETTING_ENABLED_LEGACY),
      db.getSetting(SETTING_ENABLED.instore),
      db.getSetting(SETTING_ENABLED.online),
      db.getSetting(SETTING_REVIEW_ASK),
    ]);
    const read = (own) => {
      const row = own || legacy;
      const on = Boolean(row && row.value === "on");
      return { enabled: on, enabledAt: on ? new Date(row.updated_at).toISOString() : null };
    };
    const channels = { instore: read(instore), online: read(online) };
    return {
      channels,
      enabled: channels.instore.enabled || channels.online.enabled,
      reviewAsk: reviewAsk && REVIEW_ASK_MODES.includes(reviewAsk.value) ? reviewAsk.value : "tens",
    };
  }

  // Flipping a switch on stamps the moment; only orders completed after it
  // are ever asked about. Saving "on" while already on leaves that moment
  // where it was.
  async function saveSettings({ channel, enabled, reviewAsk }) {
    if (CHANNELS.includes(channel) && typeof enabled === "boolean") {
      const current = await getSettings();
      if (enabled !== current.channels[channel].enabled) {
        await db.setSetting(SETTING_ENABLED[channel], enabled ? "on" : "off");
      }
    }
    if (REVIEW_ASK_MODES.includes(reviewAsk)) await db.setSetting(SETTING_REVIEW_ASK, reviewAsk);
    return getSettings();
  }

  // Looks at one order and queues a feedback text if it has earned one.
  // Safe to call any number of times for the same order.
  async function considerOrder(orderOrId, settings = null) {
    const s = settings || (await getSettings());
    if (!s.enabled) return { outcome: "off" };
    // Already queued, asked or passed over: the first decision stands.
    const knownId = typeof orderOrId === "string" ? orderOrId : orderOrId && orderOrId.id;
    if (knownId && (await db.getFeedbackRequest(knownId))) return { outcome: "known" };
    const order = typeof orderOrId === "string" ? await orders.getOrder(orderOrId) : orderOrId;
    const channel = order ? channelOf(order.source, config) : null;
    // An order for the automation that's switched off is simply not ours.
    if (channel && !s.channels[channel].enabled) return { outcome: "off" };
    const enabledAt = channel ? s.channels[channel].enabledAt : null;
    const verdict = assessOrder(order, config, { enabledAt });
    if (verdict.decision === "no" || verdict.decision === "wait") {
      return { outcome: verdict.decision, reason: verdict.reason };
    }

    const row = {
      orderId: order.id,
      orderName: order.name,
      customerName: order.customer ? order.customer.name : null,
      phone: order.customer ? order.customer.phone : null,
      totalCents: order.totalCents,
      source: order.source,
    };
    if (verdict.decision === "skip") {
      const created = await db.addFeedbackRequest({ ...row, state: "skipped", detail: verdict.reason });
      return { outcome: created ? "skipped" : "known", reason: verdict.reason };
    }
    // Found so long after the fact that its text would be dropped anyway.
    const dueAt = dueTime(order, verdict.completedAt, config);
    if (now().getTime() - dueAt.getTime() > config.lateDays * 86_400_000) {
      return { outcome: "no", reason: "too_old" };
    }
    const created = await db.addFeedbackRequest({ ...row, state: "pending", dueAt });
    if (created) logger.log("[feedback] queued", { order: order.name, dueAt: dueAt.toISOString() });
    return { outcome: created ? "queued" : "known", dueAt };
  }

  // The checks made at the last moment before a text goes out, on fresh
  // data. Returns { ok: true, order } or { ok: false, state, detail }.
  async function checkBeforeAsking(row, settings) {
    const order = await orders.getOrder(row.shopify_order_id);
    const channel = order ? channelOf(order.source, config) : null;
    // Its automation was switched off while it waited: off means off.
    if (channel && !settings.channels[channel].enabled) return { ok: false, state: "skipped", detail: "switched_off" };
    const enabledAt = channel ? settings.channels[channel].enabledAt : null;
    const verdict = assessOrder(order, config, { enabledAt });
    if (verdict.decision !== "ask") return { ok: false, state: "skipped", detail: verdict.reason };
    // The customer's number may have changed since the order was queued.
    const phone = order.customer.phone;
    if (phone !== row.phone) return { ok: false, state: "skipped", detail: "phone_changed" };

    const thread = await inbox.getThread(phone);
    if (thread.optedOut) return { ok: false, state: "skipped", detail: "opted_out" };

    const fromOrder = customers.readConsentNote(order.customer.note);
    const fromPanel = thread.consent ? thread.consent.shopify : null;
    if ((fromOrder && fromOrder.agreed === false) || (fromPanel && fromPanel.agreed === false)) {
      return { ok: false, state: "skipped", detail: "said_no" };
    }
    const optedIn =
      Boolean(thread.consent && thread.consent.app) ||
      Boolean(fromOrder && fromOrder.agreed) ||
      Boolean(fromPanel && fromPanel.agreed);
    if (!optedIn) return { ok: false, state: "skipped", detail: "no_opt_in" };

    const lastAsked = await db.getLastFeedbackAskAt(phone);
    if (lastAsked && now().getTime() - new Date(lastAsked).getTime() < config.cooldownDays * 86_400_000) {
      return { ok: false, state: "skipped", detail: "asked_recently" };
    }
    return { ok: true, order, channel };
  }

  // Sends whatever is due. Called on a timer; never throws.
  async function runDue() {
    const result = { asked: 0, skipped: 0, failed: 0, held: 0 };
    let settings;
    try {
      settings = await getSettings();
      if (!settings.enabled || !inSendWindow(now(), config)) return result;
    } catch (err) {
      logger.error("[feedback] couldn't read settings", err.message);
      return result;
    }

    let due = [];
    try {
      due = await db.claimDueFeedbackRequests({ lateDays: config.lateDays });
    } catch (err) {
      logger.error("[feedback] couldn't read the queue", err.message);
      return result;
    }

    for (const row of due) {
      try {
        // The ceiling on texts per day. Anything over it waits for tomorrow.
        const sentToday = await db.countFeedbackAsksSince(new Date(now().getTime() - 86_400_000));
        if (sentToday >= config.dailyCap) {
          const tomorrow = moveIntoSendWindow(new Date(now().getTime() + 86_400_000), config);
          await db.finishFeedbackRequest(row.id, { state: "pending", detail: "daily_cap", dueAt: tomorrow });
          result.held += 1;
          logger.warn("[feedback] daily cap reached; holding until tomorrow", { order: row.order_name });
          continue;
        }

        const check = await checkBeforeAsking(row, settings);
        if (!check.ok) {
          await db.finishFeedbackRequest(row.id, { state: check.state, detail: check.detail });
          result.skipped += 1;
          continue;
        }

        const body = askText({
          firstName: firstNameOf(check.order.customer.firstName),
          channel: check.channel,
        });
        let sent;
        try {
          sent = await twilioMessages.send(client, { to: row.phone, body, statusCallback });
        } catch (err) {
          // Twilio refused it outright (opted out, bad number). A timeout is
          // different - the text may have gone - but either way it is not
          // tried again.
          await db.finishFeedbackRequest(row.id, {
            state: "failed",
            detail: err.code ? `twilio_${err.code}` : "send_error",
          });
          result.failed += 1;
          logger.error("[feedback] ask not sent", { order: row.order_name, code: err.code || null });
          continue;
        }
        await db.finishFeedbackRequest(row.id, { state: "asked", askSid: sent.sid });
        await db.recordMessageMeta({ messageSid: sent.sid, phone: row.phone, staffName: null, kind: "feedback_ask" });
        inbox.invalidate(row.phone);
        result.asked += 1;
        logger.log("[feedback] asked", { order: row.order_name, to: maskPhone(row.phone) });
      } catch (err) {
        // A lookup failed (Shopify or Twilio down). Nothing was sent, so
        // the request goes back in the queue for the next pass.
        logger.error("[feedback] couldn't process a due request; will retry", {
          order: row.order_name,
          error: err.message,
        });
        const later = new Date(now().getTime() + 15 * 60_000);
        await db
          .finishFeedbackRequest(row.id, { state: "pending", detail: "retry", dueAt: later })
          .catch((e) => logger.error("[feedback] couldn't requeue", e.message));
      }
    }
    return result;
  }

  // Covers whatever the webhooks didn't deliver: looks over orders that
  // changed in the last few days. Never throws.
  async function sweep() {
    const result = { looked: 0, queued: 0, expired: 0 };
    try {
      result.expired = await db.expireFeedbackAsks({ withinDays: config.replyWindowDays });
      const settings = await getSettings();
      if (!settings.enabled) return result;
      // No further back than the earliest switch-on moment, and never more
      // than 3 days.
      const switchedOn = CHANNELS.filter((c) => settings.channels[c].enabled).map((c) =>
        new Date(settings.channels[c].enabledAt).getTime(),
      );
      const since = new Date(Math.max(Math.min(...switchedOn), now().getTime() - 3 * 86_400_000));
      const recent = await orders.listRecentlyChanged({ since });
      for (const order of recent) {
        result.looked += 1;
        if (!order || !Number.isSafeInteger(order.totalCents) || order.totalCents <= config.minTotalCents) continue;
        const r = await considerOrder(order, settings);
        if (r.outcome === "queued") result.queued += 1;
      }
    } catch (err) {
      logger.error("[feedback] sweep failed", err.message);
    }
    return result;
  }

  // A customer texted the shop. If they were asked for a score and this is
  // one, record it and send the follow-up. Never throws; returns what it did.
  async function handleInbound({ from, body, messageSid }) {
    try {
      const phone = normalizePhone(from);
      if (!phone) return { outcome: "ignored" };
      const ask = await db.getOpenFeedbackAsk(phone, { withinDays: config.replyWindowDays });
      if (!ask) return { outcome: "ignored" };

      if (isStopWord(body)) {
        await db.closeFeedbackRequest(ask.id, { state: "opted_out" });
        return { outcome: "opted_out" };
      }
      const score = parseScore(body);
      if (score === null) return { outcome: "not_a_score" };
      // If staff have texted this customer since the question went out, a
      // bare number is more likely an answer to them. Leave it to a person.
      if (await db.hasStaffTextSince(phone, ask.asked_at)) return { outcome: "staff_in_thread" };

      const state = score === 10 ? "promoter" : "followup";
      const first = await db.recordFeedbackScore(ask.id, { score, replySid: messageSid, state });
      if (!first) return { outcome: "already_recorded" };

      const settings = await getSettings();
      const firstName = firstNameOf(ask.customer_name);
      const orderBit = ask.order_name ? ` on order ${ask.order_name}` : "";
      const totalBit = Number.isSafeInteger(ask.total_cents) ? ` (${formatDollars(ask.total_cents)})` : "";
      const reply =
        score === 10
          ? tenText({ firstName, reviewUrl: config.reviewUrl })
          : lowText({ firstName, reviewUrl: config.reviewUrl, includeReviewLink: settings.reviewAsk === "everyone" });

      let sentSid = null;
      try {
        const sent = await twilioMessages.send(client, { to: phone, body: reply, statusCallback });
        sentSid = sent.sid;
        await db.recordMessageMeta({
          messageSid: sent.sid,
          phone,
          staffName: null,
          kind: score === 10 ? "feedback_review" : "feedback_followup",
        });
      } catch (err) {
        logger.error("[feedback] follow-up text not sent", { order: ask.order_name, code: err.code || null });
      }

      // What staff see in the conversation.
      const outcomeNote =
        score === 10
          ? sentSid
            ? "Google review link sent."
            : "The Google review text did NOT send - ask them yourself."
          : sentSid
            ? "Asked what would have made it a 10. Follow up, then mark done."
            : "The follow-up text did NOT send - reach out yourself, then mark done.";
      await db.addTeamNote({
        phone,
        staffName: "Automatic",
        body: `Feedback: ${score}/10${orderBit}${totalBit}. ${outcomeNote}`,
      });
      // Under 10: stays in the inbox until someone has dealt with it. A 10
      // whose thank-you didn't send needs a person too.
      if (score < 10 || !sentSid) await db.setThreadFollowup(phone, `Feedback ${score}/10`);
      inbox.invalidate(phone);
      logger.log("[feedback] score recorded", { order: ask.order_name, score });
      return { outcome: state, score, sent: Boolean(sentSid) };
    } catch (err) {
      logger.error("[feedback] couldn't handle a reply", err.message);
      return { outcome: "error" };
    }
  }

  // Numbers for the Automatic texts page.
  async function summary({ days = 30 } = {}) {
    const [settings, counts, recent] = await Promise.all([
      getSettings(),
      db.getFeedbackCounts({ days }),
      db.getRecentFeedback({ limit: 25 }),
    ]);
    // The same set of numbers for each automation.
    function numbersFor(channel) {
      const mine = counts.filter((r) => channelOf(r.source, config) === channel);
      const total = (pick) => mine.filter(pick).reduce((sum, r) => sum + r.n, 0);
      const scored = mine.filter((r) => r.state === "promoter" || r.state === "followup");
      const scoredCount = scored.reduce((sum, r) => sum + r.n, 0);
      const scoreSum = scored.reduce((sum, r) => sum + (r.avg_score || 0) * r.n, 0);
      return {
        waiting: total((r) => r.state === "pending" || r.state === "sending"),
        asked: total((r) => ["asked", "promoter", "followup", "no_reply", "opted_out"].includes(r.state)),
        replied: scoredCount,
        average: scoredCount ? Math.round((scoreSum / scoredCount) * 10) / 10 : null,
        tens: total((r) => r.state === "promoter"),
        followups: total((r) => r.state === "followup"),
        noReply: total((r) => r.state === "no_reply"),
        noOptIn: total((r) => r.state === "skipped" && r.detail === "no_opt_in"),
        noPhone: total((r) => r.state === "skipped" && (r.detail === "no_phone" || r.detail === "no_customer")),
        failed: total((r) => r.state === "failed"),
      };
    }
    return {
      settings,
      days,
      reviewUrl: config.reviewUrl,
      thresholdCents: config.minTotalCents,
      onlineDelayDays: config.onlineDelayDays,
      texts: {
        ask: {
          instore: askText({ firstName: "Dana", channel: "instore" }),
          online: askText({ firstName: "Dana", channel: "online" }),
        },
        ten: tenText({ firstName: "Dana", reviewUrl: config.reviewUrl }),
        low: lowText({
          firstName: "Dana",
          reviewUrl: config.reviewUrl,
          includeReviewLink: settings.reviewAsk === "everyone",
        }),
      },
      numbers: { instore: numbersFor("instore"), online: numbersFor("online") },
      recent: recent.map((r) => ({
        order: r.order_name,
        customer: r.customer_name,
        channel: channelOf(r.source, config),
        totalCents: r.total_cents,
        state: r.state,
        detail: r.detail,
        score: r.score,
        at: r.replied_at || r.asked_at || r.due_at || null,
      })),
    };
  }

  return { getSettings, saveSettings, considerOrder, runDue, sweep, handleInbound, summary, config };
}

module.exports = {
  createFeedback,
  loadConfig,
  assessOrder,
  channelOf,
  dueTime,
  inSendWindow,
  moveIntoSendWindow,
  parseScore,
  isStopWord,
  firstNameOf,
  askText,
  tenText,
  lowText,
  REVIEW_ASK_MODES,
  DEFAULT_REVIEW_URL,
};

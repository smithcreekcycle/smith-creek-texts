// Tests for the purchase feedback loop (src/feedback.js): which orders earn
// a question, who may be texted, when, and what happens to each answer.
// Twilio, Shopify and the database are fakes; nothing leaves the machine.

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  createFeedback,
  loadConfig,
  assessOrder,
  channelOf,
  dueTime,
  inSendWindow,
  moveIntoSendWindow,
  parseScore,
  firstNameOf,
  askText,
  tenText,
  lowText,
} = require("../src/feedback");
const { readConsentNote } = require("../src/shopifyCustomers");
const { couldEarnFeedback } = require("../src/routes/shopifyWebhooks");

const quiet = { log() {}, warn() {}, error() {} };
const DANA = "+12505550142";
const ORDER = "gid://shopify/Order/1001";
const config = loadConfig();

// Tuesday 1 December 2026, around midday in West Kelowna (19:00 UTC).
const NOON_ISH = Date.parse("2026-12-01T19:00:00Z");
const hours = (n) => n * 3_600_000;
const days = (n) => n * 86_400_000;

function order(overrides = {}) {
  return {
    id: ORDER,
    name: "#20050",
    test: false,
    cancelled: false,
    processedAt: new Date(NOON_ISH - hours(26)).toISOString(),
    source: "pos",
    tags: [],
    requiresShipping: false,
    paid: true,
    fulfilled: true,
    fulfilledAt: new Date(NOON_ISH - hours(26)).toISOString(),
    totalCents: 45000,
    currency: "CAD",
    skus: ["210000001234"],
    customer: {
      id: "gid://shopify/Customer/1",
      firstName: "Dana",
      name: "Dana Okafor",
      note: "SMS consent: YES, 2026-11-26, in store, Brian",
      phone: DANA,
    },
    ...overrides,
  };
}

// `enabledAt` switches both automations on at that moment (null: both off).
// `onlineEnabledAt` overrides it for the online one (null: online off).
function makeWorld({
  orders = [order()],
  enabledAt = NOON_ISH - days(10),
  onlineEnabledAt = enabledAt,
  reviewAsk = null,
} = {}) {
  const world = {
    clock: NOON_ISH,
    orders: new Map(orders.map((o) => [o.id, o])),
    rows: [],
    settings: new Map(),
    sent: [],
    meta: [],
    notes: [],
    followups: [],
    invalidated: [],
    thread: { optedOut: false, consent: { app: null, shopify: null } },
    staffTexts: [],
    failSend: null,
    orderReads: 0,
  };
  const on = (at) => ({ value: "on", updated_at: new Date(at) });
  if (enabledAt !== null) world.settings.set("feedback_enabled_instore", on(enabledAt));
  if (onlineEnabledAt !== null) world.settings.set("feedback_enabled_online", on(onlineEnabledAt));
  if (reviewAsk) world.settings.set("feedback_review_ask", { value: reviewAsk, updated_at: new Date(NOON_ISH) });
  let nextId = 1;
  let sid = 500;
  const nowDate = () => new Date(world.clock);

  world.db = {
    async getSetting(key) {
      return world.settings.get(key) || null;
    },
    async setSetting(key, value) {
      world.settings.set(key, { value: String(value), updated_at: nowDate() });
    },
    async getFeedbackRequest(orderId) {
      return world.rows.find((r) => r.shopify_order_id === orderId) || null;
    },
    async addFeedbackRequest({ orderId, orderName, customerName, phone, totalCents, source, state, detail, dueAt }) {
      if (world.rows.some((r) => r.shopify_order_id === orderId)) return false;
      world.rows.push({
        id: nextId++,
        shopify_order_id: orderId,
        order_name: orderName,
        customer_name: customerName,
        phone,
        total_cents: totalCents,
        source,
        state,
        detail: detail || null,
        due_at: dueAt || null,
        asked_at: null,
        ask_sid: null,
        score: null,
        reply_sid: null,
        created_at: nowDate(),
      });
      return true;
    },
    async claimDueFeedbackRequests({ lateDays }) {
      const claimed = [];
      for (const r of world.rows) {
        if (r.state !== "pending") continue;
        if (r.due_at.getTime() < world.clock - days(lateDays)) {
          r.state = "skipped";
          r.detail = "too_late";
        } else if (r.due_at.getTime() <= world.clock) {
          r.state = "sending";
          claimed.push({ ...r });
        }
      }
      return claimed;
    },
    async finishFeedbackRequest(id, { state, detail = null, askSid = null, dueAt = null }) {
      const r = world.rows.find((x) => x.id === id && x.state === "sending");
      if (!r) return;
      r.state = state;
      r.detail = detail;
      if (askSid) r.ask_sid = askSid;
      if (dueAt) r.due_at = dueAt;
      if (state === "asked") r.asked_at = nowDate();
    },
    async getOpenFeedbackAsk(phone, { withinDays }) {
      return (
        world.rows
          .filter((r) => r.phone === phone && r.state === "asked" && r.asked_at.getTime() > world.clock - days(withinDays))
          .sort((a, b) => b.asked_at - a.asked_at)[0] || null
      );
    },
    async recordFeedbackScore(id, { score, replySid, state }) {
      const r = world.rows.find((x) => x.id === id && x.state === "asked");
      if (!r) return false;
      Object.assign(r, { state, score, reply_sid: replySid, replied_at: nowDate() });
      return true;
    },
    async closeFeedbackRequest(id, { state, detail = null }) {
      const r = world.rows.find((x) => x.id === id && x.state === "asked");
      if (r) Object.assign(r, { state, detail });
    },
    async expireFeedbackAsks({ withinDays }) {
      let n = 0;
      for (const r of world.rows) {
        if (r.state === "asked" && r.asked_at.getTime() < world.clock - days(withinDays)) {
          r.state = "no_reply";
          n += 1;
        }
      }
      return n;
    },
    async getLastFeedbackAskAt(phone) {
      const times = world.rows.filter((r) => r.phone === phone && r.asked_at).map((r) => r.asked_at.getTime());
      return times.length ? new Date(Math.max(...times)) : null;
    },
    async countFeedbackAsksSince(since) {
      return world.rows.filter((r) => r.asked_at && r.asked_at >= since).length;
    },
    async hasStaffTextSince(phone, since) {
      return world.staffTexts.some((t) => t.phone === phone && t.at > new Date(since).getTime());
    },
    async recordMessageMeta(m) {
      world.meta.push(m);
    },
    async addTeamNote(n) {
      world.notes.push(n);
    },
    async setThreadFollowup(phone, label) {
      world.followups.push({ phone, label });
    },
    async getFeedbackCounts() {
      const groups = new Map();
      for (const r of world.rows) {
        const key = `${r.state}|${r.detail}|${r.source}`;
        const g = groups.get(key) || { state: r.state, detail: r.detail, source: r.source, n: 0, sum: 0, scored: 0 };
        g.n += 1;
        if (r.score) {
          g.sum += r.score;
          g.scored += 1;
        }
        groups.set(key, g);
      }
      return [...groups.values()].map((g) => ({
        state: g.state,
        detail: g.detail,
        source: g.source,
        n: g.n,
        avg_score: g.scored ? g.sum / g.scored : null,
      }));
    },
    async getRecentFeedback() {
      return world.rows;
    },
  };

  world.feedback = createFeedback({
    db: world.db,
    twilioMessages: {
      async send(_client, { to, body, statusCallback }) {
        if (world.failSend) {
          const err = world.failSend;
          world.failSend = null;
          throw err;
        }
        const message = { sid: `SM${String(sid++).padStart(32, "0")}`, to, body, statusCallback };
        world.sent.push(message);
        return message;
      },
    },
    client: {},
    orders: {
      async getOrder(id) {
        world.orderReads += 1;
        return world.orders.get(id) || null;
      },
      async listRecentlyChanged() {
        return [...world.orders.values()];
      },
    },
    customers: { readConsentNote },
    inbox: {
      async getThread() {
        return world.thread;
      },
      invalidate(phone) {
        world.invalidated.push(phone);
      },
    },
    baseUrl: "https://text.example",
    config,
    logger: quiet,
    now: nowDate,
  });
  return world;
}

// Queues the default order and sends its question, leaving it 'asked'.
async function askedWorld(options) {
  const world = makeWorld(options);
  await world.feedback.considerOrder(ORDER);
  await world.feedback.runDue();
  assert.equal(world.rows[0].state, "asked");
  return world;
}

// ---- Which orders earn a question ------------------------------------------------

const assess = (o, extra = {}) => assessOrder(o, config, { enabledAt: new Date(NOON_ISH - days(10)), ...extra });

test("an order over $300, paid and handed over, with a customer and a mobile number, is asked about", () => {
  assert.equal(assess(order()).decision, "ask");
});

test("$300.00 exactly is not over $300; one cent more is", () => {
  assert.deepEqual(assess(order({ totalCents: 30000 })), { decision: "no", reason: "under_threshold" });
  assert.equal(assess(order({ totalCents: 30001 })).decision, "ask");
});

test("an amount Shopify sent in a shape we can't read is never treated as over the line", () => {
  assert.equal(assess(order({ totalCents: null })).reason, "under_threshold");
});

test("imported Lightspeed sales history is never asked about", () => {
  const imported = order({ source: "341262598145", tags: ["lightspeed-import", "LS30248"] });
  assert.deepEqual(assess(imported), { decision: "no", reason: "other_source" });
  // Even if an import ever arrived looking like a till sale, the tag stops it.
  assert.deepEqual(assess(order({ tags: ["Lightspeed-Import"] })), { decision: "no", reason: "excluded_tag" });
});

test("orders made by other apps, test orders, cancelled orders and deposits are left alone", () => {
  assert.equal(assess(order({ source: "3426665" })).reason, "other_source");
  assert.equal(assess(order({ source: null })).reason, "other_source");
  assert.equal(assess(order({ test: true })).reason, "test_order");
  assert.equal(assess(order({ cancelled: true })).reason, "cancelled");
  assert.equal(assess(order({ skus: ["210000001234", "deposit"] })).reason, "deposit");
});

test("an unpaid or not-yet-fulfilled order waits (a pre-order isn't asked about until it ships)", () => {
  assert.deepEqual(assess(order({ paid: false })), { decision: "wait", reason: "not_paid" });
  assert.deepEqual(assess(order({ fulfilled: false, fulfilledAt: null })), {
    decision: "wait",
    reason: "not_fulfilled",
  });
});

test("nothing completed before the switch was turned on is asked about", () => {
  const verdict = assess(order(), { enabledAt: new Date(NOON_ISH - hours(1)) });
  assert.deepEqual(verdict, { decision: "no", reason: "before_switch_on" });
  assert.equal(assess(order(), { enabledAt: null }).reason, "before_switch_on");
});

test("an order found so late that its text would be dropped is never queued", async () => {
  const old = order({ fulfilledAt: new Date(NOON_ISH - days(22)).toISOString() });
  const world = makeWorld({ orders: [old], enabledAt: NOON_ISH - days(60) });
  assert.deepEqual(await world.feedback.considerOrder(ORDER), { outcome: "no", reason: "too_old" });
  assert.equal(world.rows.length, 0);
});

test("the website is the online automation; the till and paid quotes are in store", () => {
  assert.equal(channelOf("web", config), "online");
  assert.equal(channelOf("pos", config), "instore");
  assert.equal(channelOf("shopify_draft_order", config), "instore");
  assert.equal(channelOf("3426665", config), null);
  assert.equal(channelOf(null, config), null);
});

test("a real purchase with no customer or no mobile number is counted, not texted", () => {
  assert.deepEqual(assess(order({ customer: null })), { decision: "skip", reason: "no_customer" });
  const noPhone = order({ customer: { ...order().customer, phone: null } });
  assert.deepEqual(assess(noPhone), { decision: "skip", reason: "no_phone" });
});

// ---- When ------------------------------------------------------------------------

// The window arithmetic is tested in UTC so it doesn't depend on which
// edition of the time zone database this machine has (B.C. stopped changing
// its clocks in 2026; older databases still move them in November).
const utc = { ...config, timeZone: "UTC" };

test("in-store orders are asked the next day; a till sale that was shipped, a week after shipping", () => {
  const done = new Date("2026-12-01T11:30:00Z");
  assert.equal(dueTime(order(), done, utc).toISOString(), "2026-12-02T11:30:00.000Z");
  assert.equal(dueTime(order({ requiresShipping: true }), done, utc).toISOString(), "2026-12-08T11:30:00.000Z");
});

test("online orders are asked 21 days after the purchase", () => {
  const web = order({ source: "web", requiresShipping: true, processedAt: "2026-12-01T11:30:00.000Z" });
  // Shipped the next day: day 21 from the purchase, not from the shipping.
  assert.equal(dueTime(web, new Date("2026-12-02T15:00:00Z"), utc).toISOString(), "2026-12-22T11:30:00.000Z");
  // Bought late at night: day 21, moved to 10am.
  const late = order({ source: "web", requiresShipping: true, processedAt: "2026-12-01T23:10:00.000Z" });
  assert.equal(dueTime(late, new Date("2026-12-02T15:00:00Z"), utc).toISOString(), "2026-12-23T10:00:00.000Z");
});

test("an online pre-order that ships weeks later still gets a week to arrive", () => {
  const preorder = order({ source: "web", requiresShipping: true, processedAt: "2026-12-01T11:30:00.000Z" });
  const shipped = new Date("2027-02-10T12:00:00Z");
  assert.equal(dueTime(preorder, shipped, utc).toISOString(), "2027-02-17T12:00:00.000Z");
});

test("texts only go out between 10am and 6pm", () => {
  assert.equal(inSendWindow(new Date("2026-12-01T10:00:00Z"), utc), true);
  assert.equal(inSendWindow(new Date("2026-12-01T09:59:00Z"), utc), false);
  assert.equal(inSendWindow(new Date("2026-12-01T17:59:00Z"), utc), true);
  assert.equal(inSendWindow(new Date("2026-12-01T18:00:00Z"), utc), false);
});

test("sending hours are the shop's clock, not the server's", () => {
  // July in West Kelowna is seven hours behind UTC under every rule set.
  assert.equal(inSendWindow(new Date("2026-07-01T17:00:00Z"), config), true); // 10:00
  assert.equal(inSendWindow(new Date("2026-07-01T16:59:00Z"), config), false); // 9:59
  assert.equal(inSendWindow(new Date("2026-07-02T00:59:00Z"), config), true); // 17:59
  assert.equal(inSendWindow(new Date("2026-07-02T01:00:00Z"), config), false); // 18:00
});

test("a time outside sending hours moves to 10am, the same day or the next", () => {
  // 7:20am -> 10:00 that morning.
  assert.equal(moveIntoSendWindow(new Date("2026-12-01T07:20:00Z"), utc).toISOString(), "2026-12-01T10:00:00.000Z");
  // 8:45pm -> 10:00 the next morning.
  assert.equal(moveIntoSendWindow(new Date("2026-12-01T20:45:00Z"), utc).toISOString(), "2026-12-02T10:00:00.000Z");
  // Already inside: unchanged.
  assert.equal(moveIntoSendWindow(new Date("2026-12-01T12:10:00Z"), utc).toISOString(), "2026-12-01T12:10:00.000Z");
});

test("a sale rung up just before closing is asked about in the daytime, not at night", () => {
  for (const done of ["2026-12-02T01:30:00Z", "2026-07-02T00:30:00Z", "2026-12-02T08:00:00Z"]) {
    assert.equal(inSendWindow(dueTime(order(), new Date(done), config), config), true, done);
  }
});

// ---- Reading the answer ------------------------------------------------------------

test("a short reply with one number from 1 to 10 is a score", () => {
  const yes = {
    10: 10,
    " 10 ": 10,
    "10!": 10,
    "10/10": 10,
    "8/10": 8,
    "9 out of 10": 9,
    "a 9 for sure": 9,
    "Definitely a 10": 10,
    Ten: 10,
    "seven.": 7,
    1: 1,
    "I'd say 6": 6,
  };
  for (const [text, score] of Object.entries(yes)) assert.equal(parseScore(text), score, text);
});

test("anything else is left for a person to read", () => {
  const no = [
    "",
    "0",
    "11",
    "100",
    "8.5",
    "thanks!",
    "I'll come by at 5 with 2 bikes",
    "Between 7 and 8",
    "call me at 250 555 0142",
    "It was a 10 until the brakes started squealing on the way home the next day",
    null,
  ];
  for (const text of no) assert.equal(parseScore(text), null, String(text));
});

// ---- The texts -----------------------------------------------------------------------

test("the texts name the shop, say how to stop, and follow the brand rules", () => {
  const ask = askText({ firstName: "Dana", channel: "instore" });
  const online = askText({ firstName: "Dana", channel: "online" });
  assert.match(online, /^Hi Dana, it's Smith Creek Cycle, following up on your online order\./);
  assert.match(online, /STOP/);
  assert.ok(online.length <= 160, `online question is ${online.length} characters`);
  const all = [
    ask,
    online,
    askText({ firstName: null, channel: "online" }),
    tenText({ firstName: "Dana", reviewUrl: config.reviewUrl }),
    lowText({ firstName: "Dana", reviewUrl: config.reviewUrl, includeReviewLink: false }),
    lowText({ firstName: null, reviewUrl: config.reviewUrl, includeReviewLink: true }),
  ];
  assert.match(ask, /Smith Creek Cycle/);
  assert.match(ask, /STOP/);
  assert.match(ask, /1 to 10/);
  // One text segment: plain characters and no more than 160 of them.
  assert.ok(ask.length <= 160, `question is ${ask.length} characters`);
  for (const text of all) {
    assert.doesNotMatch(text, /[\u2013\u2014]/, "no en or em dashes");
    assert.doesNotMatch(text, /\p{Extended_Pictographic}/u, "no emoji");
    assert.doesNotMatch(text, /[^\x20-\x7e]/, "plain keyboard characters only");
    assert.ok((text.match(/!/g) || []).length <= 1);
    assert.doesNotMatch(text, /undefined|null/);
  }
});

test("only something that looks like a first name is used as one", () => {
  assert.equal(firstNameOf("Dana Okafor"), "Dana");
  assert.equal(firstNameOf("Jean-Luc Picard"), "Jean-Luc");
  assert.equal(firstNameOf("J"), null);
  assert.equal(firstNameOf("250-555-0142"), null);
  assert.equal(firstNameOf(""), null);
});

// ---- The whole loop ------------------------------------------------------------------

test("while switched off, nothing is queued and nothing is sent", async () => {
  const world = makeWorld({ enabledAt: null });
  assert.deepEqual(await world.feedback.considerOrder(ORDER), { outcome: "off" });
  await world.feedback.sweep();
  await world.feedback.runDue();
  assert.equal(world.rows.length, 0);
  assert.equal(world.sent.length, 0);
  assert.equal(world.orderReads, 0);
});

test("a qualifying order is queued once, however many times Shopify tells us about it", async () => {
  const world = makeWorld();
  assert.equal((await world.feedback.considerOrder(ORDER)).outcome, "queued");
  assert.equal((await world.feedback.considerOrder(ORDER)).outcome, "known");
  await world.feedback.sweep();
  assert.equal(world.rows.length, 1);
  // The second look didn't even cost a Shopify read.
  assert.equal(world.orderReads, 1);
});

test("the question goes out when due, to the opted-in customer, once", async () => {
  const world = makeWorld();
  await world.feedback.considerOrder(ORDER);
  assert.deepEqual(await world.feedback.runDue(), { asked: 1, skipped: 0, failed: 0, held: 0 });
  assert.equal(world.sent.length, 1);
  assert.equal(world.sent[0].to, DANA);
  assert.match(world.sent[0].body, /^Hi Dana, it's Smith Creek Cycle, thanks for coming in\./);
  assert.equal(world.sent[0].statusCallback, "https://text.example/webhooks/twilio-status");
  assert.equal(world.meta[0].kind, "feedback_ask");
  assert.equal(world.rows[0].state, "asked");
  // Later passes find nothing to do.
  await world.feedback.runDue();
  await world.feedback.runDue();
  assert.equal(world.sent.length, 1);
});

test("nothing is sent before it is due or outside sending hours", async () => {
  const world = makeWorld({ orders: [order({ fulfilledAt: new Date(NOON_ISH - hours(2)).toISOString() })] });
  await world.feedback.considerOrder(ORDER);
  await world.feedback.runDue();
  assert.equal(world.sent.length, 0, "not due yet");
  world.clock = NOON_ISH + hours(35); // 10pm the next day: due, but late in the evening
  await world.feedback.runDue();
  assert.equal(world.sent.length, 0, "outside sending hours");
  world.clock = NOON_ISH + hours(48); // 11am the morning after
  await world.feedback.runDue();
  assert.equal(world.sent.length, 1);
});

test("a customer with no text opt-in on file is not texted", async () => {
  const noNote = order({ customer: { ...order().customer, note: "Rides a Ripmo. Prefers email." } });
  const world = makeWorld({ orders: [noNote] });
  await world.feedback.considerOrder(ORDER);
  assert.deepEqual(await world.feedback.runDue(), { asked: 0, skipped: 1, failed: 0, held: 0 });
  assert.equal(world.sent.length, 0);
  assert.equal(world.rows[0].detail, "no_opt_in");
});

test("consent recorded in the app counts as an opt-in", async () => {
  const noNote = order({ customer: { ...order().customer, note: "" } });
  const world = makeWorld({ orders: [noNote] });
  world.thread.consent.app = { method: "in_store", by: "Brian", at: new Date(NOON_ISH).toISOString() };
  await world.feedback.considerOrder(ORDER);
  await world.feedback.runDue();
  assert.equal(world.sent.length, 1);
});

test("a NO on the customer's note beats everything else", async () => {
  const saidNo = order({
    customer: { ...order().customer, note: "SMS consent: YES, Nov 2\nSMS consent: NO, 2026-11-30" },
  });
  const world = makeWorld({ orders: [saidNo] });
  world.thread.consent.app = { method: "in_store", by: "Brian", at: new Date(NOON_ISH).toISOString() };
  await world.feedback.considerOrder(ORDER);
  await world.feedback.runDue();
  assert.equal(world.sent.length, 0);
  assert.equal(world.rows[0].detail, "said_no");
});

test("a customer who replied STOP is not texted", async () => {
  const world = makeWorld();
  world.thread.optedOut = true;
  await world.feedback.considerOrder(ORDER);
  await world.feedback.runDue();
  assert.equal(world.sent.length, 0);
  assert.equal(world.rows[0].detail, "opted_out");
});

test("an order cancelled or refunded below $300 after it was queued is not asked about", async () => {
  const world = makeWorld();
  await world.feedback.considerOrder(ORDER);
  world.orders.set(ORDER, order({ totalCents: 12000 }));
  await world.feedback.runDue();
  assert.equal(world.sent.length, 0);
  assert.equal(world.rows[0].state, "skipped");
  assert.equal(world.rows[0].detail, "under_threshold");
});

test("the same customer isn't asked again inside 90 days", async () => {
  const second = order({ id: "gid://shopify/Order/1002", name: "#20051" });
  const world = makeWorld({ orders: [order(), second] });
  await world.feedback.considerOrder(ORDER);
  await world.feedback.runDue();
  world.clock += days(30);
  world.orders.set(second.id, { ...second, fulfilledAt: new Date(world.clock - hours(26)).toISOString() });
  await world.feedback.considerOrder(second.id);
  await world.feedback.runDue();
  assert.equal(world.sent.length, 1);
  assert.equal(world.rows[1].detail, "asked_recently");
});

test("the daily ceiling holds the rest until tomorrow", async () => {
  const many = Array.from({ length: 4 }, (_, i) =>
    order({
      id: `gid://shopify/Order/${2000 + i}`,
      name: `#${2000 + i}`,
      customer: { ...order().customer, phone: `+1250555${String(1000 + i)}` },
    }),
  );
  const world = makeWorld({ orders: many });
  const capped = createCapped(world, 2);
  for (const o of many) await capped.considerOrder(o.id);
  assert.deepEqual(await capped.runDue(), { asked: 2, skipped: 0, failed: 0, held: 2 });
  assert.equal(world.sent.length, 2);
  const held = world.rows.filter((r) => r.state === "pending");
  assert.equal(held.length, 2);
  assert.ok(held.every((r) => r.due_at.getTime() > world.clock));
});

// The same world with a different daily cap.
function createCapped(world, dailyCap) {
  return createFeedback({
    db: world.db,
    twilioMessages: {
      async send(_c, { to, body }) {
        const message = { sid: `SM${String(900 + world.sent.length).padStart(32, "0")}`, to, body };
        world.sent.push(message);
        return message;
      },
    },
    client: {},
    orders: { getOrder: async (id) => world.orders.get(id) || null, listRecentlyChanged: async () => [] },
    customers: { readConsentNote },
    inbox: { getThread: async () => world.thread, invalidate() {} },
    baseUrl: "https://text.example",
    config: { ...config, dailyCap },
    logger: quiet,
    now: () => new Date(world.clock),
  });
}

test("a text Twilio refuses is recorded as failed and never tried again", async () => {
  const world = makeWorld();
  await world.feedback.considerOrder(ORDER);
  world.failSend = Object.assign(new Error("blocked"), { code: 21610 });
  assert.deepEqual(await world.feedback.runDue(), { asked: 0, skipped: 0, failed: 1, held: 0 });
  assert.equal(world.rows[0].state, "failed");
  assert.equal(world.rows[0].detail, "twilio_21610");
  await world.feedback.runDue();
  assert.equal(world.sent.length, 0);
});

test("if Shopify can't be read, nothing is sent and the request waits for the next pass", async () => {
  const world = makeWorld();
  await world.feedback.considerOrder(ORDER);
  const original = world.orders;
  world.orders = { get: () => Promise.reject(new Error("Shopify is down")) };
  await world.feedback.runDue();
  assert.equal(world.sent.length, 0);
  assert.equal(world.rows[0].state, "pending");
  world.orders = original;
  world.clock += hours(1);
  await world.feedback.runDue();
  assert.equal(world.sent.length, 1);
});

test("a due text more than five days late is dropped", async () => {
  const world = makeWorld({ enabledAt: NOON_ISH - days(30) });
  await world.feedback.considerOrder(ORDER);
  world.clock += days(7);
  await world.feedback.runDue();
  assert.equal(world.sent.length, 0);
  assert.equal(world.rows[0].detail, "too_late");
});

test("the sweep picks up an order no webhook told us about, and ignores small ones", async () => {
  const small = order({ id: "gid://shopify/Order/1003", name: "#20052", totalCents: 8800 });
  const world = makeWorld({ orders: [order(), small] });
  const swept = await world.feedback.sweep();
  assert.equal(swept.queued, 1);
  assert.equal(world.rows.length, 1);
  assert.equal(world.rows[0].shopify_order_id, ORDER);
});

// ---- Answers ---------------------------------------------------------------------------

test("a 10 is thanked and asked for a Google review, and needs no follow-up", async () => {
  const world = await askedWorld();
  const result = await world.feedback.handleInbound({ from: DANA, body: "10!", messageSid: "SMin1" });
  assert.deepEqual(result, { outcome: "promoter", score: 10, sent: true });
  assert.equal(world.sent.length, 2);
  assert.match(world.sent[1].body, /Google review/);
  assert.ok(world.sent[1].body.includes(config.reviewUrl));
  assert.equal(world.meta[1].kind, "feedback_review");
  assert.equal(world.rows[0].score, 10);
  assert.equal(world.followups.length, 0);
  assert.match(world.notes[0].body, /^Feedback: 10\/10 on order #20050 \(\$450\.00\)\. Google review link sent\.$/);
});

test("a 9 or lower is asked how to do better and flagged for staff", async () => {
  for (const score of [9, 7, 1]) {
    const world = await askedWorld();
    const result = await world.feedback.handleInbound({ from: DANA, body: String(score), messageSid: "SMin1" });
    assert.deepEqual(result, { outcome: "followup", score, sent: true });
    assert.match(world.sent[1].body, /What would have made it a 10\?/);
    assert.ok(!world.sent[1].body.includes("Google"), "no review ask under 10");
    assert.equal(world.meta[1].kind, "feedback_followup");
    assert.deepEqual(world.followups, [{ phone: DANA, label: `Feedback ${score}/10` }]);
    assert.match(world.notes[0].body, new RegExp(`^Feedback: ${score}/10 on order #20050`));
    assert.ok(world.invalidated.includes(DANA));
  }
});

test('with "everyone" chosen, the 1 to 9 text carries the review link too', async () => {
  const world = await askedWorld({ reviewAsk: "everyone" });
  await world.feedback.handleInbound({ from: DANA, body: "6", messageSid: "SMin1" });
  assert.match(world.sent[1].body, /What would have made it a 10\?/);
  assert.ok(world.sent[1].body.includes(config.reviewUrl));
  assert.equal(world.followups.length, 1);
});

test("Twilio delivering the same reply twice sends one follow-up", async () => {
  const world = await askedWorld();
  const both = await Promise.all([
    world.feedback.handleInbound({ from: DANA, body: "10", messageSid: "SMin1" }),
    world.feedback.handleInbound({ from: DANA, body: "10", messageSid: "SMin1" }),
  ]);
  assert.deepEqual(both.map((r) => r.outcome).sort(), ["already_recorded", "promoter"]);
  assert.equal(world.sent.length, 2);
  // And a second number later changes nothing.
  assert.equal((await world.feedback.handleInbound({ from: DANA, body: "3", messageSid: "SMin2" })).outcome, "ignored");
  assert.equal(world.rows[0].score, 10);
});

test("a reply that isn't a score is left alone, and a later score still counts", async () => {
  const world = await askedWorld();
  const first = await world.feedback.handleInbound({ from: DANA, body: "Who is this?", messageSid: "SMin1" });
  assert.equal(first.outcome, "not_a_score");
  assert.equal(world.sent.length, 1);
  assert.equal(world.rows[0].state, "asked");
  assert.equal((await world.feedback.handleInbound({ from: DANA, body: "8", messageSid: "SMin2" })).outcome, "followup");
});

test("a number from someone who was never asked is just a text", async () => {
  const world = makeWorld();
  assert.deepEqual(await world.feedback.handleInbound({ from: DANA, body: "10", messageSid: "SMin1" }), {
    outcome: "ignored",
  });
  assert.equal(world.sent.length, 0);
});

test("a number that arrives after staff texted the customer is left for staff", async () => {
  const world = await askedWorld();
  world.staffTexts.push({ phone: DANA, at: world.clock + 1000 });
  world.clock += hours(1);
  const result = await world.feedback.handleInbound({ from: DANA, body: "2", messageSid: "SMin1" });
  assert.equal(result.outcome, "staff_in_thread");
  assert.equal(world.sent.length, 1);
  assert.equal(world.rows[0].state, "asked");
});

test("STOP closes the question without a follow-up", async () => {
  const world = await askedWorld();
  assert.equal((await world.feedback.handleInbound({ from: DANA, body: "Stop", messageSid: "SMin1" })).outcome, "opted_out");
  assert.equal(world.sent.length, 1);
  assert.equal(world.rows[0].state, "opted_out");
});

test("an answer after the reply window has closed is just a text", async () => {
  const world = await askedWorld();
  world.clock += days(8);
  assert.equal((await world.feedback.handleInbound({ from: DANA, body: "10", messageSid: "SMin1" })).outcome, "ignored");
  assert.equal((await world.feedback.sweep()).expired, 1);
  assert.equal(world.rows[0].state, "no_reply");
});

test("if the follow-up text fails, the score is kept and staff are told to reach out", async () => {
  const world = await askedWorld();
  world.failSend = new Error("Twilio is down");
  const result = await world.feedback.handleInbound({ from: DANA, body: "10", messageSid: "SMin1" });
  assert.deepEqual(result, { outcome: "promoter", score: 10, sent: false });
  assert.equal(world.rows[0].score, 10);
  assert.match(world.notes[0].body, /did NOT send/);
  assert.equal(world.followups.length, 1, "a 10 whose thank-you failed needs a person");
});

test("a reply is still handled after the switch is turned off", async () => {
  const world = await askedWorld();
  await world.feedback.saveSettings({ channel: "instore", enabled: false });
  await world.feedback.saveSettings({ channel: "online", enabled: false });
  assert.equal((await world.feedback.handleInbound({ from: DANA, body: "4", messageSid: "SMin1" })).outcome, "followup");
});

// ---- The switch ------------------------------------------------------------------------

test("turning it on starts the clock: earlier orders stay out, later ones come in", async () => {
  const world = makeWorld({ enabledAt: null });
  await world.feedback.saveSettings({ channel: "instore", enabled: true });
  assert.equal((await world.feedback.considerOrder(ORDER)).reason, "before_switch_on");
  const later = order({
    id: "gid://shopify/Order/1004",
    name: "#20053",
    fulfilledAt: new Date(NOON_ISH + hours(1)).toISOString(),
  });
  world.orders.set(later.id, later);
  world.clock = NOON_ISH + hours(2);
  assert.equal((await world.feedback.considerOrder(later.id)).outcome, "queued");
});

test("saving while already on doesn't move the start of the clock", async () => {
  const world = makeWorld();
  const before = (await world.feedback.getSettings()).channels.instore.enabledAt;
  world.clock += days(1);
  const after = await world.feedback.saveSettings({ channel: "instore", enabled: true, reviewAsk: "everyone" });
  assert.equal(after.channels.instore.enabledAt, before);
  assert.equal(after.reviewAsk, "everyone");
});

test("the review setting only accepts the two choices", async () => {
  const world = makeWorld();
  assert.equal((await world.feedback.saveSettings({ reviewAsk: "nobody" })).reviewAsk, "tens");
});

test("the summary adds up what happened", async () => {
  const world = await askedWorld();
  await world.feedback.handleInbound({ from: DANA, body: "8", messageSid: "SMin1" });
  const s = await world.feedback.summary();
  assert.equal(s.settings.channels.instore.enabled, true);
  const n = s.numbers.instore;
  assert.deepEqual(
    { asked: n.asked, replied: n.replied, average: n.average, followups: n.followups },
    { asked: 1, replied: 1, average: 8, followups: 1 },
  );
  // A till sale's answer counts for the in-store automation only.
  assert.deepEqual({ asked: s.numbers.online.asked, replied: s.numbers.online.replied }, { asked: 0, replied: 0 });
  assert.match(s.texts.ask.instore, /thanks for coming in/);
  assert.match(s.texts.ask.online, /online order/);
});

// ---- Two automations --------------------------------------------------------------------

const WEB = "gid://shopify/Order/3001";
function webOrder(overrides = {}) {
  return order({
    id: WEB,
    name: "#20060",
    source: "web",
    requiresShipping: true,
    processedAt: new Date(NOON_ISH - days(21) - hours(1)).toISOString(),
    fulfilledAt: new Date(NOON_ISH - days(20)).toISOString(),
    ...overrides,
  });
}

test("an online order is asked three weeks after the purchase, with its own wording", async () => {
  const world = makeWorld({ orders: [webOrder()], enabledAt: NOON_ISH - days(40) });
  // Queued when it shipped, 20 days ago in this story.
  world.clock = NOON_ISH - days(20) + hours(1);
  assert.equal((await world.feedback.considerOrder(WEB)).outcome, "queued");
  world.clock = NOON_ISH - days(8);
  await world.feedback.runDue();
  assert.equal(world.sent.length, 0, "a week after shipping is still too soon online");
  // Day 21: it goes, even though the order was completed almost three weeks ago.
  world.clock = NOON_ISH;
  assert.deepEqual(await world.feedback.runDue(), { asked: 1, skipped: 0, failed: 0, held: 0 });
  assert.match(world.sent[0].body, /^Hi Dana, it's Smith Creek Cycle, following up on your online order\./);
});

test("each automation has its own switch", async () => {
  const till = order();
  const world = makeWorld({ orders: [till, webOrder()], onlineEnabledAt: null });
  let s = await world.feedback.getSettings();
  assert.deepEqual([s.channels.instore.enabled, s.channels.online.enabled, s.enabled], [true, false, true]);
  assert.deepEqual(await world.feedback.considerOrder(WEB), { outcome: "off" });
  assert.equal((await world.feedback.considerOrder(ORDER)).outcome, "queued");
  await world.feedback.sweep();
  assert.equal(world.rows.length, 1, "the sweep leaves the switched-off automation's orders alone too");

  // Online on, in store off: the other way round.
  await world.feedback.saveSettings({ channel: "online", enabled: true });
  await world.feedback.saveSettings({ channel: "instore", enabled: false });
  s = await world.feedback.getSettings();
  assert.deepEqual([s.channels.instore.enabled, s.channels.online.enabled], [false, true]);
});

test("switching an automation on only starts its own clock", async () => {
  const world = makeWorld({ orders: [webOrder()], enabledAt: NOON_ISH - days(40), onlineEnabledAt: null });
  world.clock = NOON_ISH;
  await world.feedback.saveSettings({ channel: "online", enabled: true });
  // The in-store automation has been on for weeks; this web order shipped
  // before online was switched on, so it stays out.
  assert.equal((await world.feedback.considerOrder(WEB)).reason, "before_switch_on");
});

test("an automation switched off while a text was waiting doesn't send it", async () => {
  const world = makeWorld();
  await world.feedback.considerOrder(ORDER);
  await world.feedback.saveSettings({ channel: "instore", enabled: false });
  // Online is still on, so the queue is still being worked.
  assert.deepEqual(await world.feedback.runDue(), { asked: 0, skipped: 1, failed: 0, held: 0 });
  assert.equal(world.rows[0].detail, "switched_off");
  assert.equal(world.sent.length, 0);
});

test("the old single switch still counts for an automation whose own switch was never touched", async () => {
  const world = makeWorld({ enabledAt: null });
  world.settings.set("feedback_enabled", { value: "on", updated_at: new Date(NOON_ISH - days(10)) });
  let s = await world.feedback.getSettings();
  assert.deepEqual([s.channels.instore.enabled, s.channels.online.enabled], [true, true]);
  await world.feedback.saveSettings({ channel: "online", enabled: false });
  s = await world.feedback.getSettings();
  assert.deepEqual([s.channels.instore.enabled, s.channels.online.enabled], [true, false]);
  assert.equal(s.channels.instore.enabledAt, new Date(NOON_ISH - days(10)).toISOString());
});

// ---- The webhook's first filter ---------------------------------------------------------

test("only paid/updated orders that could be over the line get a closer look", () => {
  assert.equal(couldEarnFeedback("orders/paid", { total_price: "450.00" }, 30000), true);
  assert.equal(couldEarnFeedback("orders/updated", { current_total_price: "300.01", total_price: "900.00" }, 30000), true);
  assert.equal(couldEarnFeedback("orders/paid", { total_price: "300.00" }, 30000), false);
  assert.equal(couldEarnFeedback("orders/updated", { current_total_price: "120.00", total_price: "900.00" }, 30000), false);
  assert.equal(couldEarnFeedback("orders/cancelled", { total_price: "450.00" }, 30000), false);
  assert.equal(couldEarnFeedback("refunds/create", { order_id: 1 }, 30000), false);
  // An unreadable amount is a maybe: the real check happens on the order itself.
  assert.equal(couldEarnFeedback("orders/paid", { total_price: "oops" }, 30000), true);
});

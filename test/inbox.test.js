// Tests for the inbox rules (src/inbox.js): how conversations are grouped,
// what "needs reply" and "opted out" mean, and what may be sent to whom.
// Twilio, Shopify and the database are fakes; nothing leaves the machine.

const test = require("node:test");
const assert = require("node:assert/strict");
const { createInbox, groupConversations, optOutState, CONSENT_CONFIRMATION } = require("../src/inbox");

process.env.TWILIO_PHONE_NUMBER = "+18669593478";
const DANA = "+12505550142";
const NEW = "+12505550199";
const quiet = { log() {}, warn() {}, error() {} };

let clock = Date.parse("2026-12-01T19:00:00Z");
const at = (minutesAgo) => new Date(clock - minutesAgo * 60000).toISOString();

function msg({
  sid,
  inbound,
  other = DANA,
  body = "",
  minutesAgo = 0,
  status = "delivered",
  errorCode = null,
  numMedia = 0,
}) {
  return { sid, inbound, other, body, at: at(minutesAgo), status, errorCode, numMedia, ours: true };
}

function makeWorld({ messages = [], customer = null, voicemails = [] } = {}) {
  const world = {
    messages: [...messages],
    sent: [],
    meta: new Map(),
    states: new Map(),
    notes: [],
    scheduled: [],
    consent: new Map(),
    uploads: new Map(),
    staff: [
      { id: 1, name: "Brian" },
      { id: 2, name: "Scott" },
    ],
    twilioCalls: 0,
    failNextSend: null,
  };
  let sidCounter = 100;
  world.twilio = {
    async listRecent() {
      world.twilioCalls += 1;
      return [...world.messages].sort((a, b) => (a.at < b.at ? 1 : -1));
    },
    async listThread(_client, phone) {
      world.twilioCalls += 1;
      return world.messages.filter((m) => m.other === phone).sort((a, b) => (a.at < b.at ? -1 : 1));
    },
    async listMedia() {
      return [{ sid: "ME" + "1".repeat(32), shown: true }];
    },
    async send(_client, { to, body, mediaUrls, statusCallback }) {
      if (world.failNextSend) {
        const err = world.failNextSend;
        world.failNextSend = null;
        throw err;
      }
      const sid = `SM${String(sidCounter++).padStart(32, "0")}`;
      world.sent.push({ to, body, mediaUrls, statusCallback });
      world.messages.push(msg({ sid, inbound: false, other: to, body, status: "queued" }));
      return { sid };
    },
  };
  world.db = {
    async getRecentVoicemailNumbers() {
      return voicemails;
    },
    async getThreadStates(phones) {
      return new Map(phones.filter((p) => world.states.has(p)).map((p) => [p, world.states.get(p)]));
    },
    async getVoicemailsFor() {
      return [];
    },
    async getTeamNotes(phone) {
      return world.notes.filter((n) => n.phone === phone);
    },
    async getScheduledFor(phone) {
      return world.scheduled.filter((s) => s.phone === phone && s.status === "pending");
    },
    async getConsent(phone) {
      return world.consent.get(phone) || null;
    },
    async getMessageMeta(sids) {
      return new Map(sids.filter((s) => world.meta.has(s)).map((s) => [s, world.meta.get(s)]));
    },
    async recordMessageMeta({ messageSid, phone, staffName, kind }) {
      world.meta.set(messageSid, { phone, staff_name: staffName, kind });
    },
    async recordConsent({ phone, method, staffName }) {
      world.consent.set(phone, { method, staff_name: staffName, recorded_at: new Date(clock) });
    },
    async markThreadRead(phone) {
      world.states.set(phone, { ...(world.states.get(phone) || {}), last_read_at: new Date(clock) });
    },
    async markResolved(phone) {
      world.states.set(phone, { ...(world.states.get(phone) || {}), resolved_at: new Date(clock) });
    },
    async reopenThread(phone) {
      world.states.set(phone, { ...(world.states.get(phone) || {}), resolved_at: null });
    },
    async assignThread(phone, name) {
      world.states.set(phone, { ...(world.states.get(phone) || {}), assigned_to: name });
    },
    async getStaffMembers() {
      return world.staff;
    },
    async addTeamNote({ phone, staffName, body }) {
      const note = { id: world.notes.length + 1, phone, staff_name: staffName, body, created_at: new Date(clock) };
      world.notes.push(note);
      return note;
    },
    async scheduleText({ phone, body, mediaToken, staffName, sendAt }) {
      const row = {
        id: world.scheduled.length + 1,
        phone,
        body,
        media_token: mediaToken,
        staff_name: staffName,
        send_at: sendAt,
        status: "pending",
      };
      world.scheduled.push(row);
      return row;
    },
    async cancelScheduled(id, phone) {
      const row = world.scheduled.find((s) => s.id === id && s.phone === phone && s.status === "pending");
      if (!row) return false;
      row.status = "cancelled";
      return true;
    },
    async claimDueScheduledTexts({ lateMinutes }) {
      const due = [];
      for (const row of world.scheduled) {
        if (row.status !== "pending") continue;
        const t = new Date(row.send_at).getTime();
        if (t < clock - lateMinutes * 60000) row.status = "missed";
        else if (t <= clock) {
          row.status = "sending";
          due.push(row);
        }
      }
      return due;
    },
    async finishScheduledText(id, { messageSid, error }) {
      const row = world.scheduled.find((s) => s.id === id);
      row.status = error ? "failed" : "sent";
      row.message_sid = messageSid;
      row.error = error;
    },
    async saveMediaUpload({ token, contentType, bytes }) {
      world.uploads.set(token, { content_type: contentType, bytes });
    },
    async getMediaUpload(token) {
      return world.uploads.get(token) || null;
    },
  };
  world.customers = {
    async namesForPhones(phones) {
      return new Map(
        phones
          .filter((p) => customer && p === DANA)
          .map((p) => [p, { id: "gid://shopify/Customer/7", name: customer.name }]),
      );
    },
    async customerPanel(phone) {
      return customer && phone === DANA ? customer : null;
    },
  };
  world.deposits = {
    async sendPaymentLink({ phone, amountCents }) {
      world.payLinks = (world.payLinks || []).concat([{ phone, amountCents }]);
      return { outcome: "sent", url: "https://pay.example/x", messageSid: "SM" + "9".repeat(32) };
    },
  };
  world.inbox = createInbox({
    db: world.db,
    twilioMessages: world.twilio,
    client: {},
    customers: world.customers,
    deposits: world.deposits,
    baseUrl: "https://smith-creek-texts.onrender.com",
    logger: quiet,
    now: () => new Date(clock),
  });
  return world;
}

// ---- Reading -----------------------------------------------------------------

test("opt-out: STOP blocks, START lifts it, and a 21610 refusal counts as STOP", () => {
  const stop = msg({ sid: "a", inbound: true, body: "Stop" });
  const start = msg({ sid: "b", inbound: true, body: "START" });
  const yes = msg({ sid: "c", inbound: true, body: "YES go ahead" });
  assert.equal(optOutState([stop]), true);
  assert.equal(optOutState([stop, start]), false);
  assert.equal(
    optOutState([msg({ sid: "d", inbound: true, body: "please stop by later" })]),
    false,
    "only the bare keyword counts",
  );
  assert.equal(optOutState([yes]), false);
  assert.equal(optOutState([msg({ sid: "e", inbound: false, errorCode: 21610 })]), true);
  assert.equal(
    optOutState([stop, msg({ sid: "f", inbound: true, body: "YES" })]),
    false,
    "YES is an opt-in keyword after a STOP",
  );
});

test("conversations: one row per number, newest first, with the last message", () => {
  const rows = groupConversations(
    [
      msg({ sid: "3", inbound: true, body: "Thanks!", minutesAgo: 1 }),
      msg({ sid: "2", inbound: false, other: NEW, body: "Ready", minutesAgo: 5 }),
      msg({ sid: "1", inbound: false, body: "Your bike is ready", minutesAgo: 10 }),
      { ...msg({ sid: "x", inbound: true, other: "+12505550000" }), ours: false },
    ],
    [],
  );
  assert.equal(rows.length, 2, "texts not involving the shop number are ignored");
  const dana = rows.find((r) => r.phone === DANA);
  assert.equal(dana.last.body, "Thanks!");
  assert.equal(dana.last.inbound, true);
});

test("needs reply: last word from the customer, cleared by Mark done, back on a new text", async () => {
  const world = makeWorld({
    messages: [
      msg({ sid: "1", inbound: false, minutesAgo: 30 }),
      msg({ sid: "2", inbound: true, body: "When can I pick up?", minutesAgo: 10 }),
    ],
  });
  let list = await world.inbox.listConversations();
  assert.equal(list.conversations[0].needsReply, true);
  assert.equal(list.counts.needsReply, 1);
  assert.equal(list.counts.unread, 1);

  await world.inbox.markDone(DANA);
  list = await world.inbox.listConversations();
  assert.equal(list.conversations[0].needsReply, false);

  clock += 60000;
  world.messages.push(msg({ sid: "3", inbound: true, body: "Hello?" }));
  world.inbox.invalidate(DANA);
  list = await world.inbox.listConversations({ filter: "needs_reply" });
  assert.equal(list.conversations.length, 1);
  assert.equal(list.conversations[0].needsReply, true);
});

test("a feedback follow-up stays under needs reply, tagged with the score, until marked done", async () => {
  // The customer scored the shop 7; the automatic "what would have made it
  // a 10?" went out after, so the last word in the thread is ours.
  const world = makeWorld({
    messages: [
      msg({ sid: "1", inbound: false, body: "On a scale of 1 to 10...", minutesAgo: 30 }),
      msg({ sid: "2", inbound: true, body: "7", minutesAgo: 10 }),
      msg({ sid: "3", inbound: false, body: "What would have made it a 10?", minutesAgo: 9 }),
    ],
  });
  let list = await world.inbox.listConversations();
  assert.equal(list.conversations[0].needsReply, false, "an ordinary thread we answered last is not waiting");
  assert.equal(list.conversations[0].flag, null);

  world.states.set(DANA, { followup_at: new Date(clock - 9 * 60000), followup_label: "Feedback 7/10" });
  list = await world.inbox.listConversations({ filter: "needs_reply" });
  assert.equal(list.conversations.length, 1);
  assert.equal(list.conversations[0].needsReply, true);
  assert.equal(list.conversations[0].flag, "Feedback 7/10");
  assert.equal(list.counts.needsReply, 1);
  let thread = await world.inbox.getThread(DANA);
  assert.equal(thread.followup.label, "Feedback 7/10");

  await world.inbox.markDone(DANA);
  list = await world.inbox.listConversations();
  assert.equal(list.conversations[0].needsReply, false);
  assert.equal(list.conversations[0].flag, null);
  thread = await world.inbox.getThread(DANA);
  assert.equal(thread.followup, null);
});

test("replying clears needs reply; an opted-out customer never shows as needing one", async () => {
  const world = makeWorld({ messages: [msg({ sid: "1", inbound: true, body: "Is it ready?", minutesAgo: 10 })] });
  await world.inbox.sendText({ phone: DANA, body: "Yes, come by!", staffName: "Brian" });
  let list = await world.inbox.listConversations();
  assert.equal(list.conversations[0].needsReply, false);

  const opted = makeWorld({ messages: [msg({ sid: "1", inbound: true, body: "STOP" })] });
  list = await opted.inbox.listConversations();
  assert.equal(list.conversations[0].needsReply, false);
  assert.equal(list.conversations[0].optedOut, true);
});

test("list: unread clears when read, Mine follows assignment, search by name or digits", async () => {
  const world = makeWorld({
    customer: { name: "Dana Whitlock" },
    messages: [
      msg({ sid: "1", inbound: true, minutesAgo: 3 }),
      msg({ sid: "2", inbound: true, other: NEW, minutesAgo: 2 }),
    ],
  });
  await world.inbox.markRead(DANA);
  await world.inbox.assign({ phone: NEW, staffName: "Scott" });
  const all = await world.inbox.listConversations({ staffName: "Scott" });
  assert.equal(all.conversations.find((c) => c.phone === DANA).unread, false);
  assert.equal(all.conversations.find((c) => c.phone === DANA).name, "Dana Whitlock");
  assert.equal(all.counts.mine, 1);
  assert.deepEqual(
    (await world.inbox.listConversations({ filter: "mine", staffName: "Scott" })).conversations.map((c) => c.phone),
    [NEW],
  );
  assert.deepEqual(
    (await world.inbox.listConversations({ search: "whit" })).conversations.map((c) => c.phone),
    [DANA],
  );
  assert.deepEqual(
    (await world.inbox.listConversations({ search: "0199" })).conversations.map((c) => c.phone),
    [NEW],
  );
  await assert.rejects(world.inbox.assign({ phone: NEW, staffName: "Mallory" }), /Unknown team member/);
});

test("Twilio is asked at most once per cache window, and again after a webhook", async () => {
  const world = makeWorld({ messages: [msg({ sid: "1", inbound: true })] });
  await world.inbox.listConversations();
  await world.inbox.listConversations();
  assert.equal(world.twilioCalls, 1);
  world.inbox.invalidate(DANA);
  await world.inbox.listConversations();
  assert.equal(world.twilioCalls, 2);
});

test("thread: who sent each text, team notes in line, other systems labelled", async () => {
  const world = makeWorld({
    messages: [
      msg({ sid: "SM1", inbound: false, body: "Checked in", minutesAgo: 60 }),
      msg({ sid: "SM2", inbound: true, body: "Photo", minutesAgo: 30, numMedia: 1 }),
    ],
  });
  await world.inbox.sendText({ phone: DANA, body: "Done Friday", staffName: "Scott" });
  await world.inbox.addNote({ phone: DANA, body: "Check the dropper too", staffName: "Brian" });
  const t = await world.inbox.getThread(DANA);
  const texts = t.items.filter((i) => i.type === "text");
  assert.equal(texts[0].kind, "other_system", "a text this app didn't send came from another system (Hubtiger)");
  assert.equal(texts[1].media.length, 1);
  assert.deepEqual([texts[2].kind, texts[2].from], ["staff", "Scott"]);
  assert.equal(t.items.find((i) => i.type === "note").body, "Check the dropper too");
});

// ---- Sending -----------------------------------------------------------------

test("send: goes from the shop number with a delivery callback and is attributed", async () => {
  const world = makeWorld({ messages: [msg({ sid: "1", inbound: true })] });
  const r = await world.inbox.sendText({
    phone: "250-555-0142",
    body: "  Your Rallon is ready.  ",
    staffName: "Brian",
  });
  assert.deepEqual(world.sent, [
    {
      to: DANA,
      body: "Your Rallon is ready.",
      mediaUrls: [],
      statusCallback: "https://smith-creek-texts.onrender.com/webhooks/twilio-status",
    },
  ]);
  assert.equal(world.meta.get(r.sid).staff_name, "Brian");
});

test("send: a receipt is recorded as a receipt; anything else it's called stays a staff text", async () => {
  const world = makeWorld({ messages: [msg({ sid: "1", inbound: true, body: "Hi" })] });
  const receipt = await world.inbox.sendText({ phone: DANA, body: "Here's your receipt", staffName: "Brian", kind: "receipt" });
  assert.equal(world.meta.get(receipt.sid).kind, "receipt");
  const odd = await world.inbox.sendText({ phone: DANA, body: "Hello", staffName: "Brian", kind: "consent_confirmation" });
  assert.equal(world.meta.get(odd.sid).kind, "staff");
  const plain = await world.inbox.sendText({ phone: DANA, body: "Hello again", staffName: "Brian" });
  assert.equal(world.meta.get(plain.sid).kind, "staff");
});

test("send: an opted-out customer can't be texted, and Twilio isn't even asked", async () => {
  const world = makeWorld({ messages: [msg({ sid: "1", inbound: true, body: "STOP" })] });
  await assert.rejects(
    world.inbox.sendText({ phone: DANA, body: "Hi", staffName: "Brian" }),
    (err) => err.code === "opted_out",
  );
  await assert.rejects(
    world.inbox.scheduleText({ phone: DANA, body: "Hi", staffName: "Brian", sendAt: at(-60) }),
    (err) => err.code === "opted_out",
  );
  await assert.rejects(
    world.inbox.sendPayLink({ phone: DANA, amountCents: 5000, staffName: "Brian" }),
    (err) => err.code === "opted_out",
  );
  assert.equal(world.sent.length, 0);
  assert.equal(world.payLinks, undefined);
});

test("first text to a new number: refused without consent; with it, the confirmation goes first", async () => {
  const world = makeWorld();
  await assert.rejects(
    world.inbox.sendText({ phone: NEW, body: "Hi", staffName: "Brian" }),
    (err) => err.code === "needs_consent",
  );
  await assert.rejects(
    world.inbox.sendText({ phone: NEW, body: "Hi", staffName: "Brian", consentMethod: "carrier pigeon" }),
    (err) => err.code === "needs_consent",
  );
  assert.equal(world.sent.length, 0);

  await world.inbox.sendText({
    phone: NEW,
    body: "Your special order arrived.",
    staffName: "Brian",
    consentMethod: "in_store",
  });
  assert.deepEqual(
    world.sent.map((s) => s.body),
    [CONSENT_CONFIRMATION, "Your special order arrived."],
  );
  assert.equal(world.consent.get(NEW).method, "in_store");

  // From then on the conversation exists; no second confirmation.
  world.inbox.invalidate(NEW);
  await world.inbox.sendText({ phone: NEW, body: "See you soon", staffName: "Brian" });
  assert.equal(world.sent.filter((s) => s.body === CONSENT_CONFIRMATION).length, 1);
});

test("first text: consent already in the Shopify note is enough; a NO there blocks it", async () => {
  const yes = makeWorld({ customer: { name: "Dana", consent: { agreed: true, detail: "2026-11-26, in store" } } });
  await yes.inbox.sendText({ phone: DANA, body: "Hi Dana", staffName: "Brian" });
  assert.deepEqual(
    yes.sent.map((s) => s.body),
    ["Hi Dana"],
    "no extra confirmation when consent was recorded in Shopify",
  );

  const no = makeWorld({ customer: { name: "Dana", consent: { agreed: false, detail: "" } } });
  await assert.rejects(
    no.inbox.sendText({ phone: DANA, body: "Hi", staffName: "Brian", consentMethod: "in_store" }),
    (err) => err.code === "said_no",
  );
  assert.equal(no.sent.length, 0);
});

test("send: empty, too long, or not a phone number is refused before Twilio", async () => {
  const world = makeWorld({ messages: [msg({ sid: "1", inbound: true })] });
  await assert.rejects(
    world.inbox.sendText({ phone: DANA, body: "   ", staffName: "Brian" }),
    (err) => err.code === "empty",
  );
  await assert.rejects(
    world.inbox.sendText({ phone: DANA, body: "x".repeat(1601), staffName: "Brian" }),
    (err) => err.code === "too_long",
  );
  for (const phone of ["", "hello", "123", "+1 250 555 01422 OR 1=1"]) {
    await assert.rejects(
      world.inbox.sendText({ phone, body: "Hi", staffName: "Brian" }),
      (err) => err.code === "bad_phone",
    );
  }
  assert.equal(world.sent.length, 0);
});

test("send: Twilio's refusal is reported plainly; an opt-out refusal says so", async () => {
  const world = makeWorld({ messages: [msg({ sid: "1", inbound: true })] });
  world.failNextSend = Object.assign(new Error("Attempt to send to unsubscribed recipient"), { code: 21610 });
  await assert.rejects(
    world.inbox.sendText({ phone: DANA, body: "Hi", staffName: "Brian" }),
    (err) => err.code === "opted_out",
  );
  world.failNextSend = Object.assign(new Error("secret internal detail"), { code: 30007 });
  await assert.rejects(world.inbox.sendText({ phone: DANA, body: "Hi", staffName: "Brian" }), (err) => {
    assert.match(err.message, /30007/);
    assert.doesNotMatch(err.message, /secret/);
    return true;
  });
});

test("photos: only real JPEG/PNG/GIF bytes are kept, and are sent by their private address", async () => {
  const world = makeWorld({ messages: [msg({ sid: "1", inbound: true })] });
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(100)]);
  await assert.rejects(
    world.inbox.savePhoto({ contentType: "image/png", bytes: jpeg }),
    (err) => err.code === "bad_media",
    "declared type must match the bytes",
  );
  await assert.rejects(
    world.inbox.savePhoto({ contentType: "image/svg+xml", bytes: Buffer.from("<svg onload=alert(1)>") }),
    (err) => err.code === "bad_media",
  );
  await assert.rejects(
    world.inbox.savePhoto({ contentType: "image/jpeg", bytes: Buffer.concat([jpeg, Buffer.alloc(5 * 1024 * 1024)]) }),
    (err) => err.code === "too_big",
  );
  const { token } = await world.inbox.savePhoto({ contentType: "image/jpeg", bytes: jpeg });
  assert.match(token, /^[0-9a-f]{64}$/);

  await world.inbox.sendText({ phone: DANA, body: "", mediaToken: token, staffName: "Brian" });
  assert.deepEqual(world.sent[0].mediaUrls, [`https://smith-creek-texts.onrender.com/m/${token}`]);
  await assert.rejects(
    world.inbox.sendText({ phone: DANA, body: "x", mediaToken: "f".repeat(64), staffName: "Brian" }),
    /expired/,
  );
  await assert.rejects(
    world.inbox.sendText({ phone: DANA, body: "x", mediaToken: "../../etc/passwd", staffName: "Brian" }),
    (err) => err.code === "bad_media",
  );
});

test("send later: time must be ahead and within 30 days; it goes out once when due", async () => {
  const world = makeWorld({ messages: [msg({ sid: "1", inbound: true })] });
  await assert.rejects(
    world.inbox.scheduleText({ phone: DANA, body: "Hi", staffName: "Brian", sendAt: at(5) }),
    (err) => err.code === "bad_time",
  );
  await assert.rejects(
    world.inbox.scheduleText({ phone: DANA, body: "Hi", staffName: "Brian", sendAt: at(-60 * 24 * 31) }),
    (err) => err.code === "bad_time",
  );
  await assert.rejects(
    world.inbox.scheduleText({ phone: DANA, body: "Hi", staffName: "Brian", sendAt: "not a date" }),
    (err) => err.code === "bad_time",
  );

  await world.inbox.scheduleText({
    phone: DANA,
    body: "Reminder: drop-off tomorrow",
    staffName: "Scott",
    sendAt: at(-60),
  });
  assert.deepEqual(await world.inbox.runScheduled(), { sent: 0, failed: 0 }, "not due yet");
  clock += 61 * 60000;
  assert.deepEqual(await world.inbox.runScheduled(), { sent: 1, failed: 0 });
  assert.deepEqual(await world.inbox.runScheduled(), { sent: 0, failed: 0 }, "never twice");
  assert.equal(world.sent.at(-1).body, "Reminder: drop-off tomorrow");
  assert.equal(world.meta.get(world.scheduled[0].message_sid).kind, "scheduled");
});

test("send later: a text more than 30 minutes overdue is marked missed, not sent; cancel works", async () => {
  const world = makeWorld({ messages: [msg({ sid: "1", inbound: true })] });
  await world.inbox.scheduleText({ phone: DANA, body: "Morning reminder", staffName: "Brian", sendAt: at(-10) });
  await world.inbox.scheduleText({ phone: DANA, body: "Cancel me", staffName: "Brian", sendAt: at(-120) });
  await world.inbox.cancelScheduled({ phone: DANA, id: 2 });
  await assert.rejects(world.inbox.cancelScheduled({ phone: DANA, id: 2 }), (err) => err.code === "not_pending");
  await assert.rejects(
    world.inbox.cancelScheduled({ phone: NEW, id: 1 }),
    (err) => err.code === "not_pending",
    "only within its own conversation",
  );
  clock += 9 * 60 * 60000; // the app slept overnight
  assert.deepEqual(await world.inbox.runScheduled(), { sent: 0, failed: 0 });
  assert.equal(world.scheduled[0].status, "missed");
  assert.equal(world.sent.length, 0);
});

test("send later: a customer who opts out before it's due doesn't get it", async () => {
  const world = makeWorld({ messages: [msg({ sid: "1", inbound: true })] });
  await world.inbox.scheduleText({ phone: DANA, body: "Reminder", staffName: "Brian", sendAt: at(-5) });
  world.messages.push(msg({ sid: "2", inbound: true, body: "STOP" }));
  world.inbox.invalidate(DANA);
  clock += 6 * 60000;
  assert.deepEqual(await world.inbox.runScheduled(), { sent: 0, failed: 1 });
  assert.equal(world.scheduled[0].status, "failed");
  assert.equal(world.sent.length, 0);
});

test("pay link from a conversation goes through the deposits flow and is attributed", async () => {
  const world = makeWorld({ messages: [msg({ sid: "1", inbound: true })] });
  const r = await world.inbox.sendPayLink({
    phone: DANA,
    amountCents: 30000,
    note: "Rallon deposit",
    staffName: "Scott",
  });
  assert.equal(r.outcome, "sent");
  assert.deepEqual(world.payLinks, [{ phone: DANA, amountCents: 30000 }]);
  assert.deepEqual(world.meta.get("SM" + "9".repeat(32)), { phone: DANA, staff_name: "Scott", kind: "pay_link" });
});

test("notes: empty or oversized notes are refused", async () => {
  const world = makeWorld({ messages: [msg({ sid: "1", inbound: true })] });
  await assert.rejects(
    world.inbox.addNote({ phone: DANA, body: "  ", staffName: "Brian" }),
    (err) => err.code === "empty",
  );
  await assert.rejects(
    world.inbox.addNote({ phone: DANA, body: "x".repeat(2001), staffName: "Brian" }),
    (err) => err.code === "too_long",
  );
});

// Tests for "Text receipt" in POS (src/routes/pos.js): who a receipt can be
// texted to, what it says, and that it can't be sent twice by a double tap.
// A real Express router on a local port; Shopify, the inbox and the POS
// token check are fakes.

const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const { createPosRouter, receiptText } = require("../src/routes/pos");
const { InboxError } = require("../src/inbox");

const DANA = "+12505550142";
const LINK = "https://www.smithcreekcycle.ca/60442083533/orders/0123456789abcdef0123456789abcdef/authenticate?key=k1";

const realConsole = { log: console.log, warn: console.warn, error: console.error };
test.before(() => {
  console.log = console.warn = console.error = () => {};
});
test.after(() => Object.assign(console, realConsole));

function order(overrides = {}) {
  return {
    id: "gid://shopify/Order/5001",
    name: "#20050",
    cancelled: false,
    receiptUrl: LINK,
    customer: { id: "gid://shopify/Customer/1", firstName: "Dana", name: "Dana Okafor", phone: DANA },
    ...overrides,
  };
}

async function makeWorld({ orders = { 5001: order() }, thread = {} } = {}) {
  const world = {
    clock: Date.parse("2026-12-01T19:00:00Z"),
    sent: [],
    lookups: [],
    failSend: null,
    thread: { optedOut: false, hasHistory: false, consent: { app: null, shopify: null }, ...thread },
  };
  const app = express();
  app.use(express.json());
  app.use(
    createPosRouter({
      db: { getStaffMembers: async () => [{ id: 1, name: "Brian" }] },
      inbox: {
        async getThread(phone) {
          return { phone, ...world.thread };
        },
        async sendText(message) {
          if (world.failSend) {
            const err = world.failSend;
            world.failSend = null;
            throw err;
          }
          world.sent.push(message);
          return { sid: `SM${String(world.sent.length).padStart(32, "0")}` };
        },
      },
      verify: (token) => {
        if (token !== "good-token") throw new Error("bad token");
        return { shop: "smith-creek-test.myshopify.com", userId: "74219" };
      },
      lookupOrder: async (id) => {
        world.lookups.push(id);
        return orders[id] || null;
      },
      now: () => world.clock,
    }),
  );
  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  world.close = () => new Promise((r) => server.close(r));
  world.get = (path, token = "good-token") =>
    fetch(base + path, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
  world.post = (body, token = "good-token") =>
    fetch(`${base}/api/pos/receipt`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
    });
  return world;
}

async function withWorld(options, fn) {
  const world = await makeWorld(options);
  try {
    await fn(world);
  } finally {
    await world.close();
  }
}

test("the receipt text names the shop and the order, carries the link, and says how to stop", () => {
  const text = receiptText({ firstName: "Dana", orderName: "#20050", receiptUrl: LINK });
  assert.equal(
    text,
    `Hi Dana, it's Smith Creek Cycle. Here's your receipt for order #20050: ${LINK}\nReply STOP to opt out.`,
  );
  const plain = receiptText({ firstName: "250-555", orderName: null, receiptUrl: LINK });
  assert.match(plain, /^Hi, it's Smith Creek Cycle\. Here's your receipt: https:/);
  for (const t of [text, plain]) {
    assert.doesNotMatch(t, /[\u2013\u2014]/, "no en or em dashes");
    assert.doesNotMatch(t, /\p{Extended_Pictographic}/u, "no emoji");
    assert.doesNotMatch(t, /undefined|null/);
  }
});

test("the preview shows who it goes to and whether consent is needed, without the private link", () =>
  withWorld({}, async (world) => {
    const res = await world.get("/api/pos/receipt?orderId=5001");
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.orderName, "#20050");
    assert.equal(body.customerName, "Dana Okafor");
    assert.equal(body.phone, DANA);
    assert.equal(body.needsConsent, true);
    assert.equal(body.saidNo, false);
    assert.equal(body.optedOut, false);
    assert.match(body.message, /Smith Creek Cycle/);
    assert.ok(!JSON.stringify(body).includes("authenticate"), "the link itself stays on the server");
    assert.equal(world.sent.length, 0);
  }));

test("a customer who has texted before, or has consent on file, needs no consent step", () =>
  withWorld({ thread: { hasHistory: true } }, async (world) => {
    assert.equal((await (await world.get("/api/pos/receipt?orderId=5001")).json()).needsConsent, false);
  }));

test("sending texts the order's own customer, as a receipt, through the inbox's rules", () =>
  withWorld({}, async (world) => {
    const res = await world.post({ orderId: 5001, consentMethod: "in_store", staffName: "Brian" });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).phone, DANA);
    assert.equal(world.sent.length, 1);
    const sent = world.sent[0];
    assert.equal(sent.phone, DANA);
    assert.equal(sent.kind, "receipt");
    assert.equal(sent.consentMethod, "in_store");
    assert.equal(sent.staffName, "Brian");
    assert.ok(sent.body.includes(LINK));
    assert.match(sent.body, /STOP/);
  }));

test("the number comes from Shopify, never from the request", () =>
  withWorld({}, async (world) => {
    const res = await world.post({ orderId: "5001", phone: "+12505559999", body: "something else" });
    // Extra fields are ignored; the customer on the order is who gets it.
    assert.equal(res.status, 200);
    assert.equal(world.sent[0].phone, DANA);
    assert.ok(world.sent[0].body.startsWith("Hi Dana, it's Smith Creek Cycle."));
  }));

test("an unknown sender name goes out as POS", () =>
  withWorld({}, async (world) => {
    await world.post({ orderId: 5001, staffName: "Mallory" });
    assert.equal(world.sent[0].staffName, "POS");
  }));

test("a double tap sends one receipt; a minute later it can be sent again", () =>
  withWorld({}, async (world) => {
    const [a, b] = await Promise.all([world.post({ orderId: 5001 }), world.post({ orderId: 5001 })]);
    assert.deepEqual([a.status, b.status].sort(), [200, 400]);
    assert.equal(world.sent.length, 1);
    const again = await world.post({ orderId: 5001 });
    assert.equal(again.status, 400);
    assert.equal((await again.json()).code, "just_sent");
    world.clock += 61_000;
    assert.equal((await world.post({ orderId: 5001 })).status, 200);
    assert.equal(world.sent.length, 2);
  }));

test("a receipt the inbox refused can be tried again straight away", () =>
  withWorld({}, async (world) => {
    world.failSend = new InboxError("This number has never texted the shop and has no consent on record.", "needs_consent");
    const refused = await world.post({ orderId: 5001 });
    assert.equal(refused.status, 400);
    assert.equal((await refused.json()).code, "needs_consent");
    assert.equal((await world.post({ orderId: 5001, consentMethod: "in_store" })).status, 200);
    assert.equal(world.sent.length, 1);
  }));

test("orders a receipt can't be texted for are refused with a reason staff can act on", () =>
  withWorld(
    {
      orders: {
        1: order({ customer: null }),
        2: order({ customer: { ...order().customer, phone: null } }),
        3: order({ cancelled: true }),
        4: order({ receiptUrl: null }),
      },
    },
    async (world) => {
      const cases = { 1: "no_customer", 2: "no_phone", 3: "cancelled", 4: "no_link", 999: "no_order", abc: "no_order" };
      for (const [id, code] of Object.entries(cases)) {
        const res = await world.post({ orderId: id });
        assert.equal(res.status, 400, id);
        const body = await res.json();
        assert.equal(body.code, code, id);
        assert.ok(body.error.length > 10);
        const preview = await world.get(`/api/pos/receipt?orderId=${id}`);
        assert.equal(preview.status, 400, id);
      }
      assert.equal(world.sent.length, 0);
      assert.ok(!world.lookups.includes("abc"), "a malformed id never reaches Shopify");
    },
  ));

test("nothing works without the POS session token", () =>
  withWorld({}, async (world) => {
    assert.equal((await world.get("/api/pos/receipt?orderId=5001", null)).status, 401);
    assert.equal((await world.post({ orderId: 5001 }, "forged")).status, 401);
    assert.equal(world.sent.length, 0);
    assert.equal(world.lookups.length, 0);
  }));

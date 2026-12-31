// Tests that the two webhooks hand the feedback loop what it needs without
// letting it change what Twilio or Shopify are told. Real Express routers on
// a local port; the feedback loop, database and deposit service are fakes.

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const express = require("express");
const twilio = require("twilio");

process.env.TWILIO_AUTH_TOKEN = "test-auth-token";
process.env.SHOPIFY_CLIENT_SECRET = "test-client-secret";
process.env.SHOPIFY_STORE_DOMAIN = "smith-creek-test.myshopify.com";
delete process.env.HUBTIGER_INCOMING_SMS_WEBHOOK_URL;

const createTwilioWebhookRouter = require("../src/routes/twilioWebhooks");
const createShopifyWebhookRouter = require("../src/routes/shopifyWebhooks");

const realConsole = { log: console.log, warn: console.warn, error: console.error };
test.before(() => {
  console.log = console.warn = console.error = () => {};
});
test.after(() => Object.assign(console, realConsole));

async function serve(build) {
  const app = express();
  build(app);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

// ---- Twilio ------------------------------------------------------------------------

async function postSms(base, params, { sign = true } = {}) {
  const url = `${base}/webhooks/twilio-sms`;
  const signature = sign ? twilio.getExpectedTwilioSignature(process.env.TWILIO_AUTH_TOKEN, url, params) : "nope";
  return fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", "X-Twilio-Signature": signature },
    body: new URLSearchParams(params),
  });
}

test("an incoming text is answered to Twilio first, then offered to the feedback loop", async () => {
  const seen = [];
  const invalidated = [];
  const server = await serve((app) => {
    app.use(express.urlencoded({ extended: false }));
    app.use(
      createTwilioWebhookRouter({
        db: {},
        inbox: { invalidate: (p) => invalidated.push(p) },
        feedback: {
          async handleInbound(message) {
            seen.push(message);
            return { outcome: "ignored" };
          },
        },
      }),
    );
  });
  try {
    const res = await postSms(server.url, { From: "+12505550142", Body: "10", MessageSid: "SM" + "a".repeat(32) });
    assert.equal(res.status, 200);
    assert.equal(await res.text(), "<Response></Response>");
    await settle();
    assert.deepEqual(seen, [{ from: "+12505550142", body: "10", messageSid: "SM" + "a".repeat(32) }]);
    assert.deepEqual(invalidated, ["+12505550142"]);
  } finally {
    await server.close();
  }
});

test("a forged incoming text never reaches the feedback loop", async () => {
  let called = false;
  const server = await serve((app) => {
    app.use(express.urlencoded({ extended: false }));
    app.use(
      createTwilioWebhookRouter({
        db: {},
        feedback: {
          async handleInbound() {
            called = true;
          },
        },
      }),
    );
  });
  try {
    const res = await postSms(server.url, { From: "+12505550142", Body: "10", MessageSid: "SMx" }, { sign: false });
    assert.equal(res.status, 403);
    await settle();
    assert.equal(called, false);
  } finally {
    await server.close();
  }
});

test("a feedback loop that blows up doesn't cost Twilio its answer", async () => {
  const server = await serve((app) => {
    app.use(express.urlencoded({ extended: false }));
    app.use(
      createTwilioWebhookRouter({
        db: {},
        feedback: { handleInbound: () => Promise.reject(new Error("boom")) },
      }),
    );
  });
  try {
    const res = await postSms(server.url, { From: "+12505550142", Body: "10", MessageSid: "SMy" });
    assert.equal(res.status, 200);
    await settle();
  } finally {
    await server.close();
  }
});

// ---- Shopify ------------------------------------------------------------------------

function postOrder(base, topic, payload) {
  const body = JSON.stringify(payload);
  const hmac = crypto.createHmac("sha256", process.env.SHOPIFY_CLIENT_SECRET).update(body).digest("base64");
  return fetch(`${base}/webhooks/shopify`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Shopify-Hmac-Sha256": hmac,
      "X-Shopify-Topic": topic,
      "X-Shopify-Shop-Domain": process.env.SHOPIFY_STORE_DOMAIN,
    },
    body,
  });
}

function shopifyServer(feedback) {
  const reconciled = [];
  return serve((app) => {
    app.use(
      createShopifyWebhookRouter({
        db: { getOrderDeposit: async () => null },
        storeCredit: {
          sku: "DEPOSIT",
          async reconcileOrder(id) {
            reconciled.push(id);
            return { outcome: "in_sync" };
          },
        },
        feedback,
      }),
    );
  }).then((server) => ({ ...server, reconciled }));
}

test("a paid order over $300 is passed to the feedback loop; a small one isn't", async () => {
  const considered = [];
  const server = await shopifyServer({
    config: { minTotalCents: 30000 },
    async considerOrder(id) {
      considered.push(id);
      return { outcome: "queued" };
    },
  });
  try {
    const line_items = [{ sku: "210000001234" }];
    assert.equal((await postOrder(server.url, "orders/paid", { id: 5001, total_price: "899.00", line_items })).status, 200);
    assert.equal((await postOrder(server.url, "orders/paid", { id: 5002, total_price: "42.00", line_items })).status, 200);
    assert.equal(
      (await postOrder(server.url, "orders/cancelled", { id: 5003, total_price: "899.00", line_items })).status,
      200,
    );
    await settle();
    assert.deepEqual(considered, ["gid://shopify/Order/5001"]);
    assert.deepEqual(server.reconciled, [], "no deposit line, so the deposit code wasn't involved");
  } finally {
    await server.close();
  }
});

test("a deposit order still goes through the deposit code exactly as before", async () => {
  const considered = [];
  const server = await shopifyServer({
    config: { minTotalCents: 30000 },
    considerOrder: async (id) => considered.push(id),
  });
  try {
    const res = await postOrder(server.url, "orders/paid", {
      id: 5004,
      total_price: "500.00",
      line_items: [{ sku: "DEPOSIT" }],
    });
    assert.equal(res.status, 200);
    await settle();
    assert.deepEqual(server.reconciled, ["gid://shopify/Order/5004"]);
    // The loop gets its look, and turns deposits away itself (feedback.test.js).
    assert.deepEqual(considered, ["gid://shopify/Order/5004"]);
  } finally {
    await server.close();
  }
});

test("a failing feedback check never changes what Shopify is told", async () => {
  const server = await shopifyServer({
    config: { minTotalCents: 30000 },
    considerOrder: () => Promise.reject(new Error("Shopify is down")),
  });
  try {
    const res = await postOrder(server.url, "orders/paid", { id: 5005, total_price: "899.00", line_items: [] });
    assert.equal(res.status, 200);
    await settle();
  } finally {
    await server.close();
  }
});

test("the webhook route works with no feedback loop at all", async () => {
  const server = await shopifyServer(null);
  try {
    const res = await postOrder(server.url, "orders/paid", { id: 5006, total_price: "899.00", line_items: [] });
    assert.equal(res.status, 200);
  } finally {
    await server.close();
  }
});

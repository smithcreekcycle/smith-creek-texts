// Tests for src/cardPayments.js - telling deposits from ordinary sales among
// the card payments, and whose they are. Everything external is a fake.

const test = require("node:test");
const assert = require("node:assert/strict");
const { createCardPayments, saysDeposit, depositNote, findSale, findUnpaidOrder } = require("../src/cardPayments");

const quiet = { log() {}, warn() {}, error() {} };
const NOW = new Date("2027-01-05T20:00:00Z");
const ago = (minutes) => new Date(NOW.getTime() - minutes * 60_000);
const ALAN = { id: "gid://shopify/Customer/1", name: "Alan Marsh", phone: "+12505550111" };
const PRIYA = { id: "gid://shopify/Customer/3", name: "Priya Nair", phone: "+12505550133" };

const txn = (over = {}) => ({
  transactionId: "1",
  status: "APPROVED",
  type: "purchase",
  amountCents: 100000,
  currency: "CAD",
  invoiceNumber: "INV1",
  customerCode: "CST1",
  cardName: null,
  paidAt: ago(120),
  ...over,
});
const sale = (over = {}) => ({
  id: "gid://shopify/Order/10",
  name: "#10",
  at: ago(117).toISOString(),
  customer: null,
  owingCents: 0,
  hasDeposit: false,
  payments: [{ ref: "t10", cents: 100000 }],
  ...over,
});
const plainInvoice = { lines: [{ sku: "", description: "Custom Amount" }], notes: "" };
const depositInvoice = { lines: [{ sku: "", description: "Deposit - Marin Rift Zone" }], notes: "" };

// An in-memory card_payments table with the same rules as the SQL in db.js.
function makeWorld({ txns = [txn()], invoices = {}, sales = [], contact = null, byContact = [], byName = null } = {}) {
  const w = { rows: new Map(), settings: {}, credited: [], alerts: [], links: {}, linkCalls: [] };
  const open = (r) => r && ["waiting", "no_sale", "needs_customer"].includes(r.state);
  w.db = {
    getSetting: async (k) => (w.settings[k] ? { value: w.settings[k] } : null),
    setSetting: async (k, v) => void (w.settings[k] = v),
    getCardPayment: async (id) => (w.rows.has(id) ? { ...w.rows.get(id) } : null),
    getKnownCardPaymentIds: async (ids) => new Set(ids.filter((i) => w.rows.has(i))),
    addCardPayment: async (p) => {
      if (w.rows.has(p.transactionId)) return false;
      w.rows.set(p.transactionId, {
        transaction_id: p.transactionId,
        invoice_number: p.invoiceNumber,
        amount_cents: p.amountCents,
        card_name: p.cardName,
        paid_at: p.paidAt,
        says_deposit: p.saysDeposit,
        note: p.note,
        state: "waiting",
      });
      return true;
    },
    getTakenSaleRefs: async (refs) =>
      new Set([...w.rows.values()].map((r) => r.matched_ref).filter((r) => refs.includes(r))),
    matchCardPaymentToSale: async (id, { ref, orderName }) => {
      const r = w.rows.get(id);
      if (!["waiting", "no_sale"].includes(r.state) || [...w.rows.values()].some((x) => x.matched_ref === ref))
        return false;
      Object.assign(r, { state: "sale", matched_ref: ref, matched_order_name: orderName });
      return true;
    },
    flagCardPayment: async (id, f) =>
      void Object.assign(w.rows.get(id), {
        state: f.state,
        suggested_customer_id: f.customerId || null,
        suggested_customer_name: f.customerName || null,
        suggested_why: f.why || null,
      }),
    settleCardPayment: async (id, { state, by }) => {
      if (!open(w.rows.get(id))) return false;
      Object.assign(w.rows.get(id), { state, decided_by: by });
      return true;
    },
    claimCardPaymentAlert: async (id) => {
      const r = w.rows.get(id);
      if (r.notified) return false;
      return (r.notified = true);
    },
    getCardPaymentsToCheck: async () => [...w.rows.values()].filter((r) => ["waiting", "no_sale"].includes(r.state)),
    getDepositByInvoiceNumber: async (n) => w.links[n] || null,
  };
  w.payments = {
    getInvoiceByNumber: async (n) => invoices[n] || plainInvoice,
    getCardTransaction: async (id) => txns.find((t) => t.transactionId === id),
    getCustomerByCode: async () => contact,
    listCardTransactions: async (q) => {
      w.listedSince = q.since;
      return txns;
    },
  };
  w.sales = sales;
  w.now = NOW;
  w.service = createCardPayments({
    db: w.db,
    payments: w.payments,
    shopifyOrders: {
      listSalesAround: async () => w.sales,
      findCustomersByContact: async () => byContact,
    },
    customers: {
      customerByCardName: async () => byName,
      customerById: async (id) => (id === "1" ? ALAN : null),
    },
    deposits: {
      putOnAccount: async (d) => {
        w.credited.push(d);
        return { outcome: "on_account", storeCredit: "credited" };
      },
      handleCardTransaction: async (id) => void w.linkCalls.push(id),
      flagLateLink: async (link) => void w.linkCalls.push(`late:${link.status}`),
    },
    liveFrom: new Date("2026-11-26T08:00:00Z"),
    alert: async (a) => void w.alerts.push(a),
    logger: quiet,
    now: () => w.now,
  });
  return w;
}

test("a payment with a matching till sale is a sale, and nobody is bothered", async () => {
  const w = makeWorld({ sales: [sale()] });
  assert.deepEqual(await w.service.consider(txn()), { outcome: "sale", orderName: "#10" });
  assert.equal(w.credited.length, 0);
  assert.equal(w.alerts.length, 0);
});

test("one sale can't explain two card payments of the same amount", async () => {
  const w = makeWorld({ txns: [txn(), txn({ transactionId: "2" })], sales: [sale()] });
  await w.service.sweep();
  assert.deepEqual([...w.rows.values()].map((r) => r.state).sort(), ["no_sale", "sale"]);
});

test("a payment with no sale is never credited by itself; the unpaid order beside it is only a suggestion", async () => {
  const w = makeWorld({
    sales: [sale({ payments: [], owingCents: 1109213, customer: ALAN, at: ago(114).toISOString() })],
  });
  assert.deepEqual(await w.service.consider(txn()), { outcome: "no_sale" });
  const row = w.rows.get("1");
  assert.equal(row.suggested_customer_name, "Alan Marsh");
  assert.match(row.suggested_why, /#10/);
  assert.equal(w.credited.length, 0);
  assert.equal(w.alerts.length, 1);
  assert.match(w.alerts[0].title, /\$1,000\.00/);
  await w.service.sweep();
  assert.equal(w.alerts.length, 1, "one alert per payment");
});

test("a fresh payment waits for its sale to be rung in before anyone is asked", async () => {
  const w = makeWorld();
  const fresh = txn({ paidAt: ago(10) });
  assert.equal((await w.service.consider(fresh)).outcome, "waiting");
  assert.equal(w.alerts.length, 0);
  w.sales = [sale({ at: ago(2).toISOString() })];
  assert.equal((await w.service.consider(fresh)).outcome, "sale");
});

test("a sale rung in late clears the flag", async () => {
  const w = makeWorld();
  await w.service.consider(txn());
  assert.equal(w.rows.get("1").state, "no_sale");
  w.sales = [sale({ at: ago(1).toISOString() })];
  await w.service.sweep();
  assert.equal(w.rows.get("1").state, "sale");
});

test("an invoice that says deposit goes straight on the account of the one customer it names", async () => {
  const w = makeWorld({
    invoices: { INV1: depositInvoice },
    contact: { name: "Priya", phones: ["250-555-0133"], email: null },
    byContact: [PRIYA],
  });
  assert.equal((await w.service.consider(txn())).outcome, "deposit");
  assert.deepEqual(w.credited, [
    {
      transactionId: "1",
      invoiceNumber: "INV1",
      amountCents: 100000,
      customerId: PRIYA.id,
      customerName: "Priya Nair",
      phone: "+12505550133",
      note: "Marin Rift Zone",
    },
  ]);
});

test("a deposit from more than three days ago is never credited without a person", async () => {
  const old = txn({ paidAt: ago(60 * 24 * 12) });
  const w = makeWorld({
    txns: [old],
    invoices: { INV1: depositInvoice },
    contact: { name: "P", phones: ["250-555-0133"], email: null },
    byContact: [PRIYA],
  });
  await w.service.sweep();
  assert.equal(w.rows.get("1").state, "needs_customer");
  assert.equal(w.rows.get("1").suggested_customer_name, "Priya Nair");
  assert.equal(w.credited.length, 0);

  const link = makeWorld({ txns: [old] });
  link.links.INV1 = { status: "pending" };
  await link.service.sweep();
  assert.deepEqual(link.linkCalls, ["late:pending"]);
});

test("contact details the API token can't read mean a person decides, not a payment stuck forever", async () => {
  const w = makeWorld({ invoices: { INV1: depositInvoice } });
  w.payments.getCustomerByCode = async () => {
    throw Object.assign(new Error("403"), { status: 403 });
  };
  assert.equal((await w.service.consider(txn())).outcome, "needs_customer");
});

test("two customers sharing the contact details, or none, goes to a person", async () => {
  for (const byContact of [[PRIYA, ALAN], []]) {
    const w = makeWorld({
      invoices: { INV1: depositInvoice },
      contact: { name: "P", phones: ["250-555-0133"], email: null },
      byContact,
    });
    assert.equal((await w.service.consider(txn())).outcome, "needs_customer");
    assert.equal(w.credited.length, 0);
  }
});

test("a name on a card is never enough to credit anyone", async () => {
  const w = makeWorld({ invoices: { INV1: depositInvoice }, byName: ALAN });
  assert.equal((await w.service.consider(txn({ cardName: "MARSH ALAN" }))).outcome, "needs_customer");
  assert.equal(w.rows.get("1").suggested_customer_name, "Alan Marsh");
  assert.equal(w.credited.length, 0);
});

test("a deposit also rung up in POS is left to POS, even if it's rung up a few minutes later", async () => {
  const w = makeWorld({
    invoices: { INV1: depositInvoice },
    contact: { name: "P", phones: ["250-555-0133"], email: null },
    byContact: [PRIYA],
  });
  const fresh = txn({ paidAt: ago(3) });
  assert.equal((await w.service.consider(fresh)).outcome, "waiting");
  w.sales = [sale({ at: NOW.toISOString(), hasDeposit: true })];
  assert.equal((await w.service.consider(fresh)).outcome, "sale");
  assert.equal(w.credited.length, 0);
});

test("an unrelated sale for the same amount doesn't swallow a payment that says it's a deposit", async () => {
  const w = makeWorld({
    invoices: { INV1: depositInvoice },
    contact: { name: "P", phones: ["250-555-0133"], email: null },
    byContact: [PRIYA],
    sales: [sale()],
  });
  assert.equal((await w.service.consider(txn())).outcome, "deposit");
});

test("declined, non-CAD, refund-type and pre-go-live payments are ignored", async () => {
  const w = makeWorld();
  for (const over of [
    { status: "DECLINED" },
    { type: "preauth" },
    { type: "refund" },
    { currency: "USD" },
    { amountCents: 0 },
    { amountCents: null },
    { paidAt: new Date("2026-11-20T00:00:00Z") },
  ]) {
    assert.equal((await w.service.consider(txn(over))).outcome, "ignored", JSON.stringify(over));
  }
  assert.equal(w.rows.size, 0);
});

test("old payments found on the first look-back are listed without buzzing anyone", async () => {
  const w = makeWorld({ txns: [txn({ paidAt: ago(60 * 24 * 9) })] });
  await w.service.sweep();
  assert.equal(w.rows.get("1").state, "no_sale");
  assert.equal(w.alerts.length, 0);
  assert.ok(w.listedSince < ago(60 * 24 * 30));
  await w.service.sweep();
  assert.ok(w.listedSince > ago(60 * 24 * 3), "only the first pass looks back that far");
});

test("a text link's payment is handed to the text-link code, once, and never counted twice", async () => {
  const w = makeWorld();
  w.links.INV1 = { status: "pending" };
  await w.service.sweep();
  assert.deepEqual(w.linkCalls, ["1"]);
  w.links.INV1 = { status: "paid" };
  await w.service.sweep();
  assert.deepEqual(w.linkCalls, ["1"]);
  assert.equal(w.rows.size, 0);
});

test("one payment that can't be read doesn't stop the rest, and the look-back isn't marked done", async () => {
  const w = makeWorld({ txns: [txn(), txn({ transactionId: "2", invoiceNumber: "BAD" })], sales: [sale()] });
  const real = w.payments.getInvoiceByNumber;
  w.payments.getInvoiceByNumber = async (n) => {
    if (n === "BAD") throw new Error("down");
    return real(n);
  };
  const r = await w.service.sweep();
  assert.equal(r.failed, 1);
  assert.equal(w.rows.get("1").state, "sale");
  assert.equal(w.settings.card_payments_backfilled, undefined);
});

test("staff can only credit a customer Shopify has, and only once", async () => {
  const w = makeWorld();
  await w.service.consider(txn());
  await assert.rejects(
    w.service.putOnAccount({ transactionId: "1", customerId: "gid://shopify/Customer/999", by: "B" }),
    /Pick/,
  );
  await assert.rejects(w.service.putOnAccount({ transactionId: "1", customerId: "1 OR 1=1", by: "B" }), /Pick/);
  await w.service.putOnAccount({ transactionId: "1", customerId: ALAN.id, note: " Wild \n LT ", by: "Brian" });
  assert.equal(w.credited[0].note, "Wild LT");
  assert.equal(w.rows.get("1").decided_by, "Brian");
  await assert.rejects(w.service.putOnAccount({ transactionId: "1", customerId: ALAN.id, by: "B" }), /already dealt/);
  await assert.rejects(w.service.notADeposit({ transactionId: "1", by: "B" }), /already dealt/);
  await assert.rejects(w.service.notADeposit({ transactionId: "404", by: "B" }), /isn't on the list/);
});

test("reading what an invoice is for", () => {
  assert.equal(saysDeposit(plainInvoice), false);
  assert.equal(saysDeposit(null), false);
  assert.equal(saysDeposit({ lines: [{ sku: "deposit", description: "x" }] }), true);
  assert.equal(saysDeposit({ lines: [], notes: "10% DEPOSIT on Rallon" }), true);
  assert.equal(depositNote({ lines: [{ sku: "", description: "Deposit for  Orbea Wild" }] }), "Orbea Wild");
  assert.equal(depositNote(depositInvoice), "Marin Rift Zone");
});

test("the nearest sale in time wins, and far-off ones don't count", () => {
  const near = sale({ name: "#near", payments: [{ ref: "a", cents: 100000 }], at: ago(121).toISOString() });
  const far = sale({ name: "#far", payments: [{ ref: "b", cents: 100000 }], at: ago(60).toISOString() });
  const q = { amountCents: 100000, paidAt: ago(120) };
  assert.equal(findSale({ ...q, sales: [far, near] }).orderName, "#near");
  assert.equal(findSale({ ...q, sales: [far, near], taken: new Set(["a"]) }).orderName, "#far");
  assert.equal(findSale({ ...q, sales: [sale({ at: ago(120 + 400).toISOString() })] }), null);
  assert.equal(
    findUnpaidOrder({ ...q, sales: [sale({ owingCents: 5000 })] }),
    null,
    "a deposit can't be more than is owing",
  );
});

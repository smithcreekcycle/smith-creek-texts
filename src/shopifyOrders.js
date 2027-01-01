// Shopify reads and writes for customers and orders. Thin wrappers: each
// function is one Admin API call and returns plain data. Decisions about what
// to do with that data live in deposits.js and storeCredit.js.

const { adminGraphQL, ShopifyApiError } = require("./shopify");
const { normalizePhone } = require("./phone");
const { parseMoneyToCents, centsToAmount } = require("./money");

const CURRENCY = "CAD";

// A deposit order with more lines than this is not something a bike shop
// rings up; storeCredit.js sends it to a person instead of guessing.
const MAX_ORDER_LINES = 50;

// ---- Customers -------------------------------------------------------------

async function findCustomerByPhone(phone) {
  const e164 = normalizePhone(phone);
  if (!e164) return null;
  const data = await adminGraphQL(
    `query FindCustomerByPhone($q: String!) {
      customers(first: 1, query: $q) { nodes { id } }
    }`,
    // normalizePhone only ever returns "+" and digits, so this can't smuggle
    // extra search terms into the query.
    { q: `phone:${e164}` },
  );
  const nodes = data.customers && data.customers.nodes;
  return nodes && nodes.length ? nodes[0] : null;
}

// Store credit belongs to a customer, so a deposit paid from a number Shopify
// has never seen needs a customer record to hold it. Created with the phone
// number only: no marketing consent of any kind is set or implied.
async function createCustomerForPhone(phone) {
  const e164 = normalizePhone(phone);
  if (!e164) throw new ShopifyApiError("Not a usable phone number", { applied: "no", retryable: false });
  const data = await adminGraphQL(
    `mutation CreateDepositCustomer($input: CustomerInput!) {
      customerCreate(input: $input) {
        customer { id }
        userErrors { field message }
      }
    }`,
    {
      input: {
        phone: e164,
        tags: ["deposit-by-text"],
        note: "Created automatically when a deposit was paid by text link. Add their name when you know it.",
      },
    },
  );
  const result = data.customerCreate;
  if (result && result.customer) return result.customer;
  throw new ShopifyApiError("Shopify wouldn't create a customer for that phone number", {
    applied: "no",
    retryable: false,
    code: "CUSTOMER_CREATE_REFUSED",
  });
}

async function findOrCreateCustomerByPhone(phone) {
  const existing = await findCustomerByPhone(phone);
  if (existing) return existing;
  try {
    return await createCustomerForPhone(phone);
  } catch (err) {
    // Most likely someone created the same customer a moment ago (the number
    // is "already taken"). One more look settles it.
    if (err.code !== "CUSTOMER_CREATE_REFUSED") throw err;
    const again = await findCustomerByPhone(phone);
    if (again) return again;
    throw err;
  }
}

// Every customer these contact details belong to (usually none or one). Only
// exact matches count: Shopify's search is looser than that.
async function findCustomersByContact({ phones = [], email = null }) {
  const wantedPhones = new Set(phones.map(normalizePhone).filter(Boolean));
  // The address goes inside a search query, so only plain ones are used.
  const wantedEmail = /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,190}$/.test(String(email || ""))
    ? String(email).toLowerCase()
    : null;
  const terms = [...wantedPhones].map((p) => `phone:${p}`);
  if (wantedEmail) terms.push(`email:"${wantedEmail}"`);
  if (terms.length === 0) return [];
  const data = await adminGraphQL(
    `query CustomersByContact($q: String!) {
      customers(first: 10, query: $q) {
        nodes { id displayName defaultPhoneNumber { phoneNumber } defaultEmailAddress { emailAddress } }
      }
    }`,
    { q: terms.join(" OR ") },
  );
  return ((data.customers && data.customers.nodes) || [])
    .map((c) => ({
      id: c.id,
      name: c.displayName || null,
      phone: c.defaultPhoneNumber ? normalizePhone(c.defaultPhoneNumber.phoneNumber) : null,
      email: c.defaultEmailAddress ? String(c.defaultEmailAddress.emailAddress || "").toLowerCase() : null,
    }))
    .filter((c) => (c.phone && wantedPhones.has(c.phone)) || (wantedEmail && c.email === wantedEmail))
    .map(({ id, name, phone }) => ({ id, name, phone }));
}

// ---- Orders ----------------------------------------------------------------

// Payments Shopify took itself, or that never touched the card terminal.
// They can't be the other half of a terminal payment.
const NOT_TERMINAL_GATEWAYS = new Set(["shopify_payments", "shopify_store_credit", "gift_card", "paypal"]);

// Orders sold within `windowMs` of a moment, with each payment on them that
// could have gone through the card terminal. POS has no tender for the
// terminal, so those show up as "cash" and the like.
async function listSalesAround({ at, windowMs, depositSku }) {
  const from = new Date(at.getTime() - windowMs).toISOString();
  const to = new Date(at.getTime() + windowMs).toISOString();
  const data = await adminGraphQL(
    `query SalesAround($q: String!) {
      orders(first: 100, query: $q, sortKey: PROCESSED_AT) {
        nodes {
          id name test cancelledAt processedAt displayFinancialStatus
          customer { id displayName }
          totalOutstandingSet { shopMoney { amount } }
          transactions(first: 20) { id kind status gateway amountSet { shopMoney { amount } } }
          lineItems(first: 20) { nodes { sku } }
        }
      }
    }`,
    { q: `processed_at:>='${from}' processed_at:<='${to}'` },
  );
  const cents = (bag) => parseMoneyToCents(bag && bag.shopMoney && bag.shopMoney.amount);
  const wanted = String(depositSku || "").toUpperCase();
  return ((data.orders && data.orders.nodes) || [])
    .filter((o) => !o.test && !o.cancelledAt)
    .map((o) => ({
      id: o.id,
      name: o.name,
      at: o.processedAt,
      customer: o.customer ? { id: o.customer.id, name: o.customer.displayName || null } : null,
      owingCents: cents(o.totalOutstandingSet) || 0,
      hasDeposit: ((o.lineItems && o.lineItems.nodes) || []).some(
        (l) => String(l.sku || "").trim().toUpperCase() === wanted,
      ),
      payments: terminalPayments(o),
    }));

  function terminalPayments(o) {
    const mine = (o.transactions || [])
      .filter((t) => t.status === "SUCCESS" && !NOT_TERMINAL_GATEWAYS.has(t.gateway))
      .map((t) => ({ ref: t.id, kind: t.kind, cents: cents(t.amountSet) }))
      .filter((t) => t.cents != null);
    const taken = mine.filter((t) => t.kind === "SALE" || t.kind === "CAPTURE");
    const list = taken.map(({ ref, cents: c }) => ({ ref, cents: c }));
    // A sale corrected at the till (rung at 798, 63 taken back) went through
    // the terminal for what was left.
    const refunded = mine.filter((t) => t.kind === "REFUND").reduce((sum, t) => sum + t.cents, 0);
    const net = taken.reduce((sum, t) => sum + t.cents, 0) - refunded;
    if (refunded > 0 && net > 0) list.push({ ref: `${o.id}#net`, cents: net });
    return list;
  }
}


// Records a deposit that was already paid through a text payment link as a
// paid Shopify order, so it sits in the customer's order history next to
// deposits taken in store. The line is named and SKU'd like the Customer
// Deposit item staff ring up in POS (so both show as one product in sales
// reports and in the books), and that SKU is what storeCredit.js looks for
// when it puts the money on the customer's account. Non-taxable: tax is
// charged on the full price when the goods are actually sold.
//
// `method` is how it was paid: "text_link", or "card" for a payment taken on
// the terminal or in the processor and put on account afterwards. That
// customer already has the terminal's receipt, possibly from weeks ago, so
// Shopify doesn't email them another.
async function createDepositOrder({
  customerId,
  amountCents,
  note,
  depositSku,
  provider,
  providerReference,
  method = "text_link",
}) {
  const byCard = method === "card";
  const amount = centsToAmount(amountCents);
  const money = { shopMoney: { amount, currencyCode: CURRENCY } };
  const line = {
    title: "Customer Deposit",
    sku: depositSku,
    quantity: 1,
    priceSet: money,
    requiresShipping: false,
    taxable: false,
  };
  if (note) line.properties = [{ name: "For", value: note }];

  const order = {
    currency: CURRENCY,
    note: `Deposit paid by ${byCard ? "card" : "text payment link"} (${provider} reference ${providerReference})${note ? ` - ${note}` : ""}`,
    tags: ["customer-deposit", byCard ? "deposit-by-card" : "deposit-by-text"],
    lineItems: [line],
    transactions: [{ kind: "SALE", status: "SUCCESS", gateway: provider, amountSet: money }],
  };
  if (customerId) order.customer = { toAssociate: { id: customerId } };

  const data = await adminGraphQL(
    `mutation CreateDepositOrder($order: OrderCreateOrderInput!, $options: OrderCreateOptionsInput) {
      orderCreate(order: $order, options: $options) {
        order { id name }
        userErrors { field message }
      }
    }`,
    { order, options: { sendReceipt: !byCard, sendFulfillmentReceipt: false } },
  );
  const result = data.orderCreate;
  if (!result || !result.order) {
    const fields = ((result && result.userErrors) || []).map((e) => (e.field || []).join(".")).filter(Boolean);
    throw new ShopifyApiError(`Shopify refused the deposit order${fields.length ? ` (${fields.join(", ")})` : ""}`, {
      applied: "no",
      retryable: false,
      code: "ORDER_CREATE_REFUSED",
    });
  }
  return result.order;
}

const DEPOSIT_ORDER_FIELDS = `
  id
  name
  test
  cancelledAt
  processedAt
  updatedAt
  currencyCode
  displayFinancialStatus
  note
  customer { id }
  netPaymentSet { shopMoney { amount currencyCode } }
  lineItems(first: ${MAX_ORDER_LINES}) {
    pageInfo { hasNextPage }
    nodes {
      sku
      quantity
      currentQuantity
      originalTotalSet { shopMoney { amount } }
      discountAllocations { allocatedAmountSet { shopMoney { amount } } }
    }
  }
`;

// Flattens Shopify's order into just what the store-credit rules need, in
// integer cents. Anything that can't be read exactly comes back as null and
// sets `unreadable`, so the caller refuses to act rather than act on a guess.
function summarizeOrder(order) {
  let unreadable = false;
  const cents = (moneyBag) => {
    const value = parseMoneyToCents(moneyBag && moneyBag.shopMoney && moneyBag.shopMoney.amount);
    if (value == null) unreadable = true;
    return value;
  };
  const lines = ((order.lineItems && order.lineItems.nodes) || []).map((line) => {
    const original = cents(line.originalTotalSet);
    const discounts = (line.discountAllocations || []).reduce((sum, d) => {
      const value = cents(d.allocatedAmountSet);
      return sum + (value || 0);
    }, 0);
    return {
      sku: typeof line.sku === "string" ? line.sku.trim() : "",
      quantity: line.quantity,
      currentQuantity: line.currentQuantity,
      // What the customer was actually charged for this line.
      netCents: original == null ? null : Math.max(0, original - discounts),
    };
  });
  return {
    id: order.id,
    name: order.name,
    test: Boolean(order.test),
    cancelled: Boolean(order.cancelledAt),
    processedAt: order.processedAt,
    updatedAt: order.updatedAt,
    currency: order.currencyCode,
    financialStatus: order.displayFinancialStatus,
    note: order.note || "",
    customerId: order.customer ? order.customer.id : null,
    netPaymentCents: cents(order.netPaymentSet),
    lines,
    truncated: Boolean(order.lineItems && order.lineItems.pageInfo && order.lineItems.pageInfo.hasNextPage),
    unreadable,
  };
}

// The current truth about one order, straight from Shopify. Null if Shopify
// has no such order or won't show it to this app (orders older than 60 days
// need the read_all_orders scope).
async function getDepositOrder(orderId) {
  const data = await adminGraphQL(
    `query GetDepositOrder($id: ID!) {
      order(id: $id) { ${DEPOSIT_ORDER_FIELDS} }
    }`,
    { id: orderId },
  );
  return data.order ? summarizeOrder(data.order) : null;
}

// Staff type an order number ("#1234" or "1234"); Shopify's name search is
// fuzzy ("#2951" also finds "LS2951"), so only an exact match is returned.
async function findOrderIdByName(name) {
  const data = await adminGraphQL(
    `query FindOrderByName($q: String!) {
      orders(first: 10, query: $q) { nodes { id name } }
    }`,
    { q: `name:"${name}"` },
  );
  const nodes = (data.orders && data.orders.nodes) || [];
  const match = nodes.find((o) => o.name === name);
  return match ? match.id : null;
}

// Orders containing the deposit SKU that changed since `since` (and, if
// given, were sold on or after `soldSince`). The safety net behind the
// webhooks: anything missed while the app was asleep or restarting is found
// here.
async function listRecentDepositOrders({ sku, since, soldSince = null, limit = 50 }) {
  const terms = [`sku:${sku}`, `updated_at:>='${since.toISOString()}'`];
  if (soldSince) terms.push(`processed_at:>='${soldSince.toISOString()}'`);
  const data = await adminGraphQL(
    `query RecentDepositOrders($q: String!, $first: Int!) {
      orders(first: $first, query: $q, sortKey: UPDATED_AT, reverse: true) { nodes { id updatedAt } }
    }`,
    { q: terms.join(" "), first: limit },
  );
  return (data.orders && data.orders.nodes) || [];
}

module.exports = {
  CURRENCY,
  MAX_ORDER_LINES,
  findCustomerByPhone,
  createCustomerForPhone,
  findOrCreateCustomerByPhone,
  findCustomersByContact,
  listSalesAround,
  createDepositOrder,
  summarizeOrder,
  getDepositOrder,
  findOrderIdByName,
  listRecentDepositOrders,
};

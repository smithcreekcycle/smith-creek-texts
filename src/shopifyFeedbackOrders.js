// What the feedback loop reads from Shopify: one order in enough detail to
// decide whether its buyer should be asked how it went, and the orders that
// changed recently (for the sweep that covers missed webhooks). Read-only.

const { adminGraphQL } = require("./shopify");
const { normalizePhone } = require("./phone");
const { parseMoneyToCents } = require("./money");

const ORDER_FIELDS = `
  id name test cancelledAt processedAt sourceName tags requiresShipping
  displayFinancialStatus displayFulfillmentStatus
  currentTotalPriceSet { shopMoney { amount currencyCode } }
  fulfillments(first: 20) { createdAt status }
  lineItems(first: 50) { nodes { sku } }
  customer { id firstName displayName note defaultPhoneNumber { phoneNumber } }
`;

// One shape whatever Shopify sent, with nothing optional left undefined.
function simplify(order) {
  if (!order) return null;
  const money = order.currentTotalPriceSet && order.currentTotalPriceSet.shopMoney;
  const fulfilledTimes = (order.fulfillments || [])
    .filter((f) => f && f.createdAt && f.status !== "CANCELLED" && f.status !== "FAILURE" && f.status !== "ERROR")
    .map((f) => new Date(f.createdAt).toISOString())
    .sort();
  const c = order.customer;
  const rawPhone = c && c.defaultPhoneNumber ? c.defaultPhoneNumber.phoneNumber : null;
  return {
    id: order.id,
    name: order.name || null,
    test: Boolean(order.test),
    cancelled: Boolean(order.cancelledAt),
    processedAt: order.processedAt ? new Date(order.processedAt).toISOString() : null,
    source: order.sourceName || null,
    tags: Array.isArray(order.tags) ? order.tags : [],
    requiresShipping: Boolean(order.requiresShipping),
    paid: order.displayFinancialStatus === "PAID" || order.displayFinancialStatus === "PARTIALLY_REFUNDED",
    fulfilled: order.displayFulfillmentStatus === "FULFILLED",
    // The last thing to leave the shop is when the order was complete.
    fulfilledAt: fulfilledTimes.length ? fulfilledTimes[fulfilledTimes.length - 1] : null,
    totalCents: money ? parseMoneyToCents(money.amount) : null,
    currency: money ? money.currencyCode : null,
    skus: ((order.lineItems && order.lineItems.nodes) || []).map((l) => (l && l.sku ? String(l.sku).trim() : "")),
    customer: c
      ? {
          id: c.id,
          firstName: c.firstName || null,
          name: c.displayName || null,
          note: c.note || "",
          phone: rawPhone ? normalizePhone(rawPhone) : null,
        }
      : null,
  };
}

async function getOrder(orderId) {
  if (!/^gid:\/\/shopify\/Order\/\d{1,20}$/.test(String(orderId || ""))) return null;
  const data = await adminGraphQL(`query FeedbackOrder($id: ID!) { order(id: $id) { ${ORDER_FIELDS} } }`, {
    id: orderId,
  });
  return simplify(data && data.order);
}

// Paid orders that changed since `since`, newest change first. Shopify's
// order search can't filter by amount, so the caller checks the total.
async function listRecentlyChanged({ since, maxOrders = 200 }) {
  const iso = new Date(since).toISOString();
  const orders = [];
  let after = null;
  while (orders.length < maxOrders) {
    const data = await adminGraphQL(
      `query FeedbackSweep($q: String!, $after: String) {
        orders(first: 50, after: $after, sortKey: UPDATED_AT, reverse: true, query: $q) {
          nodes { ${ORDER_FIELDS} }
          pageInfo { hasNextPage endCursor }
        }
      }`,
      // The timestamp is quoted so its colons aren't read as search syntax.
      { q: `updated_at:>='${iso}' financial_status:paid`, after },
    );
    const page = data && data.orders;
    if (!page) break;
    for (const node of page.nodes || []) orders.push(simplify(node));
    if (!page.pageInfo || !page.pageInfo.hasNextPage) break;
    after = page.pageInfo.endCursor;
  }
  return orders.slice(0, maxOrders);
}

module.exports = { getOrder, listRecentlyChanged, simplify };

// What "Text receipt" reads from Shopify: one order's number, its receipt
// link, and the customer to send it to. Read-only.

const { adminGraphQL } = require("./shopify");
const { normalizePhone } = require("./phone");

// The order POS is showing (by its numeric ID). Null if there's no such
// order. The receipt link is Shopify's own order status page for the order,
// on the shop's domain - the same page Shopify's texted receipt opens.
async function orderForReceipt(numericId) {
  const id = String(numericId || "");
  if (!/^[0-9]{1,20}$/.test(id)) return null;
  const data = await adminGraphQL(
    `query PosReceiptOrder($id: ID!) {
      order(id: $id) {
        id name cancelledAt statusPageUrl
        customer { id firstName displayName defaultPhoneNumber { phoneNumber } }
      }
    }`,
    { id: `gid://shopify/Order/${id}` },
  );
  const order = data && data.order;
  if (!order) return null;
  const c = order.customer;
  const raw = c && c.defaultPhoneNumber && c.defaultPhoneNumber.phoneNumber;
  // Only ever a link on https, so nothing odd can be texted to a customer.
  const url = typeof order.statusPageUrl === "string" && /^https:\/\/[^\s]+$/.test(order.statusPageUrl);
  return {
    id: order.id,
    name: order.name || null,
    cancelled: Boolean(order.cancelledAt),
    receiptUrl: url ? order.statusPageUrl : null,
    customer: c
      ? { id: c.id, firstName: c.firstName || null, name: c.displayName || null, phone: raw ? normalizePhone(raw) : null }
      : null,
  };
}

module.exports = { orderForReceipt };

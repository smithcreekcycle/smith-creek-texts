// Shopify customer lookups for the inbox: names for the conversation list,
// the customer panel beside a conversation, and the "New text" search.
// Read-only.

const { adminGraphQL } = require("./shopify");
const { normalizePhone } = require("./phone");
const { parseMoneyToCents } = require("./money");
const { boundedCache } = require("./boundedCache");

// Names change rarely; the list asks for them every few seconds.
const NAME_CACHE_MS = 10 * 60 * 1000;
const nameCache = boundedCache(2000); // phone -> { at, value }

// The staff process records consent as a note on the customer:
//   "SMS consent: YES, 2026-11-26, in store, Brian"
// The last such line wins (a later "NO" cancels an earlier "YES").
function readConsentNote(note) {
  const matches = [...String(note || "").matchAll(/SMS consent:\s*(YES|NO)\b([^\n]*)/gi)];
  if (matches.length === 0) return null;
  const last = matches[matches.length - 1];
  return { agreed: last[1].toUpperCase() === "YES", detail: last[2].replace(/^[\s,]+/, "").trim() };
}

function adminBase() {
  const domain = String(process.env.SHOPIFY_STORE_DOMAIN || "").toLowerCase();
  return /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(domain) ? `https://${domain}/admin` : null;
}

function adminLink(kind, gid) {
  const base = adminBase();
  const id = /\/(\d+)$/.exec(String(gid || ""));
  return base && id ? `${base}/${kind}/${id[1]}` : null;
}

// Display names for a batch of phone numbers. Missing or failed lookups are
// simply absent; the list shows the number instead.
async function namesForPhones(phones) {
  const now = Date.now();
  const result = new Map();
  const wanted = [];
  for (const phone of phones) {
    const cached = nameCache.get(phone);
    if (cached && now - cached.at < NAME_CACHE_MS) {
      if (cached.value) result.set(phone, cached.value);
    } else if (normalizePhone(phone) === phone) {
      wanted.push(phone);
    }
  }
  for (let i = 0; i < wanted.length; i += 25) {
    const chunk = wanted.slice(i, i + 25);
    let nodes;
    try {
      const data = await adminGraphQL(
        `query InboxNames($q: String!) {
          customers(first: 50, query: $q) { nodes { id displayName defaultPhoneNumber { phoneNumber } } }
        }`,
        // normalizePhone guarantees "+" and digits only.
        { q: chunk.map((p) => `phone:${p}`).join(" OR ") },
      );
      nodes = (data.customers && data.customers.nodes) || [];
    } catch (err) {
      console.warn("[inbox] couldn't look up customer names", err.message);
      continue;
    }
    for (const phone of chunk) {
      const match = nodes.find((n) => n.defaultPhoneNumber && n.defaultPhoneNumber.phoneNumber === phone);
      const value = match ? { id: match.id, name: match.displayName } : null;
      nameCache.set(phone, { at: now, value });
      if (value) result.set(phone, value);
    }
  }
  return result;
}

// Everything the customer panel shows. Null when no customer has this phone.
async function customerPanel(phone) {
  if (normalizePhone(phone) !== phone) return null;
  const data = await adminGraphQL(
    `query InboxCustomer($q: String!) {
      customers(first: 5, query: $q) {
        nodes {
          id displayName createdAt note numberOfOrders
          amountSpent { amount }
          defaultPhoneNumber { phoneNumber }
          defaultEmailAddress { emailAddress }
          lastOrder { id name createdAt displayFinancialStatus displayFulfillmentStatus totalPriceSet { shopMoney { amount } } }
        }
      }
    }`,
    { q: `phone:${phone}` },
  );
  const nodes = (data.customers && data.customers.nodes) || [];
  const c = nodes.find((n) => n.defaultPhoneNumber && n.defaultPhoneNumber.phoneNumber === phone);
  if (!c) return null;
  nameCache.set(phone, { at: Date.now(), value: { id: c.id, name: c.displayName } });
  const last = c.lastOrder;
  return {
    id: c.id,
    name: c.displayName,
    email: c.defaultEmailAddress ? c.defaultEmailAddress.emailAddress : null,
    customerSince: c.createdAt,
    orders: parseInt(c.numberOfOrders || "0", 10) || 0,
    spentCents: parseMoneyToCents(c.amountSpent && c.amountSpent.amount),
    consent: readConsentNote(c.note),
    adminUrl: adminLink("customers", c.id),
    lastOrder: last
      ? {
          name: last.name,
          at: last.createdAt,
          payment: last.displayFinancialStatus,
          fulfillment: last.displayFulfillmentStatus,
          totalCents: parseMoneyToCents(last.totalPriceSet && last.totalPriceSet.shopMoney.amount),
          adminUrl: adminLink("orders", last.id),
        }
      : null,
  };
}

// "New text": find customers by name, email or phone. The search text is
// reduced to characters a name, email or phone number can contain, so it
// can't carry Shopify search operators.
async function searchCustomers(text) {
  const cleaned = String(text || "")
    .replace(/[^\p{L}\p{N}@.+\-' ]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 60);
  if (cleaned.length < 2) return [];
  const asPhone = normalizePhone(cleaned);
  const query = asPhone ? `phone:${asPhone}` : cleaned;
  const data = await adminGraphQL(
    `query InboxSearch($q: String!) {
      customers(first: 10, query: $q) { nodes { id displayName note defaultPhoneNumber { phoneNumber } } }
    }`,
    { q: query },
  );
  return ((data.customers && data.customers.nodes) || []).map((c) => ({
    id: c.id,
    name: c.displayName,
    phone: c.defaultPhoneNumber ? c.defaultPhoneNumber.phoneNumber : null,
    consent: readConsentNote(c.note),
  }));
}

// The customer POS is showing (by its numeric ID): name and the phone number
// to text. Null if there's no such customer.
async function customerById(numericId) {
  const id = String(numericId || "");
  if (!/^[0-9]{1,20}$/.test(id)) return null;
  const data = await adminGraphQL(
    `query PosCustomer($id: ID!) {
      customer(id: $id) { id displayName defaultPhoneNumber { phoneNumber } }
    }`,
    { id: `gid://shopify/Customer/${id}` },
  );
  const c = data && data.customer;
  if (!c) return null;
  const raw = c.defaultPhoneNumber && c.defaultPhoneNumber.phoneNumber;
  return { name: c.displayName || null, phone: raw ? normalizePhone(raw) : null };
}

module.exports = { namesForPhones, customerPanel, searchCustomers, readConsentNote, customerById };

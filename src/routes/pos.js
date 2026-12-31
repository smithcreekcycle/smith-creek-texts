// The API behind the "Texts" button in Shopify POS.
//
// The POS extension can't use the web app's login cookie, so these routes
// don't use sessions at all. Every request must carry the session token POS
// signs with this app's client secret (src/posAuth.js). That proves it came
// from this app's extension, inside this store's POS, from a Shopify account
// that has been given access to the app. Same geo rule as the staff pages.
//
// It's deliberately narrower than the web inbox: list, read, reply (with
// saved replies and the consent check), mark read, and text an order's
// receipt link. No photos, pay links, notes or settings - those stay in the
// web app.

const express = require("express");
const rateLimit = require("express-rate-limit");
const { z } = require("zod");
const auth = require("../auth");
const { verifySessionToken, PosAuthError } = require("../posAuth");
const { customerById } = require("../shopifyCustomers");
const { orderForReceipt } = require("../shopifyReceipts");
const asyncHandler = require("./asyncHandler");

// Where POS extension requests come from, per Shopify's docs.
const POS_ORIGINS = new Set(["https://cdn.shopify.com", "https://extensions.shopifycdn.com"]);

const posReadLimiter = rateLimit({ windowMs: 60 * 1000, max: 240, standardHeaders: true, legacyHeaders: false });
const posWriteLimiter = rateLimit({ windowMs: 60 * 1000, max: 40, standardHeaders: true, legacyHeaders: false });

const phoneField = z.string().max(40);
const schemas = {
  send: z.object({
    phone: phoneField,
    body: z.string().max(2000),
    consentMethod: z.enum(["in_store", "phone"]).nullable().optional(),
    staffName: z.string().max(40).nullable().optional(),
  }),
  phone: z.object({ phone: phoneField }),
  receipt: z.object({
    orderId: z.union([z.string(), z.number()]).transform((v) => String(v)),
    consentMethod: z.enum(["in_store", "phone"]).nullable().optional(),
    staffName: z.string().max(40).nullable().optional(),
  }),
};

// A second tap on "Send receipt" inside this window is a double tap, not a
// second request.
const RECEIPT_REPEAT_MS = 60_000;

// The receipt text. Written to the brand guide's rules for texts: short, no
// emoji, names the shop, says how to stop.
function receiptText({ firstName, orderName, receiptUrl }) {
  const first = /^[\p{L}][\p{L}'-]{1,24}$/u.test(String(firstName || "")) ? firstName : null;
  const hello = first ? `Hi ${first}, it's Smith Creek Cycle.` : "Hi, it's Smith Creek Cycle.";
  const which = orderName ? ` for order ${orderName}` : "";
  return `${hello} Here's your receipt${which}: ${receiptUrl}\nReply STOP to opt out.`;
}

function previewOf(last) {
  if (!last) return "";
  const text =
    last.kind === "voicemail" ? "Voicemail" : String(last.body || "").trim() || (last.numMedia ? "Photo" : "");
  return (last.inbound ? "" : "You: ") + text.slice(0, 120);
}

function posCors(req, res, next) {
  const origin = req.get("origin");
  if (origin && POS_ORIGINS.has(origin)) {
    res.set("Access-Control-Allow-Origin", origin);
    res.set("Access-Control-Allow-Headers", "Authorization, Content-Type");
    res.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.set("Access-Control-Max-Age", "600");
  }
  res.set("Vary", "Origin");
  res.set("Cache-Control", "no-store");
  if (req.method === "OPTIONS") return res.status(204).end();
  return next();
}

function createPosRouter({
  db,
  inbox,
  verify = verifySessionToken,
  lookupCustomer = customerById,
  lookupOrder = orderForReceipt,
  now = () => Date.now(),
}) {
  const router = express.Router();
  router.use("/api/pos", posCors);

  // Order id -> when its receipt was last texted from POS. Only there to
  // catch a double tap; it doesn't need to survive a restart.
  const recentReceipts = new Map();

  function refuse(message, code) {
    const err = new Error(message);
    err.expose = true;
    err.code = code || null;
    return err;
  }

  // The order on the POS screen, checked for everything a receipt needs.
  async function receiptOrder(rawId) {
    const id = String(rawId == null ? "" : rawId);
    if (!/^[0-9]{1,20}$/.test(id)) throw refuse("No order to send a receipt for.", "no_order");
    const order = await lookupOrder(id);
    if (!order) throw refuse("Couldn't find that order in Shopify. Give it a few seconds and try again.", "no_order");
    if (order.cancelled) throw refuse("This order was cancelled, so there's no receipt to send.", "cancelled");
    if (!order.receiptUrl) throw refuse("Shopify didn't give a receipt link for this order.", "no_link");
    if (!order.customer) {
      throw refuse(
        "There's no customer on this order. Add the customer to the order in POS, then send the receipt.",
        "no_customer",
      );
    }
    if (!order.customer.phone) {
      throw refuse(
        `${order.customer.name || "This customer"} has no mobile number in Shopify. Add one to their profile, then send the receipt.`,
        "no_phone",
      );
    }
    return { id, order };
  }

  function requirePosToken(req, res, next) {
    const header = String(req.get("authorization") || "");
    const match = /^Bearer ([A-Za-z0-9._-]+)$/.exec(header);
    try {
      if (!match) throw new PosAuthError("missing");
      req.pos = verify(match[1], {
        clientId: process.env.SHOPIFY_CLIENT_ID,
        clientSecret: process.env.SHOPIFY_CLIENT_SECRET,
        shopDomain: process.env.SHOPIFY_STORE_DOMAIN,
      });
      return next();
    } catch (err) {
      const reason = err instanceof PosAuthError ? err.reason : "error";
      if (reason !== "missing" && reason !== "expired") console.warn("[pos] rejected a request", { reason });
      return res.status(401).json({ error: "POS couldn't prove it's allowed to use Texts. Reopen it and try again." });
    }
  }

  function api(handler) {
    return asyncHandler(async (req, res) => {
      try {
        const result = await handler(req, res);
        if (!res.headersSent) res.json(result === undefined ? { ok: true } : result);
      } catch (err) {
        if (err && err.expose) return res.status(400).json({ error: err.message, code: err.code || null });
        console.error("[pos] request failed", { path: req.path, error: err && err.message });
        res.status(500).json({ error: "Something went wrong. Try again in a moment." });
      }
    });
  }

  function body(schema, req) {
    const parsed = schema.safeParse(req.body || {});
    if (!parsed.success) {
      const err = new Error("That request was missing something or had something unexpected in it.");
      err.expose = true;
      throw err;
    }
    return parsed.data;
  }

  // Who the text goes out as: a name from Settings > Team, or "POS".
  async function senderName(requested) {
    if (requested) {
      const staff = await db.getStaffMembers();
      if (staff.some((s) => s.name === requested)) return requested;
    }
    return "POS";
  }

  const guard = [auth.requireCanada, requirePosToken];
  const read = [...guard, posReadLimiter];
  const write = [...guard, posWriteLimiter];

  // The tile's number: conversations waiting on the shop.
  router.get(
    "/api/pos/summary",
    ...read,
    api(async () => {
      const { counts } = await inbox.listConversations({ filter: "all" });
      return { needsReply: counts.needsReply || 0, unread: counts.unread || 0 };
    }),
  );

  router.get(
    "/api/pos/conversations",
    ...read,
    api(async (req) => {
      const filter = req.query.filter === "needs_reply" ? "needs_reply" : "all";
      const search = typeof req.query.q === "string" ? req.query.q.slice(0, 60) : "";
      const { conversations, counts } = await inbox.listConversations({ filter, search });
      return {
        counts,
        conversations: conversations.slice(0, 50).map((c) => ({
          phone: c.phone,
          name: c.name || null,
          preview: previewOf(c.last),
          at: c.lastAt,
          needsReply: Boolean(c.needsReply),
          unread: Boolean(c.unread),
          optedOut: Boolean(c.optedOut),
        })),
      };
    }),
  );

  // The customer open in POS (customer screen or the order's customer).
  router.get(
    "/api/pos/customer",
    ...read,
    api(async (req) => {
      const id = typeof req.query.id === "string" ? req.query.id : "";
      if (!/^[0-9]{1,20}$/.test(id)) {
        const err = new Error("No customer to text.");
        err.expose = true;
        throw err;
      }
      const customer = await lookupCustomer(id);
      if (!customer) {
        const err = new Error("Couldn't find that customer in Shopify.");
        err.expose = true;
        throw err;
      }
      return customer;
    }),
  );

  router.get(
    "/api/pos/thread",
    ...read,
    api(async (req) => {
      const t = await inbox.getThread(typeof req.query.phone === "string" ? req.query.phone : "");
      const shopify = t.consent.shopify;
      return {
        phone: t.phone,
        name: t.customer && !t.customer.error ? t.customer.name || null : null,
        optedOut: Boolean(t.optedOut),
        needsConsent: !(t.hasHistory || t.consent.app || (shopify && shopify.agreed)),
        saidNo: Boolean(shopify && shopify.agreed === false),
        items: t.items
          .filter((i) => i.type === "text" || i.type === "note" || i.type === "voicemail")
          .slice(-60)
          .map((i) =>
            i.type === "text"
              ? {
                  type: "text",
                  id: i.sid,
                  at: i.at,
                  inbound: i.inbound,
                  body: i.body || "",
                  photos: i.media.length,
                  from: i.from,
                  kind: i.kind,
                  failed: i.status === "failed" || i.status === "undelivered",
                }
              : i.type === "note"
                ? { type: "note", id: String(i.id), at: i.at, body: i.body, from: i.from }
                : { type: "voicemail", id: i.id, at: i.at, seconds: i.seconds },
          ),
      };
    }),
  );

  router.get(
    "/api/pos/saved-replies",
    ...read,
    api(async () => ({
      replies: (await db.getSavedReplies()).map((r) => ({ id: r.id, title: r.title, body: r.body })),
    })),
  );

  router.get(
    "/api/pos/staff",
    ...read,
    api(async () => ({ staff: (await db.getStaffMembers()).map((s) => s.name) })),
  );

  router.post(
    "/api/pos/send",
    ...write,
    api(async (req) => {
      const d = body(schemas.send, req);
      const staffName = await senderName(d.staffName);
      const result = await inbox.sendText({
        phone: d.phone,
        body: d.body,
        consentMethod: d.consentMethod || null,
        staffName,
      });
      console.log("[pos] text sent from POS", { staffName, posUser: req.pos.userId });
      return result;
    }),
  );

  router.post(
    "/api/pos/read",
    ...write,
    api(async (req) => inbox.markRead(body(schemas.phone, req).phone)),
  );

  // "Text receipt": what will be sent and to whom, shown before staff send.
  router.get(
    "/api/pos/receipt",
    ...read,
    api(async (req) => {
      const { order } = await receiptOrder(typeof req.query.orderId === "string" ? req.query.orderId : "");
      const t = await inbox.getThread(order.customer.phone);
      const shopify = t.consent.shopify;
      return {
        orderName: order.name,
        customerName: order.customer.name,
        phone: order.customer.phone,
        optedOut: Boolean(t.optedOut),
        needsConsent: !(t.hasHistory || t.consent.app || (shopify && shopify.agreed)),
        saidNo: Boolean(shopify && shopify.agreed === false),
        message: receiptText({
          firstName: order.customer.firstName,
          orderName: order.name,
          receiptUrl: "(receipt link)",
        }),
      };
    }),
  );

  // Sends it. The number always comes from the order's customer in Shopify,
  // never from the request, and goes through the same consent and STOP
  // rules as any other text (inbox.sendText).
  router.post(
    "/api/pos/receipt",
    ...write,
    api(async (req) => {
      const d = body(schemas.receipt, req);
      const { id, order } = await receiptOrder(d.orderId);
      const last = recentReceipts.get(id);
      if (last && now() - last < RECEIPT_REPEAT_MS) {
        throw refuse("This receipt was texted a moment ago. Wait a minute before sending it again.", "just_sent");
      }
      const staffName = await senderName(d.staffName);
      // Claimed before the send, so two taps landing together can't both go.
      recentReceipts.set(id, now());
      let result;
      try {
        result = await inbox.sendText({
          phone: order.customer.phone,
          body: receiptText({
            firstName: order.customer.firstName,
            orderName: order.name,
            receiptUrl: order.receiptUrl,
          }),
          consentMethod: d.consentMethod || null,
          staffName,
          kind: "receipt",
        });
      } catch (err) {
        recentReceipts.delete(id);
        throw err;
      }
      for (const [key, at] of recentReceipts) if (now() - at > RECEIPT_REPEAT_MS) recentReceipts.delete(key);
      console.log("[pos] receipt texted from POS", { staffName, posUser: req.pos.userId, order: order.name });
      return { sid: result.sid, phone: order.customer.phone };
    }),
  );

  return router;
}

module.exports = { createPosRouter, POS_ORIGINS, receiptText };

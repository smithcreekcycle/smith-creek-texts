// The inbox screens and the JSON API they use. Every page and API route is
// geo-restricted and needs a logged-in session; every state-changing route
// also needs the session's CSRF token (as a form field or X-CSRF-Token).
//
// The one public route is GET /m/<token>: Twilio has to download a photo
// staff attach to a text, and can't log in. Tokens are 256-bit random,
// expire after a week, and only ever serve the image that was uploaded.

const express = require("express");
const rateLimit = require("express-rate-limit");
const { z } = require("zod");
const asyncHandler = require("./asyncHandler");
const auth = require("../auth");
const security = require("../security");
const appViews = require("../appViews");
const { createFrame, formatNumber } = require("../appFrame");
const { sendPaymentLinkSchema, validate } = require("../validation");
const { normalizePhone } = require("../phone");

const staffOnly = [auth.requireCanada, auth.requireAuth];

// The inbox polls every few seconds while it's open; that's well within this.
const inboxReadLimiter = rateLimit({ windowMs: 60 * 1000, max: 400, standardHeaders: true, legacyHeaders: false });
// Sending is a person pressing a button.
const inboxWriteLimiter = rateLimit({ windowMs: 60 * 1000, max: 60, standardHeaders: true, legacyHeaders: false });

const phoneField = z.string().max(40);
const schemas = {
  phone: z.object({ phone: phoneField }),
  send: z.object({
    phone: phoneField,
    body: z.string().max(2000).optional().default(""),
    mediaToken: z.string().max(64).nullable().optional(),
    consentMethod: z.enum(["in_store", "phone"]).nullable().optional(),
  }),
  schedule: z.object({
    phone: phoneField,
    body: z.string().max(2000).optional().default(""),
    mediaToken: z.string().max(64).nullable().optional(),
    consentMethod: z.enum(["in_store", "phone"]).nullable().optional(),
    sendAt: z.string().max(40),
  }),
  cancel: z.object({ phone: phoneField, id: z.number().int().positive() }),
  note: z.object({ phone: phoneField, body: z.string().max(2000) }),
  assign: z.object({ phone: phoneField, staffName: z.string().max(40).nullable() }),
  me: z.object({ staffName: z.string().max(40) }),
  name: z.object({ name: z.string().trim().min(1).max(40) }),
  reply: z.object({ title: z.string().trim().min(1).max(60), body: z.string().trim().min(1).max(1000) }),
  id: z.object({ id: z.coerce.number().int().positive() }),
  // One form per automation (channel + enabled) and one for the review link.
  feedback: z.union([
    z.object({ channel: z.enum(["instore", "online"]), enabled: z.enum(["on", "off"]) }),
    z.object({ reviewAsk: z.enum(["tens", "everyone"]) }),
  ]),
};

function createInboxRouter({ db, inbox, twilioMessages, client, feedback = null }) {
  const router = express.Router();

  const { shell, currentStaff } = createFrame({ db, twilioMessages });

  // JSON responses for the inbox. Errors written for staff (InboxError,
  // DepositError) are shown as-is; anything else is logged, not shown.
  function api(handler) {
    return asyncHandler(async (req, res) => {
      try {
        const result = await handler(req, res);
        if (!res.headersSent) res.json(result === undefined ? { ok: true } : result);
      } catch (err) {
        if (err && err.expose) {
          return res.status(400).json({ error: err.message, code: err.code || null });
        }
        console.error("[inbox] request failed", { path: req.path, error: err && err.message });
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

  const read = [...staffOnly, inboxReadLimiter];
  const write = [...staffOnly, inboxWriteLimiter, security.verifyCsrf];

  // ---- Pages ----

  router.get("/", staffOnly, (_req, res) => res.redirect("/inbox"));
  router.get("/inbox/needs-reply", staffOnly, (_req, res) => res.redirect("/inbox?filter=needs_reply"));

  router.get(
    "/inbox",
    staffOnly,
    asyncHandler(async (req, res) => res.type("html").send(appViews.inboxPage(await shell(req)))),
  );
  router.get(
    "/workshop",
    staffOnly,
    asyncHandler(async (req, res) => res.type("html").send(appViews.workshopPage(await shell(req)))),
  );
  router.get(
    "/automations",
    staffOnly,
    asyncHandler(async (req, res) => {
      const base = await shell(req);
      let summary = null;
      if (feedback) {
        try {
          summary = await feedback.summary();
        } catch (err) {
          console.error("[automations] couldn't load the feedback summary", err.message);
        }
      }
      const notice = typeof req.query.notice === "string" ? req.query.notice : null;
      res.type("html").send(appViews.automationsPage(base, { feedback: summary, notice }));
    }),
  );

  // The two feedback switches, and who is sent the Google review link.
  router.post(
    "/automations/feedback",
    ...staffOnly,
    security.staffActionLimiter,
    security.verifyCsrf,
    asyncHandler(async (req, res) => {
      const parsed = schemas.feedback.safeParse(req.body || {});
      if (!feedback || !parsed.success) return res.redirect("/automations?notice=invalid");
      const d = parsed.data;
      if (!d.channel) {
        await feedback.saveSettings({ reviewAsk: d.reviewAsk });
        return res.redirect("/automations?notice=review_saved");
      }
      const before = await feedback.getSettings();
      const after = await feedback.saveSettings({ channel: d.channel, enabled: d.enabled === "on" });
      const on = after.channels[d.channel].enabled;
      if (before.channels[d.channel].enabled !== on) {
        const { staffName } = await currentStaff(req);
        console.log("[automations] purchase feedback switched", { automation: d.channel, on, by: staffName });
      }
      res.redirect(`/automations?notice=${d.channel}_${on ? "on" : "off"}`);
    }),
  );

  async function routingStatus() {
    try {
      const routing = await twilioMessages.getInboundRouting(client);
      if (!routing.found) return routing;
      const here = `${auth.getAppBaseUrl()}/webhooks/twilio-sms`;
      const serviceOverrides = routing.service && !routing.service.usesNumberWebhook;
      const effectiveUrl = serviceOverrides ? routing.service.inboundUrl : routing.smsUrl;
      return { ...routing, effectiveUrl, pointsHere: effectiveUrl === here };
    } catch (err) {
      console.error("[settings] couldn't read Twilio routing", err.message);
      return null;
    }
  }

  router.get(
    "/settings",
    staffOnly,
    asyncHandler(async (req, res) => {
      const [base, savedReplies, routing] = await Promise.all([shell(req), db.getSavedReplies(), routingStatus()]);
      const notice = typeof req.query.notice === "string" ? req.query.notice : null;
      res.type("html").send(
        appViews.settingsPage(base, {
          savedReplies,
          staff: base.staff,
          routing,
          notice,
          appOrigin: auth.getAppBaseUrl(),
        }),
      );
    }),
  );

  function settingsForm(path, schema, action) {
    router.post(
      path,
      ...staffOnly,
      security.staffActionLimiter,
      security.verifyCsrf,
      asyncHandler(async (req, res) => {
        const parsed = schema.safeParse(req.body || {});
        if (!parsed.success) return res.redirect("/settings?notice=invalid");
        const notice = await action(parsed.data, req);
        res.redirect(`/settings?notice=${notice}`);
      }),
    );
  }
  settingsForm("/settings/saved-replies", schemas.reply, async (d) => {
    await db.addSavedReply(d);
    return "reply_added";
  });
  settingsForm("/settings/saved-replies/delete", schemas.id, async (d) => {
    await db.deleteSavedReply(d.id);
    return "reply_deleted";
  });
  settingsForm("/settings/staff", schemas.name, async (d) => {
    await db.addStaffMember(d.name);
    return "staff_added";
  });
  settingsForm("/settings/staff/delete", schemas.id, async (d) => {
    await db.removeStaffMember(d.id);
    return "staff_removed";
  });
  settingsForm("/settings/route-inbound", z.object({}).passthrough(), async () => {
    try {
      const result = await twilioMessages.routeInboundHere(client, {
        smsUrl: `${auth.getAppBaseUrl()}/webhooks/twilio-sms`,
      });
      if (result.ok) {
        console.log("[settings] incoming texts routed to this app", { previous: result.previousSmsUrl || null });
        return "routed";
      }
      return result.reason === "shared_service" ? "route_shared" : "route_failed";
    } catch (err) {
      console.error("[settings] couldn't route incoming texts", err.message);
      return "route_failed";
    }
  });

  // ---- Inbox API ----

  router.get(
    "/api/inbox/conversations",
    ...read,
    api(async (req) => {
      const { staffName } = await currentStaff(req);
      const filter = ["all", "needs_reply", "unread", "mine"].includes(req.query.filter) ? req.query.filter : "all";
      const search = typeof req.query.q === "string" ? req.query.q.slice(0, 60) : "";
      return inbox.listConversations({ filter, search, staffName });
    }),
  );

  router.get(
    "/api/inbox/thread",
    ...read,
    api(async (req) => {
      const thread = await inbox.getThread(typeof req.query.phone === "string" ? req.query.phone : "");
      const { staffName } = await currentStaff(req);
      return { ...thread, me: staffName };
    }),
  );

  router.get(
    "/api/inbox/customers",
    ...read,
    api(async (req) => {
      const { searchCustomers } = require("../shopifyCustomers");
      return { customers: await searchCustomers(typeof req.query.q === "string" ? req.query.q : "") };
    }),
  );

  router.get(
    "/api/inbox/saved-replies",
    ...read,
    api(async () => ({ replies: await db.getSavedReplies() })),
  );

  router.post(
    "/api/inbox/me",
    ...write,
    api(async (req) => {
      const { staffName } = body(schemas.me, req);
      const staff = await db.getStaffMembers();
      if (!staff.some((s) => s.name === staffName)) {
        const err = new Error("Unknown team member.");
        err.expose = true;
        throw err;
      }
      req.session.staffName = staffName;
      return { ok: true };
    }),
  );

  router.post(
    "/api/inbox/read",
    ...write,
    api(async (req) => inbox.markRead(body(schemas.phone, req).phone)),
  );

  router.post(
    "/api/inbox/send",
    ...write,
    api(async (req) => {
      const d = body(schemas.send, req);
      const { staffName } = await currentStaff(req);
      return inbox.sendText({ ...d, staffName });
    }),
  );

  router.post(
    "/api/inbox/schedule",
    ...write,
    api(async (req) => {
      const d = body(schemas.schedule, req);
      const { staffName } = await currentStaff(req);
      return inbox.scheduleText({ ...d, staffName });
    }),
  );

  router.post(
    "/api/inbox/scheduled/cancel",
    ...write,
    api(async (req) => inbox.cancelScheduled(body(schemas.cancel, req))),
  );

  router.post(
    "/api/inbox/note",
    ...write,
    api(async (req) => {
      const d = body(schemas.note, req);
      const { staffName } = await currentStaff(req);
      return inbox.addNote({ ...d, staffName });
    }),
  );

  router.post(
    "/api/inbox/done",
    ...write,
    api(async (req) => inbox.markDone(body(schemas.phone, req).phone)),
  );
  router.post(
    "/api/inbox/reopen",
    ...write,
    api(async (req) => inbox.reopen(body(schemas.phone, req).phone)),
  );
  router.post(
    "/api/inbox/assign",
    ...write,
    api(async (req) => inbox.assign(body(schemas.assign, req))),
  );

  router.post(
    "/api/inbox/pay-link",
    ...write,
    api(async (req) => {
      const { data, error } = validate(sendPaymentLinkSchema, req.body || {});
      if (error) {
        const err = new Error(error);
        err.expose = true;
        throw err;
      }
      const { staffName } = await currentStaff(req);
      const result = await inbox.sendPayLink({
        phone: data.phone,
        amountCents: Math.round(data.amount * 100),
        note: data.note,
        staffName,
        allowDuplicate: req.body.allowDuplicate === true,
      });
      // The invoice link is only returned when the text failed, so staff can
      // send it another way.
      return { outcome: result.outcome, url: result.outcome === "sms_failed" ? result.url : undefined };
    }),
  );

  // A photo to attach to a text: the raw image bytes, up to 4.5 MB.
  router.post(
    "/api/inbox/photo",
    ...write,
    express.raw({ type: ["image/jpeg", "image/png", "image/gif"], limit: "5mb" }),
    api(async (req) => {
      const contentType = String(req.get("content-type") || "")
        .split(";")[0]
        .toLowerCase();
      return inbox.savePhoto({ contentType, bytes: Buffer.isBuffer(req.body) ? req.body : null });
    }),
  );

  // A picture from a conversation, fetched from Twilio with the account's
  // credentials (the browser can't).
  router.get(
    "/api/inbox/media/:messageSid/:mediaSid",
    ...read,
    asyncHandler(async (req, res) => {
      const { messageSid, mediaSid } = req.params;
      if (!twilioMessages.MESSAGE_SID.test(messageSid) || !twilioMessages.MEDIA_SID.test(mediaSid)) {
        return res.sendStatus(404);
      }
      const media = await twilioMessages.fetchMedia(client, messageSid, mediaSid).catch(() => null);
      if (!media) return res.sendStatus(404);
      res.set({
        "Content-Type": media.contentType,
        "Cache-Control": "private, max-age=86400",
        "Content-Disposition": "inline",
        "X-Content-Type-Options": "nosniff",
      });
      res.send(media.body);
    }),
  );

  router.get(
    "/api/inbox/voicemail/:callSid",
    ...read,
    asyncHandler(async (req, res) => {
      if (!/^CA[0-9a-f]{32}$/.test(req.params.callSid)) return res.sendStatus(404);
      const url = await db.getVoicemailRecordingUrl(req.params.callSid);
      const audio = url ? await twilioMessages.fetchRecording(url).catch(() => null) : null;
      if (!audio) return res.sendStatus(404);
      res.set({ "Content-Type": audio.contentType, "Cache-Control": "private, max-age=86400" });
      res.send(audio.body);
    }),
  );

  // Public: Twilio downloads attached photos from here.
  router.get(
    "/m/:token",
    asyncHandler(async (req, res) => {
      if (!/^[0-9a-f]{64}$/.test(req.params.token)) return res.sendStatus(404);
      const upload = await db.getMediaUpload(req.params.token);
      if (!upload) return res.sendStatus(404);
      res.set({
        "Content-Type": upload.content_type,
        "Cache-Control": "private, max-age=3600",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'",
      });
      res.send(upload.bytes);
    }),
  );

  return router;
}

module.exports = createInboxRouter;
module.exports.formatNumber = formatNumber;
module.exports.normalizePhone = normalizePhone;

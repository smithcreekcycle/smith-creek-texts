// Webhooks from Twilio. Twilio's servers call these - not staff, not
// customers - so there's no login and no geo-restriction; every route
// verifies Twilio's request signature instead (security.js).

const express = require("express");
const twilio = require("twilio");
const asyncHandler = require("./asyncHandler");
const security = require("../security");
const { maskPhone } = require("../phone");
const twilioMessages = require("../twilioMessages");

const CALL_SID = /^CA[0-9a-f]{32}$/;
// E.164, or the few non-numeric caller IDs Twilio uses ("anonymous", etc.).
const PHONE = /^(\+[1-9][0-9]{6,14}|[A-Za-z]{1,20})$/;

// Twilio gives up on a webhook after 15 seconds. Hubtiger gets less than
// that, so a slow relay can never cost us the reply to Twilio.
const HUBTIGER_TIMEOUT_MS = 8_000;

function createTwilioWebhookRouter({ db, inbox = null }) {
  const router = express.Router();
  const verified = security.requireTwilioSignature;

  // A customer texted the shop's number.
  router.post(
    "/webhooks/twilio-sms",
    verified,
    asyncHandler(async (req, res) => {
      const { From, MessageSid } = req.body || {};
      // The message text itself stays out of the logs.
      console.log("Incoming SMS", { from: maskPhone(From), MessageSid: String(MessageSid || "").slice(0, 40) });
      // The inbox reads conversations live from Twilio; tell it to look again.
      if (inbox) inbox.invalidate(From);

      // Relay to Hubtiger so job cards stay in sync.
      const hubtigerUrl = process.env.HUBTIGER_INCOMING_SMS_WEBHOOK_URL;
      if (hubtigerUrl) {
        try {
          const relay = await fetch(hubtigerUrl, {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams(req.body || {}),
            signal: AbortSignal.timeout(HUBTIGER_TIMEOUT_MS),
          });
          if (!relay.ok) {
            console.error("Hubtiger relay was not accepted", { status: relay.status, MessageSid });
          }
        } catch (err) {
          console.error("Failed to relay to Hubtiger", { error: err.message, MessageSid });
        }
      }
      res.type("text/xml").send("<Response></Response>");
    }),
  );

  // Delivery/status updates for texts we sent.
  router.post("/webhooks/twilio-status", verified, (req, res) => {
    const { MessageSid, MessageStatus, ErrorCode, To } = req.body || {};
    console.log("Twilio status callback", { MessageSid, MessageStatus, ErrorCode });
    if (inbox) inbox.invalidate(To);
    res.sendStatus(200);
  });

  // Phone module: toggled with PHONE_MODULE_ENABLED. When off, callers get a
  // short message instead of the greeting/voicemail flow.
  router.post("/webhooks/twilio-voice", verified, (req, res) => {
    const twiml = new twilio.twiml.VoiceResponse();
    if (process.env.PHONE_MODULE_ENABLED !== "true") {
      twiml.say("Sorry, phone support isn't available on this number yet. Please text us instead.");
      twiml.hangup();
      return res.type("text/xml").send(twiml.toString());
    }
    twiml.say(
      "Thanks for calling Smith Creek Cycle. Leave a message after the tone and we will text or call you back.",
    );
    twiml.record({
      action: "/webhooks/twilio-voice-recording",
      maxLength: 120,
      playBeep: true,
    });
    twiml.say("We did not receive a recording. Goodbye.");
    res.type("text/xml").send(twiml.toString());
  });

  router.post(
    "/webhooks/twilio-voice-recording",
    verified,
    asyncHandler(async (req, res) => {
      const { CallSid, From, To, RecordingUrl, RecordingDuration } = req.body || {};
      // The request is signed by Twilio, but every field is still checked for
      // shape before it's stored: belt and braces.
      const recordingUrl = typeof RecordingUrl === "string" ? `${RecordingUrl}.mp3` : null;
      const accountSid = process.env.TWILIO_ACCOUNT_SID || "";
      const duration = parseInt(RecordingDuration, 10);
      const record = {
        callSid: CALL_SID.test(String(CallSid)) ? CallSid : null,
        from: PHONE.test(String(From)) ? From : null,
        to: PHONE.test(String(To)) ? To : null,
        recordingUrl:
          recordingUrl &&
          twilioMessages.ACCOUNT_SID.test(accountSid) &&
          twilioMessages.recordingUrlPattern(accountSid).test(recordingUrl)
            ? recordingUrl
            : null,
        durationSeconds: Number.isInteger(duration) && duration >= 0 && duration <= 3600 ? duration : null,
      };
      if (!record.callSid || !record.from || !record.to) {
        console.warn("Voicemail webhook had malformed fields; not stored", { callSid: record.callSid });
      } else {
        try {
          await db.logVoicemail(record);
        } catch (err) {
          console.error("Failed to log voicemail", err.message);
        }
      }
      if (inbox) inbox.invalidate(From);
      const twiml = new twilio.twiml.VoiceResponse();
      twiml.say("Thanks, we got your message. Goodbye.");
      twiml.hangup();
      res.type("text/xml").send(twiml.toString());
    }),
  );

  return router;
}

module.exports = createTwilioWebhookRouter;

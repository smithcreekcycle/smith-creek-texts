import { useEffect, useState } from "preact/hooks";
import { api, formatPhone, formatWhen } from "./api.js";

const MAX_LENGTH = 1600;
const STAFF_KEY = "sendingAs";

// One customer's conversation: reply box on top (no scrolling to reach it on
// a tablet), then the messages, newest first.
// With an orderId (the order screen), there's also a button that texts that
// order's receipt link.
export function Thread({ phone, name: knownName, onBack, orderId = null }) {
  const [thread, setThread] = useState(null);
  const [error, setError] = useState(null);
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [sendingReceipt, setSendingReceipt] = useState(false);
  const [consentMethod, setConsentMethod] = useState(null);
  const [staff, setStaff] = useState([]);
  const [sendingAs, setSendingAs] = useState(null);
  const [replies, setReplies] = useState([]);

  // Thread now and every few seconds while open.
  useEffect(() => {
    let stopped = false;
    async function load() {
      try {
        const t = await api.thread(phone);
        if (!stopped) {
          setThread(t);
          setError(null);
        }
      } catch (err) {
        if (!stopped) setError(err.message);
      }
    }
    load();
    api.markRead(phone).catch(() => {});
    const timer = setInterval(load, 5000);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [phone]);

  // Team names and saved replies, plus who this tablet last sent as.
  useEffect(() => {
    (async () => {
      try {
        const [s, r, remembered] = await Promise.all([
          api.staff(),
          api.savedReplies(),
          shopify.storage.get(STAFF_KEY).catch(() => null),
        ]);
        setStaff(s.staff || []);
        setReplies(r.replies || []);
        if (remembered && (s.staff || []).includes(remembered)) setSendingAs(remembered);
      } catch (err) {
        setError(err.message);
      }
    })();
  }, []);

  const name = (thread && thread.name) || knownName || null;
  const blocked = thread && (thread.optedOut || (thread.needsConsent && thread.saidNo));
  const needsConsent = thread && thread.needsConsent && !thread.saidNo;

  function insertReply(body) {
    const first = name ? name.split(/\s+/)[0] : "";
    const text = body.replace(/\[first name\]/gi, first || "there");
    setDraft((d) => (d ? `${d} ${text}` : text).slice(0, MAX_LENGTH));
  }

  async function chooseSender(value) {
    setSendingAs(value);
    try {
      await shopify.storage.set(STAFF_KEY, value);
    } catch {
      // Remembering is a convenience; sending still works.
    }
  }

  async function send() {
    const body = draft.trim();
    if (!body || sending) return;
    if (needsConsent && !consentMethod) {
      setError("Ask the customer if they agree to texts first, then choose how they said yes.");
      return;
    }
    setSending(true);
    setError(null);
    try {
      await api.send({ phone, body, consentMethod: needsConsent ? consentMethod : null, staffName: sendingAs });
      setDraft("");
      setConsentMethod(null);
      shopify.toast.show("Text sent");
      setThread(await api.thread(phone));
    } catch (err) {
      setError(err.message);
    } finally {
      setSending(false);
    }
  }

  async function sendReceipt() {
    if (!orderId || sendingReceipt) return;
    if (needsConsent && !consentMethod) {
      setError("Ask the customer if they agree to texts first, then choose how they said yes.");
      return;
    }
    setSendingReceipt(true);
    setError(null);
    try {
      await api.sendReceipt({ orderId, consentMethod: needsConsent ? consentMethod : null, staffName: sendingAs });
      setConsentMethod(null);
      shopify.toast.show("Receipt texted");
      setThread(await api.thread(phone));
    } catch (err) {
      setError(err.message);
    } finally {
      setSendingReceipt(false);
    }
  }

  const items = thread ? [...thread.items].reverse().slice(0, 40) : [];

  return (
    <s-page heading={name || formatPhone(phone)} subheading={name ? formatPhone(phone) : undefined}>
      {onBack ? (
        <s-button slot="secondary-actions" onClick={onBack}>
          Back
        </s-button>
      ) : null}
      <s-scroll-box>
        <s-box padding="base">
          <s-stack gap="base">
            {error ? <s-banner heading={error} tone="critical" /> : null}
            {thread && thread.optedOut ? (
              <s-banner
                heading="This customer texted STOP. They have to text START before the shop can text them again."
                tone="warning"
              />
            ) : null}
            {thread && thread.needsConsent && thread.saidNo ? (
              <s-banner heading="The Shopify customer note says this customer said NO to texts." tone="warning" />
            ) : null}

            {!thread && !error ? <s-spinner /> : null}

            {thread && !blocked ? (
              <s-section heading="Reply">
                <s-stack gap="base">
                  {replies.length ? (
                    <s-stack direction="inline" gap="small">
                      {replies.slice(0, 8).map((r) => (
                        <s-button key={r.id} variant="secondary" onClick={() => insertReply(r.body)}>
                          {r.title}
                        </s-button>
                      ))}
                    </s-stack>
                  ) : null}
                  <s-text-area
                    label="Message"
                    rows={4}
                    maxLength={MAX_LENGTH}
                    value={draft}
                    placeholder="Type your text"
                    onInput={(e) => setDraft(e.currentTarget.value)}
                  />
                  {needsConsent ? (
                    <s-stack gap="small">
                      <s-text type="strong">This number has no texting consent on file.</s-text>
                      <s-text>
                        Ask: "Can we text you updates about your repair or order? Reply STOP any time to opt out." Only
                        send if they clearly say yes. A sign-up confirmation text goes out first.
                      </s-text>
                      <s-choice-list
                        values={consentMethod ? [consentMethod] : []}
                        onChange={(e) => setConsentMethod(e.currentTarget.values[0] || null)}
                      >
                        <s-choice value="in_store">They said yes in store</s-choice>
                        <s-choice value="phone">They said yes on the phone</s-choice>
                      </s-choice-list>
                    </s-stack>
                  ) : null}
                  {staff.length ? (
                    <s-stack gap="small">
                      <s-text type="strong">Sending as</s-text>
                      <s-choice-list
                        values={sendingAs ? [sendingAs] : []}
                        onChange={(e) => chooseSender(e.currentTarget.values[0] || null)}
                      >
                        {staff.map((s) => (
                          <s-choice key={s} value={s}>
                            {s}
                          </s-choice>
                        ))}
                      </s-choice-list>
                    </s-stack>
                  ) : null}
                  <s-button
                    variant="primary"
                    loading={sending}
                    disabled={!draft.trim() || (needsConsent && !consentMethod)}
                    onClick={send}
                  >
                    Send text
                  </s-button>
                  {orderId ? (
                    <s-button
                      variant="secondary"
                      loading={sendingReceipt}
                      disabled={needsConsent && !consentMethod}
                      onClick={sendReceipt}
                    >
                      Text receipt for this order
                    </s-button>
                  ) : null}
                </s-stack>
              </s-section>
            ) : null}

            {thread ? (
              <s-section heading="Conversation">
                <s-stack gap="base">
                  {items.length === 0 ? <s-text color="subdued">No texts with this number yet.</s-text> : null}
                  {items.map((i) => (
                    <Item key={`${i.type}-${i.id}`} item={i} name={name} />
                  ))}
                </s-stack>
              </s-section>
            ) : null}
          </s-stack>
        </s-box>
      </s-scroll-box>
    </s-page>
  );
}

function Item({ item, name }) {
  let who;
  let body = item.body || "";
  let tone = "auto";
  if (item.type === "note") {
    who = `Team note by ${item.from || "staff"} (not sent)`;
    tone = "info";
  } else if (item.type === "voicemail") {
    who = name || "Customer";
    body = `Voicemail (${item.seconds || 0}s). Play it in the web app.`;
  } else if (item.inbound) {
    who = name || "Customer";
  } else if (item.kind === "other_system") {
    who = "Hubtiger / other system";
  } else {
    who = item.from ? `Shop (${item.from})` : "Shop";
  }
  if (item.type === "text" && item.photos)
    body = `${body}${body ? " " : ""}[${item.photos} photo${item.photos === 1 ? "" : "s"}]`;
  return (
    <s-stack gap="small-300">
      <s-text type="small" color="subdued">
        {who} · {formatWhen(item.at)}
        {item.failed ? " · not delivered" : ""}
      </s-text>
      <s-text tone={tone}>{body}</s-text>
      <s-divider />
    </s-stack>
  );
}

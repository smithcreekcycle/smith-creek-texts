import { render } from "preact";
import { useEffect, useState } from "preact/hooks";
import { api, formatPhone, formatWhen } from "./api.js";
import { Thread } from "./Thread.jsx";

export default async () => {
  render(<HomeModal />, document.body);
};

// From the home tile: the conversation list, then one conversation.
function HomeModal() {
  const [open, setOpen] = useState(null); // { phone, name }
  const [newText, setNewText] = useState(false);
  if (open) return <Thread phone={open.phone} name={open.name} onBack={() => setOpen(null)} />;
  if (newText) return <NewText onBack={() => setNewText(false)} onOpen={(phone) => setOpen({ phone, name: null })} />;
  return <Inbox onOpen={setOpen} onNewText={() => setNewText(true)} />;
}

function Inbox({ onOpen, onNewText }) {
  const [filter, setFilter] = useState("needs_reply");
  const [q, setQ] = useState("");
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);

  useEffect(() => {
    let stopped = false;
    async function load() {
      try {
        const d = await api.conversations({ filter, q });
        if (!stopped) {
          setData(d);
          setError(null);
        }
      } catch (err) {
        if (!stopped) setError(err.message);
      }
    }
    load();
    const timer = setInterval(load, 8000);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [filter, q]);

  const counts = (data && data.counts) || {};
  return (
    <s-page heading="Texts">
      <s-button slot="secondary-actions" onClick={onNewText}>
        New text
      </s-button>
      <s-scroll-box>
        <s-box padding="base">
          <s-stack gap="base">
            {error ? <s-banner heading={error} tone="critical" /> : null}
            <s-stack direction="inline" gap="small">
              <s-button
                variant={filter === "needs_reply" ? "primary" : "secondary"}
                onClick={() => setFilter("needs_reply")}
              >
                Needs reply{counts.needsReply ? ` (${counts.needsReply})` : ""}
              </s-button>
              <s-button variant={filter === "all" ? "primary" : "secondary"} onClick={() => setFilter("all")}>
                All
              </s-button>
            </s-stack>
            <s-search-field
              placeholder="Search name or number"
              value={q}
              onInput={(e) => setQ(e.currentTarget.value)}
            />
            {!data && !error ? <s-spinner /> : null}
            {data && data.conversations.length === 0 ? (
              <s-text color="subdued">
                {filter === "needs_reply" ? "Nobody is waiting on a reply." : "No conversations found."}
              </s-text>
            ) : null}
            {data
              ? data.conversations.map((c) => (
                  <s-clickable key={c.phone} onClick={() => onOpen({ phone: c.phone, name: c.name })}>
                    <s-box padding="small">
                      <s-stack gap="small-300">
                        <s-stack direction="inline" justifyContent="space-between">
                          <s-text type="strong">{c.name || formatPhone(c.phone)}</s-text>
                          <s-text type="small" color="subdued">
                            {formatWhen(c.at)}
                          </s-text>
                        </s-stack>
                        <s-text type="small">
                          {c.optedOut ? "Opted out · " : c.needsReply ? "Needs reply · " : ""}
                          {c.preview}
                        </s-text>
                      </s-stack>
                    </s-box>
                    <s-divider />
                  </s-clickable>
                ))
              : null}
          </s-stack>
        </s-box>
      </s-scroll-box>
    </s-page>
  );
}

function NewText({ onBack, onOpen }) {
  const [value, setValue] = useState("");
  const [error, setError] = useState(null);
  function go() {
    const digits = value.replace(/\D/g, "");
    const phone =
      digits.length === 10 ? `+1${digits}` : digits.length === 11 && digits[0] === "1" ? `+${digits}` : null;
    if (!phone) {
      setError("Enter a 10-digit phone number, like 250-555-1234.");
      return;
    }
    onOpen(phone);
  }
  return (
    <s-page heading="New text">
      <s-button slot="secondary-actions" onClick={onBack}>
        Back
      </s-button>
      <s-box padding="base">
        <s-stack gap="base">
          {error ? <s-banner heading={error} tone="critical" /> : null}
          <s-text>
            To text a customer on a sale or order, use "Text customer" in that customer's or order's menu.
          </s-text>
          <s-text-field
            label="Phone number"
            placeholder="250-555-1234"
            value={value}
            onInput={(e) => setValue(e.currentTarget.value)}
          />
          <s-button variant="primary" onClick={go}>
            Open conversation
          </s-button>
        </s-stack>
      </s-box>
    </s-page>
  );
}

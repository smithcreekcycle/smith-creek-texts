// Talks to the Smith Creek Texts server. Every request carries the session
// token POS signs for this app; the server checks it. No secrets live here:
// this file ships to the tablet and anyone could read it.

export const SERVER = "https://smith-creek-texts.onrender.com";

export class ApiError extends Error {
  constructor(message, code) {
    super(message);
    this.code = code || null;
  }
}

async function request(method, path, body) {
  const token = await shopify.session.getSessionToken();
  if (!token) {
    throw new ApiError(
      "This POS login doesn't have access to the Texts app. In Shopify admin, give this staff account access to the app.",
      "no_token",
    );
  }
  let res;
  try {
    res = await fetch(`${SERVER}${path}`, {
      method,
      mode: "cors",
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new ApiError("Couldn't reach Smith Creek Texts. Check the internet connection and try again.", "network");
  }
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (!res.ok) {
    throw new ApiError(
      (data && data.error) || `Smith Creek Texts answered with an error (${res.status}).`,
      data && data.code,
    );
  }
  return data;
}

export const api = {
  summary: () => request("GET", "/api/pos/summary"),
  conversations: ({ filter = "all", q = "" } = {}) =>
    request("GET", `/api/pos/conversations?filter=${encodeURIComponent(filter)}&q=${encodeURIComponent(q)}`),
  customer: (id) => request("GET", `/api/pos/customer?id=${encodeURIComponent(String(id))}`),
  thread: (phone) => request("GET", `/api/pos/thread?phone=${encodeURIComponent(phone)}`),
  savedReplies: () => request("GET", "/api/pos/saved-replies"),
  staff: () => request("GET", "/api/pos/staff"),
  send: (payload) => request("POST", "/api/pos/send", payload),
  markRead: (phone) => request("POST", "/api/pos/read", { phone }),
  receiptPreview: (orderId) => request("GET", `/api/pos/receipt?orderId=${encodeURIComponent(String(orderId))}`),
  sendReceipt: (payload) => request("POST", "/api/pos/receipt", payload),
};

// "(250) 555-1234" for display.
export function formatPhone(e164) {
  const m = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(String(e164 || ""));
  return m ? `(${m[1]}) ${m[2]}-${m[3]}` : String(e164 || "");
}

export function formatWhen(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const now = new Date();
  const time = d.toLocaleTimeString("en-CA", { hour: "numeric", minute: "2-digit" });
  if (d.toDateString() === now.toDateString()) return time;
  return `${d.toLocaleDateString("en-CA", { month: "short", day: "numeric" })}, ${time}`;
}

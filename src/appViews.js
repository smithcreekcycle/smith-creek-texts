// The app's main screens (Inbox, Workshop, Automatic texts, Settings), in
// the look of the design mockup: black menu on the left, Smith Creek Cycle
// in Archivo, "Texts" in Permanent Marker orange, white work area.
//
// The inbox itself is drawn in the browser by /static/inbox.js from the
// JSON API in routes/inbox.js; these functions only produce the page frame.
// Same rule as views.js: everything dynamic goes through escapeHtml().

const { escapeHtml } = require("./views");

const FONTS =
  "https://fonts.googleapis.com/css2?family=Archivo:wght@600;800&family=Inter:wght@400;500;600;700&family=Permanent+Marker&display=swap";

// Everything a browser needs to offer this as an app. Shared with the login
// page, which is where a new phone starts.
const APP_HEAD = `<link rel="manifest" href="/manifest.webmanifest">
<meta name="theme-color" content="#111111">
<link rel="icon" href="/static/icons/icon-192.png" type="image/png">
<link rel="apple-touch-icon" href="/static/icons/apple-touch-icon.png">`;

// Menu icons, shown only on phones where the menu is a bar of tabs.
const NAV_ICONS = {
  inbox: "M4 5h16v11H9l-5 4z",
  workshop: "M14.5 6.5a4 4 0 0 0 5 5L10 21l-4-4 9.5-9.5M14.5 6.5l3-3a5 5 0 0 1 3 3l-3 3",
  automations: "M12 7v5l3 2M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18",
  payments: "M3 6h18v12H3zM3 10h18M7 15h4",
  settings: "M4 7h10M18 7h2M4 17h2M10 17h10M16 5v4M8 15v4",
};

function navLink({ href, label, short, name, active, badge }) {
  return `<a href="${escapeHtml(href)}" class="nav-link${active ? " active" : ""}"${active ? ' aria-current="page"' : ""}>
<svg class="nav-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="${NAV_ICONS[name]}"/></svg>
<span class="nav-long">${escapeHtml(label)}</span><span class="nav-short" aria-hidden="true">${escapeHtml(short || label)}</span>${badge ? `<span class="nav-badge" data-badge="${escapeHtml(badge)}"></span>` : ""}</a>`;
}

function statusRow(label, value, tone) {
  return `<div class="status-row"><span>${escapeHtml(label)}</span><span class="status-${escapeHtml(tone)}">${escapeHtml(value)}</span></div>`;
}

// `connections` is { shopify: bool, twilio: bool, hubtiger: bool, shopNumber }
function appShell({ title, active, csrfToken, staffName, staff, connections, body, bodyClass = "" }) {
  const options = staff
    .map(
      (s) =>
        `<option value="${escapeHtml(s.name)}"${s.name === staffName ? " selected" : ""}>${escapeHtml(s.name)}</option>`,
    )
    .join("");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${escapeHtml(title)} - Smith Creek Texts</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="csrf-token" content="${escapeHtml(csrfToken)}">
${APP_HEAD}
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="${FONTS}" rel="stylesheet">
<link href="/static/app.css" rel="stylesheet">
</head>
<body class="${escapeHtml(bodyClass)}">
<div class="app">
<nav class="sidebar" aria-label="Main menu">
  <div class="brand">
    <div class="brand-name">Smith Creek Cycle</div>
    <div class="brand-texts">Texts</div>
  </div>
  <div class="nav">
    ${navLink({ href: "/inbox", name: "inbox", label: "Inbox", active: active === "inbox", badge: "inbox" })}
    ${navLink({ href: "/workshop", name: "workshop", label: "Workshop", active: active === "workshop" })}
    ${navLink({ href: "/automations", name: "automations", label: "Automatic texts", short: "Automatic", active: active === "automations" })}
    ${navLink({ href: "/payments", name: "payments", label: "Deposits & payments", short: "Deposits", active: active === "payments" })}
    ${navLink({ href: "/settings", name: "settings", label: "Settings", active: active === "settings" })}
  </div>
  <div class="connected">
    <div class="connected-title">Connected</div>
    ${statusRow("Shopify", connections.shopify ? "Live" : "Not set up", connections.shopify ? "ok" : "off")}
    ${statusRow("Texting", connections.twilio ? "Live" : "Not set up", connections.twilio ? "ok" : "off")}
    ${statusRow("Hubtiger", connections.hubtiger ? "Replies relayed" : "Not connected", connections.hubtiger ? "partial" : "off")}
    ${statusRow("Shop number", connections.shopNumber || "Not set", "plain")}
  </div>
  <div class="me">
    <label for="me-select">Signed in as</label>
    <select id="me-select" aria-label="Signed in as">${options}</select>
    <form method="POST" action="/logout"><input type="hidden" name="_csrf" value="${escapeHtml(csrfToken)}"><button type="submit" class="link-button">Log out</button></form>
  </div>
</nav>
<main class="main">
<div id="phone-bar" class="phone-bar" role="status" hidden></div>
${body}
</main>
</div>
<script src="/static/app.js"></script>
<script src="/static/phone.js"></script>
</body>
</html>`;
}

// Three panes: conversation list, conversation, customer. All filled in by
// /static/inbox.js.
function inboxPage(shell) {
  return appShell({
    ...shell,
    title: "Inbox",
    active: "inbox",
    bodyClass: "page-inbox",
    body: `<div class="inbox" id="inbox" data-shop-admin="">
<section class="list-pane" aria-label="Conversations">
  <div class="list-head">
    <h1>Inbox</h1>
    <button type="button" class="btn btn-orange" id="new-text">New text</button>
  </div>
  <input type="search" id="search" class="search" placeholder="Find a customer or number" autocomplete="off">
  <div class="filters" role="tablist">
    <button type="button" class="filter active" data-filter="all">All</button>
    <button type="button" class="filter" data-filter="needs_reply">Needs reply <span data-count="needsReply"></span></button>
    <button type="button" class="filter" data-filter="unread">Unread <span data-count="unread"></span></button>
    <button type="button" class="filter" data-filter="mine">Mine <span data-count="mine"></span></button>
  </div>
  <div class="list" id="list"><p class="muted pad">Loading conversations...</p></div>
</section>
<section class="thread-pane" id="thread-pane" aria-label="Conversation">
  <div class="empty-state"><div class="marker">Pick a conversation</div><p class="muted">or start a new text.</p></div>
</section>
<aside class="side-pane" id="side-pane" aria-label="Customer"></aside>
</div>
<script src="/static/inbox.js"></script>`,
  });
}

function infoPage(shell, { title, active, heading, lead, sections }) {
  return appShell({
    ...shell,
    title,
    active,
    body: `<div class="page">
<h1>${escapeHtml(heading)}</h1>
<p class="lead">${escapeHtml(lead)}</p>
${sections
  .map(
    (s) => `<section class="card">
<h2>${escapeHtml(s.title)}${s.tag ? ` <span class="tag tag-${escapeHtml(s.tagTone || "off")}">${escapeHtml(s.tag)}</span>` : ""}</h2>
${s.items.map((i) => `<p>${escapeHtml(i)}</p>`).join("")}
</section>`,
  )
  .join("")}
</div>`,
  });
}

function workshopPage(shell) {
  return infoPage(shell, {
    title: "Workshop",
    active: "workshop",
    heading: "Workshop",
    lead: "The workshop board shows every Hubtiger job with where its texts stand. It needs Hubtiger to share job data with this app, which it doesn't yet.",
    sections: [
      {
        title: "What works today",
        tag: "Live",
        tagTone: "ok",
        items: [
          "Every text a customer sends to the shop number lands in the Inbox here and is passed on to Hubtiger, so job cards stay up to date.",
          "From any conversation you can text a pay link, a photo, or a note, and see the customer's Shopify history beside it.",
        ],
      },
      {
        title: "What needs Hubtiger",
        tag: "Waiting on Hubtiger",
        tagTone: "off",
        items: [
          "The board of jobs by stage (booked in, in the stand, waiting on customer, waiting on parts, ready for pickup).",
          '"Mark ready + text" moving a job in Hubtiger, and a customer\'s YES approving the quote inside Hubtiger.',
          "Hubtiger has no public API. It works with texting partners (Podium, Ikeono), so ask them for partner API or webhook access for Smith Creek Texts. Once they say yes, this board can be built on what they provide.",
        ],
      },
    ],
  });
}

// How each feedback request ended up, in words staff would use.
function feedbackStateLabel(r) {
  switch (r.state) {
    case "pending":
    case "sending":
      return "Waiting to send";
    case "asked":
      return "Asked, no answer yet";
    case "promoter":
      return "10 - review link sent";
    case "followup":
      return "Follow up in the Inbox";
    case "no_reply":
      return "No answer";
    case "opted_out":
      return "Replied STOP";
    case "failed":
      return "Text didn't send";
    case "skipped":
      return (
        {
          no_opt_in: "Not texted: no text opt-in on file",
          no_phone: "Not texted: no mobile number",
          no_customer: "Not texted: no customer on the order",
          said_no: "Not texted: said no to texts",
          opted_out: "Not texted: replied STOP before",
          asked_recently: "Not texted: asked recently",
          too_late: "Not texted: too long after the order",
          switched_off: "Not texted: switched off before it was due",
          cancelled: "Not texted: order cancelled",
          under_threshold: "Not texted: refunded below $300",
          phone_changed: "Not texted: number changed",
        }[r.detail] || "Not texted"
      );
    default:
      return r.state;
  }
}

function feedbackCard(shell, f) {
  if (!f) {
    return `<section class="card"><h2>Purchase feedback</h2><p class="muted">Couldn't load this right now. Refresh in a moment.</p></section>`;
  }
  const csrf = `<input type="hidden" name="_csrf" value="${escapeHtml(shell.csrfToken)}">`;
  const dollars = (cents) => (Number.isSafeInteger(cents) ? `$${(cents / 100).toFixed(2)}` : "");
  const threshold = `$${Math.round(f.thresholdCents / 100)}`;
  const stat = (label, value) => `<tr><td>${escapeHtml(label)}</td><td><strong>${escapeHtml(value)}</strong></td></tr>`;
  const option = (value, label, current) =>
    `<option value="${escapeHtml(value)}"${value === current ? " selected" : ""}>${escapeHtml(label)}</option>`;

  // One card per automation: its own switch, timing, question and numbers.
  function automation({ channel, title, what, when }) {
    const on = f.settings.channels[channel].enabled;
    const n = f.numbers[channel];
    return `<section class="card">
<h2>${escapeHtml(title)} <span class="tag tag-${on ? "ok" : "off"}">${on ? "On" : "Off"}</span></h2>
<p>${escapeHtml(what)}</p>
<p>${escapeHtml(when)}</p>
<form method="POST" action="/automations/feedback" class="row">
${csrf}
<input type="hidden" name="channel" value="${escapeHtml(channel)}">
<select name="enabled" aria-label="${escapeHtml(title)}">${option("off", "Off", on ? "on" : "off")}${option("on", "On", on ? "on" : "off")}</select>
<button type="submit" class="btn btn-orange">Save</button>
</form>
<p><strong>The question:</strong> ${escapeHtml(f.texts.ask[channel])}</p>
<h2>Last ${escapeHtml(f.days)} days</h2>
<div class="table-wrap"><table class="table">
${stat("Asked", n.asked)}
${stat("Answered", n.replied)}
${stat("Average score", n.average === null ? "No answers yet" : `${n.average} / 10`)}
${stat("Answered 10", n.tens)}
${stat("Answered 1 to 9 (follow-ups)", n.followups)}
${stat("Waiting to send", n.waiting)}
${stat("Not texted: no text opt-in on file", n.noOptIn)}
${stat("Not texted: no mobile number on the order", n.noPhone)}
${n.failed ? stat("Texts that didn't send", n.failed) : ""}
</table></div>
</section>`;
  }

  const recent = f.recent
    .map(
      (r) => `<tr><td>${escapeHtml(r.order || "")}</td><td>${escapeHtml(r.customer || "")}</td><td>${escapeHtml(r.channel === "online" ? "Online" : "In store")}</td><td>${escapeHtml(dollars(r.totalCents))}</td>
<td>${r.score ? `${escapeHtml(r.score)}/10` : ""}</td><td>${escapeHtml(feedbackStateLabel(r))}</td></tr>`,
    )
    .join("");

  return `${automation({
    channel: "instore",
    title: "In-store feedback",
    what: `After a paid order over ${threshold} at the till (or a quote paid as a draft order) is handed over, the customer gets one text asking how happy they were, 1 to 10.`,
    when: "It goes out the next day, between 10am and 6pm. A till sale that was shipped waits a week after shipping.",
  })}
${automation({
  channel: "online",
  title: "Online feedback",
  what: `After a paid website order over ${threshold}, the customer gets the same question.`,
  when: `It goes out ${f.onlineDelayDays} days after the purchase, between 10am and 6pm. A pre-order that ships late waits until a week after it ships.`,
})}
<section class="card">
<h2>What happens with the answer</h2>
<p>A 10 gets a thank-you and the Google review link. A 1 to 9 is asked what would have made it a 10, and the conversation sits under Needs reply in the Inbox, tagged with the score, until someone marks it done.</p>
<p><strong>They answer 10:</strong> ${escapeHtml(f.texts.ten)}</p>
<p><strong>They answer 1 to 9:</strong> ${escapeHtml(f.texts.low)}</p>
<form method="POST" action="/automations/feedback" class="stack">
${csrf}
<label class="field">Who gets the Google review link
<select name="reviewAsk">${option("tens", "Only customers who answer 10", f.settings.reviewAsk)}${option("everyone", "Everyone who answers", f.settings.reviewAsk)}</select></label>
<button type="submit" class="btn">Save</button>
</form>
<p class="muted">Google's review rules say a business shouldn't ask only its happy customers for reviews. "Everyone who answers" adds the link to the 1 to 9 text as well.</p>
<p class="muted">Both automations only text customers with a text opt-in on file (a "SMS consent: YES" note in Shopify, or consent recorded in this app). No one is asked more than once every 90 days, imported Lightspeed sales and deposits are left out, and switching one on never reaches back to earlier orders.</p>
${
  recent
    ? `<h2>Latest</h2><div class="table-wrap"><table class="table">
<tr><th>Order</th><th>Customer</th><th>Where</th><th>Total</th><th>Score</th><th>Where it stands</th></tr>
${recent}
</table></div>`
    : ""
}
</section>`;
}

function automationsPage(shell, { feedback = null, notice = null } = {}) {
  const NOTICES = {
    instore_on: "Saved. In-store feedback texts are on for orders completed from now on.",
    instore_off: "Saved. In-store feedback texts are off.",
    online_on: "Saved. Online feedback texts are on for orders completed from now on.",
    online_off: "Saved. Online feedback texts are off.",
    review_saved: "Saved.",
    invalid: "That didn't look right. Check it and try again.",
  };
  const message = notice && Object.prototype.hasOwnProperty.call(NOTICES, notice) ? NOTICES[notice] : null;
  const sections = [
    {
      title: "From Hubtiger",
      tag: "Hubtiger sends these itself",
      tagTone: "partial",
      items: [
        "Booking confirmed, checked in, quote ready, waiting on a part, ready for pickup: Hubtiger's own automatic texts keep working as they do now. Their replies arrive in this Inbox.",
        "Writing them here in your own words, with the YES-to-approve flow, needs Hubtiger access (see Workshop).",
      ],
    },
    {
      title: "More from Shopify",
      tag: "Not built yet",
      tagTone: "off",
      items: [
        "Order ready for pickup, special order arrived, back in stock, pay link not paid after 2 days, and the after-hours reply can all run from Shopify and this app.",
      ],
    },
  ];
  return appShell({
    ...shell,
    title: "Automatic texts",
    active: "automations",
    body: `<div class="page">
<h1>Automatic texts</h1>
<p class="lead">Texts that send themselves when something happens in Shopify or Hubtiger.</p>
${message ? `<p class="notice">${escapeHtml(message)}</p>` : ""}
${feedbackCard(shell, feedback)}
${sections
  .map(
    (s) => `<section class="card">
<h2>${escapeHtml(s.title)} <span class="tag tag-${escapeHtml(s.tagTone)}">${escapeHtml(s.tag)}</span></h2>
${s.items.map((i) => `<p>${escapeHtml(i)}</p>`).join("")}
</section>`,
  )
  .join("")}
</div>`,
  });
}

// Installing on a phone and turning alerts on. /static/phone.js shows the
// parts that apply to whatever this page is open on.
function phoneAppCard(appOrigin) {
  const host = String(appOrigin || "").replace(/^https?:\/\//, "");
  return `<section class="card" id="phone-app" data-origin="${escapeHtml(appOrigin || "")}">
<h2>Phone app</h2>
<p data-phone="away" hidden>To install the app, open <a href="${escapeHtml(appOrigin || "")}/settings">${escapeHtml(host)}</a>. Login links only open the app from that address.</p>
<p data-phone="installed" hidden><span class="tag tag-ok">Installed</span> You're using the app.</p>
<div data-phone="install" hidden><p>Put Texts on this device with its own icon and window.</p>
<p class="card-actions"><button type="button" class="btn btn-orange" data-action="install">Install the app</button></p></div>
<p data-phone="how"><strong>On an Android phone:</strong> open <strong>${escapeHtml(host)}</strong> in Chrome, log in, then tap the three dots, <strong>Add to Home screen</strong>, <strong>Install</strong>.</p>
<div data-phone="alerts-off" hidden><p>Get an alert when a customer texts, leaves a voicemail or pays a deposit.</p>
<p class="card-actions"><button type="button" class="btn btn-orange" data-action="on">Turn on alerts</button></p></div>
<div data-phone="alerts-on" hidden><p><span class="tag tag-ok">On</span> This device gets an alert when a customer texts, leaves a voicemail or pays a deposit. When the login runs out after 5 days it still gets them, without names or messages, until you log in again.</p>
<p class="card-actions"><button type="button" class="btn" data-action="test">Send a test alert</button> <button type="button" class="btn" data-action="off">Turn off</button></p></div>
<p class="warn" data-phone="blocked" hidden>Alerts are blocked on this device. On Android, hold the Texts icon, then App info, Notifications, and turn them on.</p>
<p class="muted" data-phone="status" role="status"></p>
</section>`;
}

function settingsPage(shell, { savedReplies, staff, routing, notice, appOrigin = "" }) {
  const NOTICES = {
    reply_added: "Saved reply added.",
    reply_deleted: "Saved reply removed.",
    staff_added: "Team member added.",
    staff_removed: "Team member removed.",
    routed: "Incoming texts now come to this app (and are still passed on to Hubtiger).",
    route_shared:
      "The shop number shares a Twilio Messaging Service with other numbers, so it wasn't changed automatically. Set the service's incoming address in Twilio instead.",
    route_failed: "Couldn't change the shop number's settings at Twilio. Nothing was changed.",
    invalid: "That didn't look right. Check it and try again.",
  };
  const message = notice && Object.prototype.hasOwnProperty.call(NOTICES, notice) ? NOTICES[notice] : null;
  const csrf = `<input type="hidden" name="_csrf" value="${escapeHtml(shell.csrfToken)}">`;

  let routingHtml;
  if (!routing) {
    routingHtml = `<p class="muted">Couldn't read the shop number's settings from Twilio right now.</p>`;
  } else if (!routing.found) {
    routingHtml = `<p class="warn">The shop number in this app's settings wasn't found on the Twilio account.</p>`;
  } else if (routing.pointsHere) {
    routingHtml = `<p><span class="tag tag-ok">Working</span> Incoming texts come to this app, which passes each one on to Hubtiger.</p>`;
  } else {
    routingHtml = `<p class="warn">Incoming texts currently go to: <code>${escapeHtml(routing.effectiveUrl || "nowhere")}</code>. Until they come here, customers' replies won't show in the Inbox.</p>
<form method="POST" action="/settings/route-inbound">${csrf}<button type="submit" class="btn btn-orange">Send incoming texts to this app</button></form>
<p class="muted">Each text is still passed on to Hubtiger after it arrives here.</p>`;
  }

  return appShell({
    ...shell,
    title: "Settings",
    active: "settings",
    bodyClass: "page-settings",
    body: `<div class="page">
<h1>Settings</h1>
${message ? `<p class="notice">${escapeHtml(message)}</p>` : ""}
${phoneAppCard(appOrigin)}
<section class="card">
<h2>Incoming texts</h2>
${routingHtml}
</section>
<section class="card">
<h2>Saved replies</h2>
<p class="muted">One tap inserts these into a reply. Use [first name] where the customer's first name should go.</p>
<ul class="plain">
${
  savedReplies
    .map(
      (r) => `<li><strong>${escapeHtml(r.title)}</strong><br><span>${escapeHtml(r.body)}</span>
<form method="POST" action="/settings/saved-replies/delete" class="inline">${csrf}<input type="hidden" name="id" value="${escapeHtml(r.id)}"><button type="submit" class="link-button">Remove</button></form></li>`,
    )
    .join("") || `<li class="muted">None yet.</li>`
}
</ul>
<form method="POST" action="/settings/saved-replies" class="stack">
${csrf}
<input type="text" name="title" maxlength="60" placeholder="Name, e.g. Ready for pickup" required>
<textarea name="body" maxlength="1000" rows="3" placeholder="Hi [first name], your bike is ready for pickup at Smith Creek Cycle." required></textarea>
<button type="submit" class="btn">Add saved reply</button>
</form>
</section>
<section class="card">
<h2>Team</h2>
<p class="muted">Names you can send as. Customers see the text; the name shows to the team beside each message.</p>
<ul class="plain">
${staff
  .map(
    (s) =>
      `<li>${escapeHtml(s.name)}${
        staff.length > 1
          ? ` <form method="POST" action="/settings/staff/delete" class="inline">${csrf}<input type="hidden" name="id" value="${escapeHtml(s.id)}"><button type="submit" class="link-button">Remove</button></form>`
          : ""
      }</li>`,
  )
  .join("")}
</ul>
<form method="POST" action="/settings/staff" class="row">
${csrf}
<input type="text" name="name" maxlength="40" placeholder="Name" required>
<button type="submit" class="btn">Add</button>
</form>
</section>
</div>`,
  });
}

module.exports = { APP_HEAD, appShell, inboxPage, workshopPage, automationsPage, settingsPage };

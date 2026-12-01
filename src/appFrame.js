// What every page inside the app frame needs: the left-hand menu's status
// panel, the staff list for "Signed in as", and the CSRF token. Shared by
// the inbox router and the payment pages so the menu is the same everywhere.

const security = require("./security");

function connections({ twilioMessages }) {
  return {
    shopify: Boolean(
      process.env.SHOPIFY_STORE_DOMAIN && process.env.SHOPIFY_CLIENT_ID && process.env.SHOPIFY_CLIENT_SECRET,
    ),
    twilio: Boolean(process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN && twilioMessages.shopNumber()),
    hubtiger: Boolean(process.env.HUBTIGER_INCOMING_SMS_WEBHOOK_URL),
    shopNumber: formatNumber(twilioMessages.shopNumber()),
  };
}

function formatNumber(e164) {
  const m = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(String(e164 || ""));
  return m ? `(${m[1]}) ${m[2]}-${m[3]}` : e164 || null;
}

function createFrame({ db, twilioMessages }) {
  // Who's sending: one login for the shop, so staff pick their name.
  async function currentStaff(req) {
    const staff = await db.getStaffMembers();
    let staffName = req.session.staffName;
    if (!staff.some((s) => s.name === staffName)) {
      staffName = staff.length ? staff[0].name : null;
      req.session.staffName = staffName;
    }
    return { staff, staffName };
  }

  async function shell(req) {
    const { staff, staffName } = await currentStaff(req);
    return { csrfToken: security.csrfToken(req), staff, staffName, connections: connections({ twilioMessages }) };
  }

  return { shell, currentStaff };
}

module.exports = { createFrame, connections, formatNumber };

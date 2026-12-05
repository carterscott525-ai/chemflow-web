// ChemFlow Web — send-sms Edge Function (Phase 31).
// Sends the customer one of three SHORT texts through the
// business's OWN registered texting number (Twilio, ISV model:
// Genesis holds one master account; each business has a
// subaccount + local number + its own A2P 10DLC registration —
// see functions/register-texting). Invoked fire-and-forget by
// the app (app.js) at exactly the same call sites as visit-email:
//   event 'enroute'  → "on my way" heads-up (tech tapped the
//                      button; customer arrival mode is 'before')
//   event 'checkin'  → arrival text (arrival mode 'at')
//   event 'checkout' → "service complete" text
// The customer's per-customer notification settings are enforced
// here exactly as in visit-email, BEFORE anything is logged or
// sent: 'before'/'off' suppress the check-in text, 'at'/'off'
// suppress the enroute text, notify_checkout_email === false
// suppresses the completion text.
//
// Sending is gated on the business's registration: unless
// business_texting.status is 'approved' and a texting number is
// provisioned, NOTHING is sent — the attempt is written to
// public.sms_log with status 'blocked' (only when a texting
// profile exists at all; a business that never opened the
// Texting settings gets a plain refusal and no log noise). Every
// real send attempt is logged too ('sent' / 'failed'). Texts
// always name the BUSINESS — never ChemFlow, never the provider.
//
// Secrets (set as Edge Function secrets, never in code):
//   TWILIO_ACCOUNT_SID / TWILIO_AUTH_TOKEN — the platform
//     (Genesis) master messaging account. Sends are made on the
//     business's subaccount by putting its SID in the API path.
// SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are provided
// automatically.
//
// Dependency-light on purpose: plain fetch against PostgREST +
// the provider's REST API. NOTE: this file intentionally uses no
// TypeScript-only syntax, so the Node harness
// (phase31-harness.js) can eval the module with a stubbed fetch
// and exercise the real handler.

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") || "";
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
const TWILIO_ACCOUNT_SID = Deno.env.get("TWILIO_ACCOUNT_SID") || "";
const TWILIO_AUTH_TOKEN = Deno.env.get("TWILIO_AUTH_TOKEN") || "";

// Browser callers (the ChemFlow app via supabase-js) are
// cross-origin; the settings enforcement + service-role data
// access are the real controls, so CORS can be open.
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(body, status) {
  return new Response(JSON.stringify(body), {
    status: status || 200,
    headers: { "Content-Type": "application/json", ...CORS },
  });
}

async function rest(path, init) {
  return fetch(SUPABASE_URL + "/rest/v1/" + path, {
    ...(init || {}),
    headers: {
      apikey: SERVICE_KEY,
      Authorization: "Bearer " + SERVICE_KEY,
      "Content-Type": "application/json",
      ...((init && init.headers) || {}),
    },
  });
}

async function one(path) {
  const r = await rest(path);
  if (!r.ok) return null;
  const rows = await r.json();
  return Array.isArray(rows) && rows.length ? rows[0] : null;
}

function digitsOf(v) {
  return String(v == null ? "" : v).replace(/\D/g, "");
}

// Normalize a US number to E.164 (+1XXXXXXXXXX); null when the
// value cannot be a US mobile number.
function toE164(v) {
  let d = digitsOf(v);
  if (d.length === 11 && d.charAt(0) === "1") d = d.slice(1);
  if (d.length !== 10) return null;
  return "+1" + d;
}

// sms_log.kind for an app event: both arrival texts are the
// "on my way" family; checkout is the completion text.
function smsKindForEvent(event) {
  if (event === "enroute" || event === "checkin") return "on_my_way";
  if (event === "checkout") return "complete";
  return null;
}

// Provider error codes → a plain outcome a human can act on.
// The raw provider message is never surfaced to the app.
function plainSendError(code) {
  const c = Number(code);
  if (c === 21610) return "The customer has opted out of texts from this number.";
  if (c === 21211 || c === 21614) return "The customer's phone number does not look like a valid mobile number.";
  if (c === 30034) return "Carrier registration is not approved yet, so the carriers blocked this text.";
  if (c === 21606) return "The business's texting number cannot send texts yet.";
  if (Number.isFinite(c) && c > 0) return "The text could not be sent (provider error " + c + ").";
  return "The text could not be sent.";
}

function firstNameOf(name) {
  const n = String(name || "").trim();
  return n.includes(" ") ? n.split(/\s+/)[0] : n;
}

// Best-effort log write: a logging failure must never change
// the outcome of the send itself.
async function logSms(row) {
  try {
    await rest("sms_log", {
      method: "POST",
      headers: { Prefer: "return=minimal" },
      body: JSON.stringify(row),
    });
  } catch (e) { /* ignore */ }
}

async function handleSendSms(req) {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (req.method !== "POST") return json({ sent: false, reason: "POST only" }, 405);

  let visitId = "";
  let customerId = "";
  let techId = "";
  let event = "checkout";
  try {
    const body = await req.json();
    visitId = String(body.visit_id || "");
    customerId = String(body.customer_id || "");
    techId = String(body.tech_id || "");
    if (body.event === "checkin" || body.event === "enroute") event = body.event;
  } catch (e) { /* fall through to the 400 below */ }
  if (event === "enroute") {
    if (!customerId) return json({ sent: false, reason: "customer_id required" }, 400);
  } else if (!visitId) {
    return json({ sent: false, reason: "visit_id required" }, 400);
  }
  if (!TWILIO_ACCOUNT_SID || !TWILIO_AUTH_TOKEN) {
    return json({ sent: false, reason: "twilio_not_configured" }, 500);
  }

  // Resolve the visit (visit events) and the customer.
  let visit = null;
  if (event !== "enroute") {
    visit = await one(
      "visits?id=eq." + encodeURIComponent(visitId) +
      "&select=id,customer_id,business_id,tech_id",
    );
    if (!visit) return json({ sent: false, reason: "visit not found" }, 404);
    customerId = String(visit.customer_id);
    techId = String(visit.tech_id || techId || "");
  }
  const customer = await one(
    "customers?id=eq." + encodeURIComponent(customerId) +
    "&select=name,phone,business_id,notify_arrival_mode,notify_checkout_email",
  );
  if (!customer) return json({ sent: false, reason: "customer not found" }, 404);
  const businessId = String(customer.business_id);

  // Notification settings enforcement — identical rules to
  // visit-email, checked before the texting gate and before any
  // log row, so an opted-out event leaves no trace here either.
  const arrivalMode = customer.notify_arrival_mode == null
    ? "at"
    : String(customer.notify_arrival_mode);
  if (event === "enroute" && arrivalMode !== "before") {
    return json({ sent: false, reason: "opted_out" });
  }
  if (event === "checkin" && arrivalMode !== "at") {
    return json({ sent: false, reason: "opted_out" });
  }
  if (event === "checkout" && customer.notify_checkout_email === false) {
    return json({ sent: false, reason: "opted_out" });
  }

  const to = toE164(customer.phone);
  if (!to) return json({ sent: false, reason: "no_phone" });

  // The texting gate: a business that never set texting up gets
  // a plain refusal (no log); a business whose registration is
  // not approved yet gets a 'blocked' log row and no send.
  const profile = await one(
    "business_texting?business_id=eq." + encodeURIComponent(businessId) +
    "&select=business_id,status,texting_phone_number,twilio_subaccount_sid",
  );
  if (!profile) return json({ sent: false, reason: "texting_not_set_up" });

  const kind = smsKindForEvent(event);
  const logBase = {
    business_id: businessId,
    customer_id: customerId,
    visit_id: event === "enroute" ? null : visitId,
    kind: kind,
    to_number: to,
  };
  if (profile.status !== "approved" || !profile.texting_phone_number) {
    await logSms({
      ...logBase,
      status: "blocked",
      error: "Texting registration status is " + String(profile.status) + ".",
    });
    return json({ sent: false, reason: "texting_not_approved" });
  }

  const business = await one(
    "businesses?id=eq." + encodeURIComponent(businessId) + "&select=name",
  );
  const bizName = String((business && business.name) || "Your pool service");

  let techName = "";
  if (techId) {
    const prof = await one(
      "profiles?id=eq." + encodeURIComponent(techId) + "&select=name,email",
    );
    if (prof) techName = String(prof.name || prof.email || "");
  }
  const who = techName || "Your technician";
  const first = firstNameOf(customer.name);
  const hi = first ? "Hi " + first + ", " : "";
  let text;
  if (event === "enroute") {
    text = bizName + ": " + hi + who + " is on the way and should arrive in about 15 minutes.";
  } else if (event === "checkin") {
    text = bizName + ": " + hi + who + " is here to service your pool.";
  } else {
    text = bizName + ": " + hi + "your pool service is complete. Thank you!";
  }

  // Send from the business's own number, on its subaccount
  // (master credentials + subaccount SID in the path — the
  // documented ISV pattern for the core messaging API).
  const accountPath = profile.twilio_subaccount_sid || TWILIO_ACCOUNT_SID;
  const form = new URLSearchParams({
    To: to,
    From: String(profile.texting_phone_number),
    Body: text,
  });
  let send;
  try {
    send = await fetch(
      "https://api.twilio.com/2010-04-01/Accounts/" +
        encodeURIComponent(accountPath) + "/Messages.json",
      {
        method: "POST",
        headers: {
          Authorization: "Basic " + btoa(TWILIO_ACCOUNT_SID + ":" + TWILIO_AUTH_TOKEN),
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: form.toString(),
      },
    );
  } catch (e) {
    await logSms({ ...logBase, status: "failed", error: plainSendError(0) });
    return json({ sent: false, reason: "send_failed" }, 502);
  }

  const data = await send.json().catch(() => ({}));
  if (!send.ok) {
    const plain = plainSendError(data && data.code);
    await logSms({ ...logBase, status: "failed", error: plain });
    return json({ sent: false, reason: plain }, 502);
  }

  await logSms({ ...logBase, status: "sent", twilio_sid: String(data.sid || "") || null });
  return json({ sent: true });
}

Deno.serve(function (req) { return handleSendSms(req); });

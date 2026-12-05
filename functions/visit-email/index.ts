// ChemFlow Web — visit-email Edge Function.
// Sends the customer one of three SHORT emails via the Resend API,
// invoked fire-and-forget by the app (app.js):
//   event 'checkin'  → "Your technician is here" (arrival)
//   event 'checkout' → "Your pool service is complete" (finished)
//   event 'enroute'  → "Your technician is on the way" (Phase 6b
//                      heads-up; the tech tapped "On my way" for a
//                      customer whose arrival mode is 'before')
// The visit emails fire right after a check-in or check-out lands
// online; 'enroute' fires BEFORE any visit exists and takes
// { customer_id, tech_id } instead of a visit_id. All carry the
// customer's dashboard link. A missing/invalid event defaults to
// 'checkout'.
//
// Exactly-once PER EVENT: for the visit events a row in
// public.visit_notifications keyed by (visit_id, event) is inserted
// BEFORE sending; a unique violation means that email already went
// out. The enroute guard is public.enroute_notifications keyed by
// (customer_id, day) — one heads-up per customer per day. If the
// Resend send fails, the guard row is deleted again so a later
// retry can send.
//
// Notification settings (Phase 6): configured by the business in
// the app on the customer row. The arrival email follows
// notify_arrival_mode — 'at' sends this check-in email; 'before'
// (the 15-minutes-before heads-up, sent as the 'enroute' event
// above when the tech taps "On my way") and 'off' suppress it.
// The check-out email sends unless
// notify_checkout_email is explicitly false. A suppressed event
// returns { sent: false, reason: 'opted_out' } BEFORE the guard
// row is claimed, so it never consumes its exactly-once slot.
//
// Secrets (set as Edge Function secrets, never in code):
//   RESEND_API_KEY            — Resend API key with sending access
// SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are provided automatically.
//
// Dependency-light on purpose: plain fetch against PostgREST + Resend.

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") || "";
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
const RESEND_API_KEY = Deno.env.get("RESEND_API_KEY") || "";

// Browser callers (the ChemFlow app via supabase-js) are cross-origin;
// the exactly-once guard + service-role data access are the real
// controls, so CORS can be open.
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...CORS },
  });
}

async function rest(path: string, init: RequestInit = {}): Promise<Response> {
  return fetch(SUPABASE_URL + "/rest/v1/" + path, {
    ...init,
    headers: {
      apikey: SERVICE_KEY,
      Authorization: "Bearer " + SERVICE_KEY,
      "Content-Type": "application/json",
      ...(init.headers || {}),
    },
  });
}

async function one(path: string): Promise<Record<string, unknown> | null> {
  const r = await rest(path);
  if (!r.ok) return null;
  const rows = await r.json();
  return Array.isArray(rows) && rows.length ? rows[0] : null;
}

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c] as string));
}

function num(v: unknown, d: number): string | null {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n.toFixed(d) : null;
}

// The 'enroute' event (Phase 6b): the tech tapped "On my way" in
// the app for a customer whose notify_arrival_mode is 'before'.
// Same claim-before-send / release-on-failure pattern as the visit
// events, but guarded by enroute_notifications (customer, day)
// because no visit exists yet.
async function sendEnroute(customerId: string, techId: string): Promise<Response> {
  const customer = await one(
    "customers?id=eq." + encodeURIComponent(customerId) +
    "&select=name,email,slug,dashboard_token,business_id,notify_arrival_mode",
  );
  if (!customer) return json({ sent: false, reason: "customer not found" }, 404);

  const custEmail = String(customer.email || "").trim();
  if (!custEmail) return json({ sent: false, reason: "no_email" });
  if (customer.notify_arrival_mode !== "before") {
    return json({ sent: false, reason: "opted_out" });
  }

  const business = await one(
    "businesses?id=eq." + encodeURIComponent(String(customer.business_id)) + "&select=name",
  );
  const bizName = String((business && business.name) || "Your pool service");

  // Tech display name — same source as the visit events:
  // profiles.name, falling back to the profile's email.
  let techName = "";
  if (techId) {
    const prof = await one(
      "profiles?id=eq." + encodeURIComponent(techId) + "&select=name,email",
    );
    if (prof) techName = String(prof.name || prof.email || "");
  }

  // Exactly-once guard: claim this (customer, day) before sending.
  // Day is the customer's local day (America/Los_Angeles).
  const day = new Date().toLocaleDateString("en-CA", { timeZone: "America/Los_Angeles" });
  const claim = await rest("enroute_notifications", {
    method: "POST",
    headers: { Prefer: "return=minimal" },
    body: JSON.stringify({ customer_id: customerId, day: day }),
  });
  if (claim.status === 409) return json({ sent: false, reason: "already_sent" });
  if (!claim.ok) {
    return json({ sent: false, reason: "guard insert failed: HTTP " + claim.status }, 502);
  }

  const custName = String(customer.name || "");
  const firstName = custName.includes(" ") ? custName.split(/\s+/)[0] : custName;
  const slug = String(customer.slug || "");
  const token = String(customer.dashboard_token || "");
  const dashLink = slug && token
    ? "https://" + slug + ".genesischemflow.com/?pool=" + token
    : "";

  const who = techName || "Your technician";
  const subject = "Your technician is on the way · " + bizName;
  const textLines = [
    "Hi " + (firstName || "there") + ",",
    "",
    who + " from " + bizName + " is on the way and should arrive in about 15 minutes.",
  ];
  if (dashLink) textLines.push("", "Watch your pool's live data here: " + dashLink);
  textLines.push("", "— " + bizName);
  const text = textLines.join("\n");
  const html =
    "<div style=\"font-family:-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;font-size:15px;line-height:1.5;color:#14212b\">" +
    "<p>Hi " + esc(firstName || "there") + ",</p>" +
    "<p>" + esc(who) + " from " + esc(bizName) + " is on the way and should arrive in about 15 minutes.</p>" +
    (dashLink ? "<p style=\"margin:20px 0\">Watch your pool's live data here: <a href=\"" + esc(dashLink) + "\">" + esc(dashLink) + "</a></p>" : "") +
    "<p style=\"color:#5f6f7c\">— " + esc(bizName) + "</p></div>";

  const send = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + RESEND_API_KEY,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from: bizName + " <no-reply@genesischemflow.com>",
      to: [custEmail],
      subject: subject,
      text,
      html,
    }),
  });

  if (!send.ok) {
    const errText = await send.text().catch(() => "");
    // Release this customer's claim so a later retry can send.
    await rest(
      "enroute_notifications?customer_id=eq." + encodeURIComponent(customerId) +
        "&day=eq." + encodeURIComponent(day),
      { method: "DELETE" },
    ).catch(() => {});
    return json({ sent: false, reason: "resend error: HTTP " + send.status + " " + errText }, 502);
  }

  return json({ sent: true });
}

Deno.serve(async (req: Request) => {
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
  } catch { /* fall through to the 400 below */ }
  if (event === "enroute") {
    if (!customerId) return json({ sent: false, reason: "customer_id required" }, 400);
  } else if (!visitId) {
    return json({ sent: false, reason: "visit_id required" }, 400);
  }
  if (!RESEND_API_KEY) return json({ sent: false, reason: "RESEND_API_KEY not set" }, 500);

  if (event === "enroute") return sendEnroute(customerId, techId);

  const visit = await one(
    "visits?id=eq." + encodeURIComponent(visitId) +
    "&select=id,customer_id,business_id,tech_id,finished_at,label,fc,tc,ph,orp,ta,th,stabilizer,notes",
  );
  if (!visit) return json({ sent: false, reason: "visit not found" }, 404);

  const customer = await one(
    "customers?id=eq." + encodeURIComponent(String(visit.customer_id)) +
    "&select=name,email,slug,dashboard_token,notify_arrival_mode,notify_checkout_email",
  );
  if (!customer) return json({ sent: false, reason: "customer not found" }, 404);

  const custEmail = String(customer.email || "").trim();
  if (!custEmail) return json({ sent: false, reason: "no customer email" });

  // Notification settings enforcement (see header). A missing
  // arrival-mode column (un-migrated backend) reads as undefined
  // and is treated as 'at' — today's behavior. Checked before the
  // exactly-once guard so a suppressed event never consumes its
  // guard row.
  const arrivalMode = customer.notify_arrival_mode == null
    ? "at"
    : String(customer.notify_arrival_mode);
  if (event === "checkin" && arrivalMode !== "at") {
    return json({ sent: false, reason: "opted_out" });
  }
  if (event === "checkout" && customer.notify_checkout_email === false) {
    return json({ sent: false, reason: "opted_out" });
  }

  const business = await one(
    "businesses?id=eq." + encodeURIComponent(String(visit.business_id)) + "&select=name",
  );
  const bizName = String((business && business.name) || "Your pool service");

  // Tech display name — same source the public_dashboard RPC uses:
  // profiles.name, falling back to the profile's email.
  let techName = "";
  if (visit.tech_id) {
    const prof = await one(
      "profiles?id=eq." + encodeURIComponent(String(visit.tech_id)) + "&select=name,email",
    );
    if (prof) techName = String(prof.name || prof.email || "");
  }

  // Exactly-once guard: claim this (visit, event) before sending.
  const claim = await rest("visit_notifications", {
    method: "POST",
    headers: { Prefer: "return=minimal" },
    body: JSON.stringify({ visit_id: visitId, event: event }),
  });
  if (claim.status === 409) return json({ sent: false, reason: "already sent" });
  if (!claim.ok) {
    return json({ sent: false, reason: "guard insert failed: HTTP " + claim.status }, 502);
  }

  const custName = String(customer.name || "");
  const firstName = custName.includes(" ") ? custName.split(/\s+/)[0] : custName;
  const whenText = visit.finished_at
    ? new Intl.DateTimeFormat("en-US", {
        timeZone: "America/Los_Angeles",
        weekday: "long", month: "long", day: "numeric",
        hour: "numeric", minute: "2-digit",
      }).format(new Date(String(visit.finished_at)))
    : "";

  // Chemistry as ONE line (checkout email only), e.g.
  // "pH 7.4 · ORP 720 · Free chlorine 2.0".
  const chemParts: string[] = [];
  const add = (label: string, v: unknown, d: number) => {
    const s = num(v, d);
    if (s !== null) chemParts.push(label + " " + s);
  };
  add("pH", visit.ph, 1);
  add("ORP", visit.orp, 0);
  add("Free chlorine", visit.fc, 1);
  add("Total chlorine", visit.tc, 1);
  add("Alkalinity", visit.ta, 0);
  add("Hardness", visit.th, 0);
  add("Stabilizer", visit.stabilizer, 0);
  const chemLine = chemParts.join(" · ");

  // Chemical additions as ONE short line (checkout email only), same
  // format as the dashboard feed: "Added: 16 fl oz Acid · 1 lbs
  // Chlorine". Amounts render without trailing zeros.
  let addedLine = "";
  const chemRes = await rest(
    "visit_chemicals?visit_id=eq." + encodeURIComponent(visitId) +
    "&select=chemical,amount,unit&order=created_at.asc",
  );
  if (chemRes.ok) {
    const rows = await chemRes.json().catch(() => []);
    if (Array.isArray(rows) && rows.length) {
      const amt = (v: unknown) => {
        const n = Number(v);
        return Number.isFinite(n) ? String(Math.round(n * 100) / 100) : String(v);
      };
      addedLine = "Added: " + rows.map((c: Record<string, unknown>) =>
        amt(c.amount) + " " + String(c.unit) + " " + String(c.chemical)
      ).join(" · ");
    }
  }

  const slug = String(customer.slug || "");
  const token = String(customer.dashboard_token || "");
  const dashLink = slug && token
    ? "https://" + slug + ".genesischemflow.com/?pool=" + token
    : "";

  const who = techName || "Your technician";
  const wrap = (inner: string) =>
    "<div style=\"font-family:-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;font-size:15px;line-height:1.5;color:#14212b\">" +
    "<p>Hi " + esc(firstName || "there") + ",</p>" + inner +
    "<p style=\"color:#5f6f7c\">— " + esc(bizName) + "</p></div>";

  let subject: string;
  let text: string;
  let html: string;
  if (event === "checkin") {
    subject = "Your technician is here · " + bizName;
    const textLines = [
      "Hi " + (firstName || "there") + ",",
      "",
      who + " from " + bizName + " is here to service your pool.",
    ];
    if (dashLink) textLines.push("", "Watch your pool's live data here: " + dashLink);
    textLines.push("", "— " + bizName);
    text = textLines.join("\n");
    html = wrap(
      "<p>" + esc(who) + " from " + esc(bizName) + " is here to service your pool.</p>" +
      (dashLink ? "<p style=\"margin:20px 0\">Watch your pool's live data here: <a href=\"" + esc(dashLink) + "\">" + esc(dashLink) + "</a></p>" : ""),
    );
  } else {
    subject = "Your pool service is complete · " + bizName;
    const textLines = [
      "Hi " + (firstName || "there") + ",",
      "",
      who + " has finished servicing your pool" + (whenText ? " on " + whenText : "") + ".",
    ];
    if (chemLine) textLines.push("", "Water chemistry: " + chemLine);
    if (addedLine) textLines.push(addedLine);
    if (dashLink) textLines.push("", "See your pool dashboard: " + dashLink);
    textLines.push("", "— " + bizName);
    text = textLines.join("\n");
    html = wrap(
      "<p>" + esc(who) + " has finished servicing your pool" + (whenText ? " on " + esc(whenText) : "") + ".</p>" +
      (chemLine ? "<p style=\"margin:16px 0 4px\"><strong>Water chemistry:</strong> " + esc(chemLine) + "</p>" : "") +
      (addedLine ? "<p style=\"margin:4px 0\"><strong>Added:</strong> " + esc(addedLine.slice("Added: ".length)) + "</p>" : "") +
      (dashLink ? "<p style=\"margin:20px 0\"><a href=\"" + esc(dashLink) + "\">See your pool dashboard</a></p>" : ""),
    );
  }

  const send = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + RESEND_API_KEY,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from: bizName + " <no-reply@genesischemflow.com>",
      to: [custEmail],
      subject: subject,
      text,
      html,
    }),
  });

  if (!send.ok) {
    const errText = await send.text().catch(() => "");
    // Release this event's claim so a later retry can send.
    await rest(
      "visit_notifications?visit_id=eq." + encodeURIComponent(visitId) +
        "&event=eq." + encodeURIComponent(event),
      { method: "DELETE" },
    ).catch(() => {});
    return json({ sent: false, reason: "resend error: HTTP " + send.status + " " + errText }, 502);
  }

  return json({ sent: true });
});

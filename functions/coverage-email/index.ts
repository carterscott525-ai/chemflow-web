// ChemFlow Web — coverage-email Edge Function (Phase 7).
// Sends SHORT internal emails about coverage requests via the
// Resend API, invoked fire-and-forget by the app (app.js):
//   event 'requested' → each notified candidate tech gets asked
//   event 'accepted'  → the employer learns a tech accepted and
//                       the request needs their approval
//   event 'approved'  → requester + covering tech get confirmation
//   event 'denied'    → the requester learns it was not approved
// Customers are NEVER emailed about coverage — these go only to
// team members' profile emails. Missing emails are skipped
// silently. There is no exactly-once guard: each event is a
// distinct user action in the app, fired once per action.
//
// Secrets (set as Edge Function secrets, never in code):
//   RESEND_API_KEY            — Resend API key with sending access
//                               (same secret as visit-email)
// SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are provided automatically.
//
// Dependency-light on purpose: plain fetch against PostgREST + Resend.

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") || "";
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
const RESEND_API_KEY = Deno.env.get("RESEND_API_KEY") || "";
const FROM = "ChemFlow <no-reply@genesischemflow.com>";

// Browser callers (the ChemFlow app via supabase-js) are cross-origin;
// the service-role data access is the real control, so CORS is open.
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

async function all(path: string): Promise<Array<Record<string, unknown>>> {
  const r = await rest(path);
  if (!r.ok) return [];
  const rows = await r.json().catch(() => []);
  return Array.isArray(rows) ? rows : [];
}

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c] as string));
}

function profLabel(p: Record<string, unknown> | null, fallback: string): string {
  if (!p) return fallback;
  return String(p.name || p.email || fallback);
}

async function sendEmail(to: string, subject: string, text: string): Promise<boolean> {
  const html =
    "<div style=\"font-family:-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;font-size:15px;line-height:1.5;color:#14212b\">" +
    text.split("\n").filter((l) => l.trim() !== "").map((l) => "<p>" + esc(l) + "</p>").join("") +
    "</div>";
  const send = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + RESEND_API_KEY,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ from: FROM, to: [to], subject, text, html }),
  });
  return send.ok;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (req.method !== "POST") return json({ sent: false, reason: "POST only" }, 405);

  let requestId = "";
  let event = "";
  try {
    const body = await req.json();
    requestId = String(body.request_id || "");
    event = String(body.event || "");
  } catch { /* fall through to the 400 below */ }
  if (!requestId) return json({ sent: false, reason: "request_id required" }, 400);
  if (["requested", "accepted", "approved", "denied"].indexOf(event) < 0) {
    return json({ sent: false, reason: "unknown event" }, 400);
  }
  if (!RESEND_API_KEY) return json({ sent: false, reason: "RESEND_API_KEY not set" }, 500);

  const request = await one(
    "coverage_requests?id=eq." + encodeURIComponent(requestId) +
    "&select=id,business_id,requester_id,customer_id,service_date,reason,status,accepted_by",
  );
  if (!request) return json({ sent: false, reason: "request not found" }, 404);

  const customer = await one(
    "customers?id=eq." + encodeURIComponent(String(request.customer_id)) + "&select=name",
  );
  const custName = String((customer && customer.name) || "a customer");

  const dateText = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Los_Angeles",
    weekday: "long", month: "long", day: "numeric",
  }).format(new Date(String(request.service_date) + "T12:00:00Z"));

  const profile = async (id: unknown) => id
    ? await one("profiles?id=eq." + encodeURIComponent(String(id)) + "&select=id,name,email,role")
    : null;
  const requester = await profile(request.requester_id);
  const accepter = await profile(request.accepted_by);
  const owner = await one(
    "profiles?business_id=eq." + encodeURIComponent(String(request.business_id)) +
    "&role=eq.owner&select=id,name,email,role&limit=1",
  );

  const requesterName = profLabel(requester, "A tech");
  const accepterName = profLabel(accepter, "A tech");

  let sent = 0;
  const send = async (p: Record<string, unknown> | null, subject: string, text: string) => {
    const to = String((p && p.email) || "").trim();
    if (!to) return;
    if (await sendEmail(to, subject, text)) sent++;
  };

  if (event === "requested") {
    const subject = "Coverage needed: " + custName + " on " + dateText;
    const text = requesterName + " needs coverage for " + custName + " on " + dateText +
      ". Open ChemFlow to accept.";
    const cands = await all(
      "coverage_candidates?request_id=eq." + encodeURIComponent(requestId) +
      "&status=eq.notified&select=tech_id",
    );
    for (const c of cands) {
      await send(await profile(c.tech_id), subject, text);
    }
  } else if (event === "accepted") {
    // Skip when the accepter is the owner themselves — they do not
    // need to approve their own acceptance by email.
    if (owner && (!accepter || String(accepter.id) !== String(owner.id))) {
      await send(
        owner,
        "Coverage accepted: " + custName + " on " + dateText + " — needs approval",
        accepterName + " accepted coverage for " + custName + " on " + dateText +
          " — it needs your approval in ChemFlow.",
      );
    }
  } else if (event === "approved") {
    const subject = "Coverage approved: " + custName + " on " + dateText;
    const text = "Coverage approved: " + accepterName + " covers " + custName + " on " + dateText + ".";
    await send(requester, subject, text);
    if (!accepter || !requester || String(accepter.id) !== String(requester.id)) {
      await send(accepter, subject, text);
    }
  } else if (event === "denied") {
    await send(
      requester,
      "Coverage not approved: " + custName + " on " + dateText,
      "Coverage for " + custName + " on " + dateText + " wasn't approved.",
    );
  }

  return json({ sent: sent > 0, count: sent });
});

// ChemFlow Web — invite-email Edge Function (Phase 11).
// Sends ONE email via the Resend API when an owner invites a
// technician from the Team tab, invoked fire-and-forget by the app
// (app.js) right after the invites row is inserted:
//   POST { invite_id }
// Loads the invite, the business name, and the inviting owner's
// display name, then emails the invited address. Exactly-once is
// tracked on the invite itself: invites.emailed_at is stamped ONLY
// after Resend accepts the send, and an invite that already has
// emailed_at set returns { sent: false, reason: 'already_sent' }
// without sending again. A Resend failure returns 502 and leaves
// emailed_at null, so a later retry can still send.
//
// Ships with the Resend package alongside visit-email /
// coverage-email — until it is deployed (and RESEND_API_KEY set),
// the app's fire-and-forget call simply fails silently and invites
// keep working exactly as before, minus the email.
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
// the emailed_at guard + service-role data access are the real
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

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (req.method !== "POST") return json({ sent: false, reason: "POST only" }, 405);

  let inviteId = "";
  try {
    const body = await req.json();
    inviteId = String(body.invite_id || "");
  } catch { /* fall through to the 400 below */ }
  if (!inviteId) return json({ sent: false, reason: "invite_id required" }, 400);
  if (!RESEND_API_KEY) return json({ sent: false, reason: "RESEND_API_KEY not set" }, 500);

  const invite = await one(
    "invites?id=eq." + encodeURIComponent(inviteId) +
    "&select=id,email,role,business_id,emailed_at",
  );
  if (!invite) return json({ sent: false, reason: "invite not found" }, 404);
  if (invite.emailed_at) return json({ sent: false, reason: "already_sent" });

  const inviteeEmail = String(invite.email || "").trim();
  if (!inviteeEmail) return json({ sent: false, reason: "no invite email" });

  const business = await one(
    "businesses?id=eq." + encodeURIComponent(String(invite.business_id)) + "&select=name",
  );
  const bizName = String((business && business.name) || "a pool service business");

  // The inviter is the business's owner — invites are owner-created,
  // so the owner membership's display name is the natural "from" name.
  let inviterName = "";
  const owner = await one(
    "profiles?business_id=eq." + encodeURIComponent(String(invite.business_id)) +
    "&role=eq.owner&select=name,email&order=created_at.asc&limit=1",
  );
  if (owner) inviterName = String(owner.name || owner.email || "");
  const inviter = inviterName || bizName;

  const roleWord = invite.role === "owner" ? "owner" : "technician";
  const subject = "You've been invited to join " + bizName + " on ChemFlow";
  const text = [
    "Hi,",
    "",
    inviter + " invited you to join " + bizName + " as a " + roleWord +
      " in the ChemFlow app.",
    "",
    "Sign up or sign in with this email address at " +
      "https://app.genesischemflow.com and your invitation will be " +
      "waiting in the Team tab.",
    "",
    "— ChemFlow",
  ].join("\n");
  const html =
    "<div style=\"font-family:-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;font-size:15px;line-height:1.5;color:#14212b\">" +
    "<p>Hi,</p>" +
    "<p>" + esc(inviter) + " invited you to join <strong>" + esc(bizName) + "</strong> as a " +
      esc(roleWord) + " in the ChemFlow app.</p>" +
    "<p style=\"margin:20px 0\">Sign up or sign in with this email address at " +
      "<a href=\"https://app.genesischemflow.com\">app.genesischemflow.com</a> " +
      "and your invitation will be waiting in the Team tab.</p>" +
    "<p style=\"color:#5f6f7c\">— ChemFlow</p></div>";

  const send = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + RESEND_API_KEY,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from: bizName + " <no-reply@genesischemflow.com>",
      to: [inviteeEmail],
      subject: subject,
      text,
      html,
    }),
  });

  if (!send.ok) {
    const errText = await send.text().catch(() => "");
    // emailed_at stays null — a later retry can still send.
    return json({ sent: false, reason: "resend error: HTTP " + send.status + " " + errText }, 502);
  }

  // Stamp the invite so a duplicate invocation never re-sends.
  await rest("invites?id=eq." + encodeURIComponent(inviteId), {
    method: "PATCH",
    headers: { Prefer: "return=minimal" },
    body: JSON.stringify({ emailed_at: new Date().toISOString() }),
  }).catch(() => {});

  return json({ sent: true });
});

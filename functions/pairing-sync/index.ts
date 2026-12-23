// ChemFlow Web — pairing-sync Edge Function (Phase 55).
// The database-driven pairing write-through. A Supabase Database
// Webhook on public.devices (INSERT / UPDATE / DELETE) POSTs here
// on every pairing change, and this function re-sends the app's
// pairingSync call to the business's device backend
// server-to-server — so the backend learns every pairing even if
// the owner's app was closed, offline, or missing its endpoint at
// pairing time.
//
// Why this exists (Dec 22, 2026, Jdog): the app-side write-through
// (notifyPairing in app.js) is best-effort and silently skipped
// when the business had no device_endpoint, leaving the backend
// with no row for the pool; every dose then failed with the
// generic "try again" because the backend rejected the pool's
// dashboard link as invalid. This function is the primary fix;
// the app keeps two safety nets (re-sync all pairings on open, and
// a dose that hits the invalid-link error repairs + reports).
//
// Auth: the webhook is configured with an 'x-pairing-secret'
// header; its value must match the PAIRING_SYNC_SECRET function
// secret. SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are provided
// automatically as Edge Function secrets. Dependency-light on
// purpose: plain fetch against PostgREST, like dashboard-media.

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") || "";
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
const SHARED_SECRET = Deno.env.get("PAIRING_SYNC_SECRET") || "";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

async function rest(path: string): Promise<Response> {
  return fetch(SUPABASE_URL + "/rest/v1/" + path, {
    headers: {
      apikey: <redacted>
      Authorization: <redacted>
      "Content-Type": "application/json",
    },
  });
}

async function one(path: string): Promise<Record<string, unknown> | null> {
  const r = await rest(path);
  if (!r.ok) return null;
  const rows = await r.json().catch(() => null);
  return Array.isArray(rows) && rows.length ? rows[0] : null;
}

async function syncCustomer(businessId: string, customerId: string): Promise<Response> {
  const biz = await one(
    "businesses?id=eq." + encodeURIComponent(businessId) + "&select=device_endpoint",
  );
  const endpoint = biz && typeof biz.device_endpoint === "string" ? biz.device_endpoint : "";
  if (!endpoint) return json({ ok: true, skipped: "no endpoint for business" });

  const cust = await one(
    "customers?id=eq." + encodeURIComponent(customerId) +
      "&select=slug,name,address,dashboard_token,dose_seconds",
  );
  if (!cust || !cust.slug) return json({ ok: true, skipped: "customer not found" });

  const devRes = await rest(
    "devices?customer_id=eq." + encodeURIComponent(customerId) + "&select=device_id,device_type",
  );
  const devs: Array<Record<string, unknown>> = devRes.ok
    ? await devRes.json().catch(() => [])
    : [];
  let probe = "", dispenser = "";
  for (const d of devs) {
    if (d.device_type === "probe") probe = String(d.device_id || "");
    else if (d.device_type === "dispenser") dispenser = String(d.device_id || "");
  }

  // Mirror app.js notifyPairing exactly, including Phase 52: the
  // customer's own dose length rides along only when set.
  let url = endpoint + (endpoint.includes("?") ? "&" : "?") +
    "action=pairingSync" +
    "&slug=" + encodeURIComponent(String(cust.slug)) +
    "&token=" + encodeURIComponent(String(cust.dashboard_token || "")) +
    "&probe=" + encodeURIComponent(probe) +
    "&dispenser=" + encodeURIComponent(dispenser) +
    "&name=" + encodeURIComponent(String(cust.name || "")) +
    "&address=" + encodeURIComponent(String(cust.address || ""));
  const ds = cust.dose_seconds;
  if (ds != null && Number.isFinite(Number(ds)) && Number(ds) > 0) {
    url += "&doseSecs=" + Math.floor(Number(ds));
  }

  let backend: unknown = null;
  try {
    const r = await fetch(url, { redirect: "follow" });
    backend = await r.json().catch(() => null);
    if (!r.ok) return json({ ok: false, stage: "backend http", status: r.status }, 500);
  } catch (e) {
    // Network-level failure: a 500 lets the webhook retry later.
    return json({ ok: false, stage: "backend fetch", error: String(e) }, 500);
  }
  return json({ ok: true, backend });
}

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") return json({ ok: false, error: "POST only" }, 405);
  if (!SHARED_SECRET) return json({ ok: false, error: "PAIRING_SYNC_SECRET not configured" }, 500);
  if (req.headers.get("x-pairing-secret") !== SHARED_SECRET) {
    return json({ ok: false, error: "unauthorized" }, 401);
  }

  const payload = await req.json().catch(() => null) as Record<string, unknown> | null;
  if (!payload) return json({ ok: false, error: "bad json" }, 400);

  // Database Webhook shape: { type, table, record, old_record }.
  // A direct test invoke may pass { business_id, customer_id }.
  const rec = (payload.record || {}) as Record<string, unknown>;
  const old = (payload.old_record || {}) as Record<string, unknown>;
  const customerId = String(rec.customer_id || old.customer_id || payload.customer_id || "");
  const businessId = String(rec.business_id || old.business_id || payload.business_id || "");
  if (!customerId || !businessId) {
    // Pairing rows with no customer (free devices) need no sync.
    return json({ ok: true, skipped: "no customer on row" });
  }
  return syncCustomer(businessId, customerId);
});

// ChemFlow Web — register-texting Edge Function (Phase 31).
// Files a business's carrier texting registration (A2P 10DLC)
// with the messaging provider, ISV model, following the
// provider's published ISV onboarding guide step by step:
//   Step 1: create a subaccount for the business (master creds)
//   Step 2: create + submit a Trust Hub Secondary Customer
//           Profile in the subaccount (address, business info,
//           authorized representative, address document)
//   Step 3: create + submit the A2P Trust Product (bundle)
//   Step 4: create the Brand Registration (STANDARD, low-volume
//           via SkipAutomaticSecVet — or SOLE_PROPRIETOR when the
//           business has no EIN; sole proprietors also get the
//           provider's SMS one-time-code verification triggered)
//   Step 5: create a Messaging Service in the subaccount
//   Step 6: buy a local number (business's ZIP area first) and
//           add it to the Messaging Service
//   Step 7: create the A2P Campaign on the Messaging Service —
//           ONLY once the Brand shows APPROVED (the guide is
//           explicit: do not create the campaign before brand
//           approval). If the brand is still pending, the
//           campaign is created later by the refresh path.
// Every provider response is checked; any failure marks the
// business_texting row 'rejected' with a plain-language reason
// the owner can act on, keeping whatever SIDs were already
// created so a resubmit RESUMES instead of starting over.
//
// Actions (POST body):
//   { action: 'register' }       — run/resume the onboarding
//   { action: 'refresh_status' } — poll brand/campaign status;
//     creates the campaign when the brand flips APPROVED, and
//     flips business_texting.status to 'approved' when the
//     campaign shows VERIFIED. The app calls this when the
//     owner opens Settings.
// Authorization: the caller must be an OWNER of the business.
// The caller's Supabase JWT (Authorization header, as sent by
// supabase-js functions.invoke) is verified against the Auth
// API and the caller's profile row must have role 'owner' for
// the business being registered.
//
// Secrets (set as Edge Function secrets, never in code):
//   TWILIO_ACCOUNT_SID / TWILIO_AUTH_TOKEN — platform master
//     account (Genesis). Subaccount credentials are recovered
//     per-run from the master account (the subaccount resource
//     returns its auth token to the master), never stored.
//   TWILIO_NOTIFY_EMAIL (optional) — inbox that receives
//     registration status updates from the provider; defaults
//     to the calling owner's email.
//   TWILIO_PRIMARY_PROFILE_SID (optional) — Genesis's Primary
//     Customer Profile; when set, each Secondary Profile is
//     assigned to it (guide step 1.9).
//   TWILIO_PRIVACY_POLICY_URL / TWILIO_TERMS_URL (optional) —
//     campaign registration requires both; defaults point at
//     the platform site's pages, which must exist before
//     go-live.
// SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are provided
// automatically. The EIN is used only as the registration
// number below; it is never logged and never returned.
//
// NOTE: like send-sms, this file intentionally uses no
// TypeScript-only syntax, so the Node harness
// (phase31-harness.js) can eval the module with a stubbed
// fetch and exercise the real handlers end to end.

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") || "";
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
const TWILIO_ACCOUNT_SID = Deno.env.get("TWILIO_ACCOUNT_SID") || "";
const TWILIO_AUTH_TOKEN = Deno.env.get("TWILIO_AUTH_TOKEN") || "";
const TWILIO_NOTIFY_EMAIL = Deno.env.get("TWILIO_NOTIFY_EMAIL") || "";
const TWILIO_PRIMARY_PROFILE_SID = Deno.env.get("TWILIO_PRIMARY_PROFILE_SID") || "";
const PRIVACY_POLICY_URL = Deno.env.get("TWILIO_PRIVACY_POLICY_URL") || "https://genesischemflow.com/privacy";
const TERMS_URL = Deno.env.get("TWILIO_TERMS_URL") || "https://genesischemflow.com/terms";

// Policy SIDs from the provider's ISV onboarding guide — these
// are fixed rule-set identifiers, not credentials.
const SECONDARY_PROFILE_POLICY_SID = "RNdfbf3fae0e1107f8aded0e7cead80bf5";
const A2P_PROFILE_POLICY_SID = "RNb0d4771c2c98518d916a3d4cd70a8f8b";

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

async function patchTexting(businessId, patch) {
  const r = await rest(
    "business_texting?business_id=eq." + encodeURIComponent(businessId),
    {
      method: "PATCH",
      headers: { Prefer: "return=minimal" },
      body: JSON.stringify({ ...patch, updated_at: new Date().toISOString() }),
    },
  );
  return r.ok;
}

function digitsOf(v) {
  return String(v == null ? "" : v).replace(/\D/g, "");
}

function toE164(v) {
  let d = digitsOf(v);
  if (d.length === 11 && d.charAt(0) === "1") d = d.slice(1);
  if (d.length !== 10) return null;
  return "+1" + d;
}

function sleep(ms) {
  return new Promise(function (resolve) { setTimeout(resolve, ms); });
}

// A business with a 9-digit EIN registers as a STANDARD brand;
// without one it takes the SOLE_PROPRIETOR path.
function brandTypeFor(profile) {
  return digitsOf(profile && profile.ein).length === 9 ? "STANDARD" : "SOLE_PROPRIETOR";
}

function campaignUsecaseFor(profile) {
  return brandTypeFor(profile) === "SOLE_PROPRIETOR" ? "SOLE_PROPRIETOR" : "ACCOUNT_NOTIFICATION";
}

const BUSINESS_TYPE_LABELS = {
  llc: "Limited Liability Corporation",
  corporation: "Corporation",
  partnership: "Partnership",
  nonprofit: "Non-profit Corporation",
  sole_proprietor: "Sole Proprietorship",
};

function plainBrandFailure(data) {
  const feedback = (data && data.brand_feedback) || [];
  const reason = String((data && data.failure_reason) || "");
  if (feedback.indexOf("TAX_ID") >= 0 || /tax/i.test(reason)) {
    return "The carriers could not verify the tax ID against the legal business name. Check that the name and EIN match the tax paperwork exactly, then resubmit.";
  }
  return "The carriers could not verify the business registration. Check that the legal name, EIN and address match the tax paperwork exactly, then resubmit.";
}

// ---- provider HTTP layer (form-encoded, Basic auth) ----
function basicAuth(userPass) {
  return "Basic " + btoa(userPass);
}

async function twilioCall(method, url, auth, params) {
  const init = { method: method, headers: { Authorization: basicAuth(auth) } };
  if (params) {
    const form = new URLSearchParams();
    Object.keys(params).forEach(function (k) {
      const v = params[k];
      if (v === undefined || v === null) return;
      if (Array.isArray(v)) v.forEach(function (item) { form.append(k, String(item)); });
      else form.append(k, String(v));
    });
    init.headers["Content-Type"] = "application/x-www-form-urlencoded";
    init.body = form.toString();
  }
  const r = await fetch(url, init);
  const data = await r.json().catch(() => ({}));
  return { ok: r.ok, status: r.status, data: data || {} };
}

function twilioPost(url, auth, params) {
  return twilioCall("POST", url, auth, params);
}

function twilioGet(url, auth) {
  return twilioCall("GET", url, auth, null);
}

function masterAuth() {
  return TWILIO_ACCOUNT_SID + ":" + TWILIO_AUTH_TOKEN;
}

// The subaccount's own credentials, recovered from the master
// account (the Account resource exposes its auth token to the
// owning master account). Used for Trust Hub / Messaging calls,
// which the ISV guide makes as the customer's account. The
// token lives only in this invocation's memory — never stored,
// never logged.
async function subAuth(subSid, knownToken) {
  if (knownToken) return subSid + ":" + knownToken;
  const r = await twilioGet(
    "https://api.twilio.com/2010-04-01/Accounts/" + encodeURIComponent(subSid) + ".json",
    masterAuth(),
  );
  if (!r.ok || !r.data.auth_token) {
    throw new Error("We could not open the business's messaging account. Please try submitting again.");
  }
  return subSid + ":" + String(r.data.auth_token);
}

// ---- caller authorization ----
// Verify the caller's Supabase JWT and require an owner profile
// for the business. Returns the caller's profile row or null.
async function callerOwner(req) {
  const header = req.headers.get("Authorization") || req.headers.get("authorization") || "";
  const jwt = header.replace(/^Bearer\s+/i, "").trim();
  if (!jwt || jwt === SERVICE_KEY) return null;
  const who = await fetch(SUPABASE_URL + "/auth/v1/user", {
    headers: { apikey: SERVICE_KEY, Authorization: "Bearer " + jwt },
  });
  if (!who.ok) return null;
  const user = await who.json().catch(() => null);
  if (!user || !user.id) return null;
  const profile = await one(
    "profiles?id=eq." + encodeURIComponent(String(user.id)) +
    "&select=id,business_id,role,name,email",
  );
  if (!profile || profile.role !== "owner") return null;
  return profile;
}

// ---- campaign creation (shared by register + refresh) ----
async function createCampaign(auth, row) {
  // The provider asks ISVs to rate-limit brand/campaign calls.
  await sleep(1100);
  const legal = String(row.legal_business_name || "");
  const samples = [
    legal + ": Your pool technician is on the way and should arrive in about 15 minutes.",
    legal + ": Your pool service is complete. Thank you!",
  ];
  const r = await twilioPost(
    "https://messaging.twilio.com/v1/Services/" +
      encodeURIComponent(String(row.messaging_service_sid)) + "/Compliance/Usa2p",
    auth,
    {
      BrandRegistrationSid: String(row.brand_sid),
      Description:
        legal + " sends service notification texts to its pool service customers: " +
        "an on-the-way heads-up before a scheduled visit and a service-complete " +
        "message afterwards. No marketing messages are sent on this campaign.",
      MessageFlow:
        "Customers opt in when they sign up for pool service with " + legal +
        " and provide their mobile number for service notifications. " +
        "Customers can opt out at any time by replying STOP and get help by replying HELP.",
      MessageSamples: samples,
      UsAppToPersonUsecase: campaignUsecaseFor(row),
      HasEmbeddedLinks: "false",
      HasEmbeddedPhone: "false",
      PrivacyPolicyUrl: PRIVACY_POLICY_URL,
      TermsAndConditionsUrl: TERMS_URL,
    },
  );
  if (!r.ok) return { ok: false, error: r.data };
  return {
    ok: true,
    sid: String(r.data.sid || ""),
    status: String(r.data.campaign_status || "IN_PROGRESS"),
  };
}

// ---- the onboarding run ----
// Throws Error(plainReason) on any failed step; the caller
// records it as the rejection reason.
async function runRegistration(row, caller) {
  const businessId = String(row.business_id);
  const legal = String(row.legal_business_name || "").trim();
  const soleProp = brandTypeFor(row) === "SOLE_PROPRIETOR";
  const notifyEmail = TWILIO_NOTIFY_EMAIL || String(caller.email || "");
  const state = { ...row };

  async function persist(patch) {
    Object.assign(state, patch);
    await patchTexting(businessId, patch);
  }
  function stepFail(what, data) {
    const detail = data && data.message ? " " + String(data.message) : "";
    throw new Error("Registration stopped while " + what + "." + detail + " Check the details and resubmit.");
  }

  // Step 1 — subaccount.
  let knownSubToken = "";
  if (!state.twilio_subaccount_sid) {
    const r = await twilioPost(
      "https://api.twilio.com/2010-04-01/Accounts.json",
      masterAuth(),
      { FriendlyName: legal + " (ChemFlow)" },
    );
    if (!r.ok || !r.data.sid) stepFail("creating the messaging account", r.data);
    knownSubToken = String(r.data.auth_token || "");
    await persist({ twilio_subaccount_sid: String(r.data.sid) });
  }
  const subSid = String(state.twilio_subaccount_sid);
  const auth = await subAuth(subSid, knownSubToken);

  // Step 2 — Secondary Customer Profile.
  if (!state.secondary_profile_sid) {
    const addr = await twilioPost(
      "https://api.twilio.com/2010-04-01/Accounts/" + encodeURIComponent(subSid) + "/Addresses.json",
      auth,
      {
        CustomerName: legal,
        FriendlyName: legal + " address",
        Street: String(row.addr_street || ""),
        City: String(row.addr_city || ""),
        Region: String(row.addr_state || ""),
        PostalCode: String(row.addr_zip || ""),
        IsoCountry: "US",
      },
    );
    if (!addr.ok || !addr.data.sid) stepFail("saving the business address", addr.data);

    const prof = await twilioPost(
      "https://trusthub.twilio.com/v1/CustomerProfiles",
      auth,
      {
        FriendlyName: legal + " Secondary Customer Profile",
        Email: notifyEmail,
        PolicySid: SECONDARY_PROFILE_POLICY_SID,
      },
    );
    if (!prof.ok || !prof.data.sid) stepFail("creating the business profile", prof.data);
    const profileSid = String(prof.data.sid);

    const bizAttrs = {
      business_name: legal,
      business_type: BUSINESS_TYPE_LABELS[String(row.business_type || "")] || "Limited Liability Corporation",
      business_regions_of_operation: "USA_AND_CANADA",
      business_identity: "direct_customer",
      business_industry: "PROFESSIONAL_SERVICES",
    };
    if (!soleProp) {
      bizAttrs.business_registration_identifier = "EIN";
      bizAttrs.business_registration_number = digitsOf(row.ein);
    }
    const bizUser = await twilioPost(
      "https://trusthub.twilio.com/v1/EndUsers",
      auth,
      {
        FriendlyName: legal + " - Business Information",
        Type: "customer_profile_business_information",
        Attributes: JSON.stringify(bizAttrs),
      },
    );
    if (!bizUser.ok || !bizUser.data.sid) stepFail("saving the business information", bizUser.data);

    const repName = String(caller.name || "").trim();
    const repParts = repName ? repName.split(/\s+/) : [];
    const repAttrs = {
      first_name: repParts[0] || "Owner",
      last_name: repParts.slice(1).join(" ") || "Owner",
      email: String(caller.email || ""),
      business_title: "Owner",
      job_position: "Owner",
    };
    const repMobile = toE164(row.contact_mobile);
    if (repMobile) repAttrs.phone_number = repMobile;
    const repUser = await twilioPost(
      "https://trusthub.twilio.com/v1/EndUsers",
      auth,
      {
        FriendlyName: legal + " - Authorized Representative",
        Type: "authorized_representative_1",
        Attributes: JSON.stringify(repAttrs),
      },
    );
    if (!repUser.ok || !repUser.data.sid) stepFail("saving the business contact", repUser.data);

    const addrDoc = await twilioPost(
      "https://trusthub.twilio.com/v1/SupportingDocuments",
      auth,
      {
        FriendlyName: legal + " - Business Address",
        Type: "customer_profile_address",
        Attributes: JSON.stringify({ address_sids: String(addr.data.sid) }),
      },
    );
    if (!addrDoc.ok || !addrDoc.data.sid) stepFail("saving the business address", addrDoc.data);

    const assignUrl = "https://trusthub.twilio.com/v1/CustomerProfiles/" +
      encodeURIComponent(profileSid) + "/EntityAssignments";
    const objects = [String(bizUser.data.sid), String(repUser.data.sid), String(addrDoc.data.sid)];
    if (TWILIO_PRIMARY_PROFILE_SID) objects.push(TWILIO_PRIMARY_PROFILE_SID);
    for (const objectSid of objects) {
      const a = await twilioPost(assignUrl, auth, { ObjectSid: objectSid });
      if (!a.ok) stepFail("assembling the business profile", a.data);
    }

    const evalProf = await twilioPost(
      "https://trusthub.twilio.com/v1/CustomerProfiles/" +
        encodeURIComponent(profileSid) + "/Evaluations",
      auth,
      { PolicySid: SECONDARY_PROFILE_POLICY_SID },
    );
    if (!evalProf.ok) stepFail("checking the business profile", evalProf.data);
    if (evalProf.data.status !== "compliant") {
      let why = "";
      const results = evalProf.data.results || [];
      for (const res of results) {
        if (res && res.failure_reason) { why = String(res.failure_reason); break; }
      }
      throw new Error(
        "The carriers could not accept the business information" +
        (why ? ": " + why : ".") +
        " Check that the legal name, EIN and address match the tax paperwork exactly, then resubmit.",
      );
    }
    const submitProf = await twilioPost(
      "https://trusthub.twilio.com/v1/CustomerProfiles/" + encodeURIComponent(profileSid),
      auth,
      { Status: "pending-review" },
    );
    if (!submitProf.ok) stepFail("submitting the business profile", submitProf.data);
    await persist({ secondary_profile_sid: profileSid });
  }

  // Step 3 — A2P Trust Product.
  if (!state.a2p_profile_sid) {
    const tp = await twilioPost(
      "https://trusthub.twilio.com/v1/TrustProducts",
      auth,
      {
        FriendlyName: legal + " A2P Trust Product",
        Email: notifyEmail,
        PolicySid: A2P_PROFILE_POLICY_SID,
      },
    );
    if (!tp.ok || !tp.data.sid) stepFail("creating the messaging profile", tp.data);
    const tpSid = String(tp.data.sid);

    const a2pUser = await twilioPost(
      "https://trusthub.twilio.com/v1/EndUsers",
      auth,
      {
        FriendlyName: legal + " - Messaging Profile",
        Type: "us_a2p_messaging_profile_information",
        Attributes: JSON.stringify({
          company_type: row.business_type === "nonprofit" ? "not-for-profit" : "private",
          brand_contact_email: String(caller.email || ""),
        }),
      },
    );
    if (!a2pUser.ok || !a2pUser.data.sid) stepFail("saving the messaging profile", a2pUser.data);

    const tpAssign = "https://trusthub.twilio.com/v1/TrustProducts/" +
      encodeURIComponent(tpSid) + "/EntityAssignments";
    const a1 = await twilioPost(tpAssign, auth, { ObjectSid: String(a2pUser.data.sid) });
    if (!a1.ok) stepFail("assembling the messaging profile", a1.data);
    const a2 = await twilioPost(tpAssign, auth, { ObjectSid: String(state.secondary_profile_sid) });
    if (!a2.ok) stepFail("assembling the messaging profile", a2.data);

    const evalTp = await twilioPost(
      "https://trusthub.twilio.com/v1/TrustProducts/" +
        encodeURIComponent(tpSid) + "/Evaluations",
      auth,
      { PolicySid: A2P_PROFILE_POLICY_SID },
    );
    if (!evalTp.ok) stepFail("checking the messaging profile", evalTp.data);
    if (evalTp.data.status !== "compliant") {
      throw new Error("The carriers could not accept the messaging profile information. Check the details and resubmit.");
    }
    const submitTp = await twilioPost(
      "https://trusthub.twilio.com/v1/TrustProducts/" + encodeURIComponent(tpSid),
      auth,
      { Status: "pending-review" },
    );
    if (!submitTp.ok) stepFail("submitting the messaging profile", submitTp.data);
    await persist({ a2p_profile_sid: tpSid });
  }

  // Step 4 — Brand Registration.
  if (!state.brand_sid) {
    await sleep(1100); // provider rate-limit guidance for brand calls
    const brandParams = {
      CustomerProfileBundleSid: String(state.secondary_profile_sid),
      A2PProfileBundleSid: String(state.a2p_profile_sid),
      BrandType: brandTypeFor(row),
    };
    // Low-volume standard brands may skip secondary vetting;
    // that is the tier pool-service notification volume fits.
    if (!soleProp) brandParams.SkipAutomaticSecVet = "true";
    const brand = await twilioPost(
      "https://messaging.twilio.com/v1/a2p/BrandRegistrations",
      auth,
      brandParams,
    );
    if (!brand.ok || !brand.data.sid) stepFail("registering the business with the carriers", brand.data);
    await persist({
      brand_sid: String(brand.data.sid),
      brand_status: String(brand.data.status || "PENDING"),
    });
    if (state.brand_status === "FAILED") {
      throw new Error(plainBrandFailure(brand.data));
    }
    if (soleProp) {
      // Sole proprietors verify ownership of their mobile by a
      // one-time code the provider texts to it. Trigger it now;
      // a failure here does not undo the brand — the refresh
      // path keeps polling the brand status either way.
      await twilioPost(
        "https://messaging.twilio.com/v1/a2p/BrandRegistrations/" +
          encodeURIComponent(String(state.brand_sid)) + "/SmsOtp",
        auth,
        {},
      ).catch(() => null);
    }
  }

  // Step 5 — Messaging Service.
  if (!state.messaging_service_sid) {
    const svc = await twilioPost(
      "https://messaging.twilio.com/v1/Services",
      auth,
      { FriendlyName: legal + " messages" },
    );
    if (!svc.ok || !svc.data.sid) stepFail("setting up the messaging service", svc.data);
    await persist({ messaging_service_sid: String(svc.data.sid) });
  }

  // Step 6 — buy the local number and add it to the service.
  if (!state.texting_phone_number) {
    const zip = encodeURIComponent(String(row.addr_zip || ""));
    let avail = await twilioGet(
      "https://api.twilio.com/2010-04-01/Accounts/" + encodeURIComponent(subSid) +
        "/AvailablePhoneNumbers/US/Local.json?SmsEnabled=true&PageSize=5" +
        (zip ? "&InPostalCode=" + zip : ""),
      auth,
    );
    let numbers = (avail.ok && avail.data.available_phone_numbers) || [];
    if (!numbers.length && zip) {
      avail = await twilioGet(
        "https://api.twilio.com/2010-04-01/Accounts/" + encodeURIComponent(subSid) +
          "/AvailablePhoneNumbers/US/Local.json?SmsEnabled=true&PageSize=5",
        auth,
      );
      numbers = (avail.ok && avail.data.available_phone_numbers) || [];
    }
    if (!numbers.length || !numbers[0].phone_number) {
      throw new Error("No local texting numbers were available to assign. Please try submitting again.");
    }
    const bought = await twilioPost(
      "https://api.twilio.com/2010-04-01/Accounts/" + encodeURIComponent(subSid) +
        "/IncomingPhoneNumbers.json",
      auth,
      { PhoneNumber: String(numbers[0].phone_number) },
    );
    if (!bought.ok || !bought.data.sid) stepFail("assigning the texting number", bought.data);
    const attached = await twilioPost(
      "https://messaging.twilio.com/v1/Services/" +
        encodeURIComponent(String(state.messaging_service_sid)) + "/PhoneNumbers",
      auth,
      { PhoneNumberSid: String(bought.data.sid) },
    );
    if (!attached.ok) stepFail("connecting the texting number", attached.data);
    await persist({ texting_phone_number: String(bought.data.phone_number || numbers[0].phone_number) });
  }

  // Step 7 — campaign, only once the brand is approved. Most
  // brands are still PENDING at this point; the refresh path
  // creates the campaign when approval lands.
  if (!state.campaign_sid && state.brand_status === "APPROVED") {
    const camp = await createCampaign(auth, state);
    if (camp.ok) {
      await persist({ campaign_sid: camp.sid, campaign_status: camp.status });
    } else {
      await persist({ campaign_status: "CREATE_FAILED" });
    }
  }

  await persist({ status: "pending", rejection_reason: null });
  return state;
}

// ---- status refresh ----
async function runRefresh(row) {
  const businessId = String(row.business_id);
  const state = { ...row };
  async function persist(patch) {
    Object.assign(state, patch);
    await patchTexting(businessId, patch);
  }
  if (!state.twilio_subaccount_sid) {
    return { status: state.status, brand_status: state.brand_status, campaign_status: state.campaign_status };
  }
  const auth = await subAuth(String(state.twilio_subaccount_sid), "");

  if (state.secondary_profile_sid) {
    const prof = await twilioGet(
      "https://trusthub.twilio.com/v1/CustomerProfiles/" +
        encodeURIComponent(String(state.secondary_profile_sid)),
      auth,
    );
    if (prof.ok && prof.data.status === "twilio-rejected") {
      await persist({
        status: "rejected",
        rejection_reason: "The carriers rejected the business information. Check that the legal name, EIN and address match the tax paperwork exactly, then resubmit.",
      });
      return { status: state.status, brand_status: state.brand_status, campaign_status: state.campaign_status };
    }
  }

  if (state.brand_sid) {
    const brand = await twilioGet(
      "https://messaging.twilio.com/v1/a2p/BrandRegistrations/" +
        encodeURIComponent(String(state.brand_sid)),
      auth,
    );
    if (brand.ok && brand.data.status) {
      await persist({ brand_status: String(brand.data.status) });
      if (state.brand_status === "FAILED" || state.brand_status === "SUSPENDED") {
        await persist({ status: "rejected", rejection_reason: plainBrandFailure(brand.data) });
        return { status: state.status, brand_status: state.brand_status, campaign_status: state.campaign_status };
      }
    }
  }

  if (state.brand_status === "APPROVED" && state.messaging_service_sid) {
    if (!state.campaign_sid) {
      const camp = await createCampaign(auth, state);
      if (camp.ok) {
        await persist({ campaign_sid: camp.sid, campaign_status: camp.status });
      } else {
        await persist({ campaign_status: "CREATE_FAILED" });
      }
    }
    if (state.campaign_sid) {
      const camp = await twilioGet(
        "https://messaging.twilio.com/v1/Services/" +
          encodeURIComponent(String(state.messaging_service_sid)) +
          "/Compliance/Usa2p/" + encodeURIComponent(String(state.campaign_sid)),
        auth,
      );
      if (camp.ok && camp.data.campaign_status) {
        await persist({ campaign_status: String(camp.data.campaign_status) });
        if (state.campaign_status === "VERIFIED") {
          await persist({ status: "approved", rejection_reason: null });
        } else if (state.campaign_status === "FAILED") {
          await persist({
            status: "rejected",
            rejection_reason: "The carriers rejected the messaging campaign. Check the registration details and resubmit, or contact Genesis for help.",
          });
        }
      }
    }
  }
  return { status: state.status, brand_status: state.brand_status, campaign_status: state.campaign_status };
}

// ---- handler ----
async function handleRegisterTexting(req) {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (req.method !== "POST") return json({ ok: false, reason: "POST only" }, 405);

  const caller = await callerOwner(req);
  if (!caller) return json({ ok: false, reason: "owner_only" }, 403);

  let action = "register";
  let businessId = String(caller.business_id || "");
  try {
    const body = await req.json();
    if (body && body.action === "refresh_status") action = "refresh_status";
    if (body && body.business_id) businessId = String(body.business_id);
  } catch (e) { /* defaults above */ }
  if (!businessId || businessId !== String(caller.business_id)) {
    return json({ ok: false, reason: "owner_only" }, 403);
  }

  const row = await one(
    "business_texting?business_id=eq." + encodeURIComponent(businessId) + "&select=*",
  );

  if (action === "refresh_status") {
    if (!row) return json({ ok: true, status: "not_started" });
    if (!TWILIO_ACCOUNT_SID || !TWILIO_AUTH_TOKEN) {
      return json({ ok: true, status: String(row.status || "not_started") });
    }
    try {
      const out = await runRefresh(row);
      return json({ ok: true, ...out });
    } catch (e) {
      return json({ ok: true, status: String(row.status || "not_started") });
    }
  }

  // action: register
  if (!row) return json({ ok: false, reason: "no_profile" }, 400);
  if (!TWILIO_ACCOUNT_SID || !TWILIO_AUTH_TOKEN) {
    // Platform messaging account not connected yet — this is
    // NOT the business's fault, so the row is left untouched.
    // Returned as 200 with ok:false on purpose: it is an
    // expected platform state, and the app reads the reason
    // from the body (a 500 would hide it behind an invoke
    // error).
    return json({ ok: false, reason: "not_switched_on" });
  }
  if (!String(row.legal_business_name || "").trim()) {
    await patchTexting(businessId, {
      status: "rejected",
      rejection_reason: "Add the legal business name exactly as it appears on the tax paperwork, then resubmit.",
    });
    return json({ ok: false, reason: "missing_legal_name" });
  }
  if (brandTypeFor(row) === "SOLE_PROPRIETOR" && String(row.business_type || "") !== "sole_proprietor") {
    await patchTexting(businessId, {
      status: "rejected",
      rejection_reason: "Add the 9-digit EIN from the tax paperwork — or choose Sole proprietor if the business has no EIN — then resubmit.",
    });
    return json({ ok: false, reason: "missing_ein" });
  }
  if (brandTypeFor(row) === "SOLE_PROPRIETOR" && !toE164(row.contact_mobile)) {
    await patchTexting(businessId, {
      status: "rejected",
      rejection_reason: "Add your mobile number — the carriers text a one-time verification code to it — then resubmit.",
    });
    return json({ ok: false, reason: "missing_mobile" });
  }

  try {
    const state = await runRegistration(row, caller);
    return json({ ok: true, status: "pending", brand_status: state.brand_status || null });
  } catch (e) {
    const reason = e && e.message ? String(e.message) : "Registration failed. Check the details and resubmit.";
    await patchTexting(businessId, { status: "rejected", rejection_reason: reason });
    return json({ ok: false, reason: reason });
  }
}

Deno.serve(function (req) { return handleRegisterTexting(req); });

// ChemFlow Web — app logic (Phase 1 field core + one-tap check-in + Phase 2 office)
// Multi-tenant PWA on Supabase (Postgres + Auth + Storage, RLS-enforced tenancy).
(function(){
'use strict';
// Phase 16: snapshot the auth-link hash before creating the Supabase
// client. Supabase consumes (and may strip) the recovery/error fragment
// while it establishes the recovery session, so later code cannot rely
// on location.hash still describing the link the user arrived on.
var initialAuthHash = String(window.location.hash || '');
if(!window.CF_CONFIG || !window.CF_CONFIG.url || window.CF_CONFIG.url.indexOf('YOUR-PROJECT') === 0){
  document.body.innerHTML = '<p style="padding:20px;font-family:sans-serif">ChemFlow is not configured yet (missing backend keys in config.js).</p>';
  return;
}
// Phase 21: if the Supabase CDN script did not load (offline cold
// start, CDN hiccup), say so plainly instead of dying on an undefined
// global and leaving a blank app.
if(!window.supabase || !window.supabase.createClient){
  document.body.innerHTML = '<div style="padding:32px 20px;font-family:sans-serif;max-width:480px;margin:40px auto;text-align:center">' +
    '<h2 style="margin:0 0 10px">Couldn\'t load — check your connection and reopen the app</h2>' +
    '<p style="color:#555">ChemFlow needs a connection the first time it opens. Check your signal or Wi-Fi, then close and reopen the app.</p></div>';
  return;
}
var sb = window.supabase.createClient(window.CF_CONFIG.url, window.CF_CONFIG.anonKey);

// Steps seeded for a new business's "Standard Visit" template — the exact
// Genesis ChemFlo template steps (read from the sheet 2026-11-26); editable
// per business in Settings.
var DEFAULT_STEPS = ["Check probe is online", "Log chemistry (pH, ORP, chlorine)", "Check dispenser status", "Add service notes"];

var me = null;          // ACTIVE membership row (Phase 11: profiles = memberships)
var memberships = [];   // Phase 11: all of the user's membership rows, one per team
var myInvites = [];     // Phase 11: pending invites for my email [{invite, bizName}]
var myUid = null;       // Phase 11: auth user id (profiles.user_id)
var myEmail = '';       // Phase 11: signed-in email (invites match on it)
var business = null;    // business row
var profilesMap = {};   // id -> profile
var template = null;    // checklist template row
var ci = null;          // active check-in state
var editingCustomerId = null;
var editingJobId = null;      // Phase 21: job the Office form is editing (null = new job)
var editingQuoteId = null;    // Phase 17: quote the Office form is editing
var editingQuote = null;      // Phase 17: that quote's row as loaded (pre-edit)
var coverageRequests = [];    // Phase 7: coverage_requests rows for my business
var coverageCandidates = [];  // Phase 7: coverage_candidates rows for those requests
var covCustomers = {};        // Phase 7: id -> customer (names for the Coverage view)
var covFormCustomer = null;   // Phase 7: customer the coverage form is open for
var routeTechId = null;       // Phase 12: membership id whose route is being viewed
var routeOverridesByCustomer = {}; // Phase 12: customer id -> today's override row
var dueJobsMap = {};          // Phase 25: customer id -> open, dated, due-or-overdue job rows (rebuilt per route render)
var dueEquipMap = {};         // Phase 25: customer id -> equipment rows (rebuilt per route render; due state via dueInfo)

function $(id){ return document.getElementById(id); }
function esc(s){ return String(s == null ? '' : s).replace(/[&<>"']/g, function(c){ return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]; }); }
function num(id){ var v = $(id).value.trim(); if(v === '') return null; var n = parseFloat(v); return isNaN(n) ? null : n; }
function showErr(id, msg){ var e = $(id); if(!e) return; e.textContent = msg || ''; e.style.display = msg ? 'block' : 'none'; }
function showOk(id, msg){ var e = $(id); if(!e) return; e.textContent = msg || ''; e.style.display = msg ? 'block' : 'none'; }
// Phase 21: disable a button while its save is in flight; the returned
// function restores it (enabled + original label) when the work settles.
function guardBtn(btn){
  if(!btn || btn.disabled) return null;
  var orig = btn.textContent;
  btn.disabled = true;
  return function(){ btn.disabled = false; btn.textContent = orig; };
}
// Phase 21 (S6): fetch with a hard timeout so a slow device endpoint
// can never leave Refresh / Dose spinning forever.
function fetchWithTimeout(url, opts, ms){
  opts = opts || {};
  if(typeof AbortController === 'undefined') return fetch(url, opts);
  var ctl = new AbortController();
  opts.signal = ctl.signal;
  var t = setTimeout(function(){ try { ctl.abort(); } catch(e){} }, ms || 45000);
  return fetch(url, opts).then(function(r){ clearTimeout(t); return r; }, function(e){ clearTimeout(t); throw e; });
}
function fetchTimedOut(e){ return !!(e && (e.name === 'AbortError' || /abort/i.test(String(e && e.message || '')))); }
function todayName(){ return new Date().toLocaleDateString('en-US', { weekday: 'long' }); }
function dateKey(){ return new Date().toLocaleDateString('en-CA'); } // YYYY-MM-DD local
function dayBoundsISO(){
  var start = new Date(); start.setHours(0,0,0,0);
  var end = new Date(start); end.setDate(end.getDate() + 1);
  return { start: start.toISOString(), end: end.toISOString() };
}

/* ---------------- offline queue (IndexedDB) ---------------- */
var idb = null;
function idbOpen(){
  return new Promise(function(res, rej){
    if(idb) return res(idb);
    var req = indexedDB.open('chemflow', 1);
    req.onupgradeneeded = function(){ req.result.createObjectStore('queue', { keyPath: 'qid', autoIncrement: true }); };
    req.onsuccess = function(){ idb = req.result; res(idb); };
    req.onerror = function(){ rej(req.error); };
  });
}
function queueAdd(item){
  return idbOpen().then(function(db){
    return new Promise(function(res, rej){
      var tx = db.transaction('queue', 'readwrite');
      tx.objectStore('queue').add(item);
      tx.oncomplete = res; tx.onerror = function(){ rej(tx.error); };
    });
  });
}
function queueAll(){
  return idbOpen().then(function(db){
    return new Promise(function(res, rej){
      var out = [];
      var cur = db.transaction('queue', 'readonly').objectStore('queue').openCursor();
      cur.onsuccess = function(){ var c = cur.result; if(c){ out.push(c.value); c.continue(); } else res(out); };
      cur.onerror = function(){ rej(cur.error); };
    });
  });
}
function queueRemove(qid){
  return idbOpen().then(function(db){
    return new Promise(function(res){
      var tx = db.transaction('queue', 'readwrite');
      tx.objectStore('queue').delete(qid);
      tx.oncomplete = res; tx.onerror = res;
    });
  });
}
function pendingSet(){
  try { return JSON.parse(localStorage.getItem('cf_pending_' + dateKey()) || '[]'); } catch(e){ return []; }
}
function markPending(customerId){
  var s = pendingSet(); if(s.indexOf(customerId) < 0) s.push(customerId);
  localStorage.setItem('cf_pending_' + dateKey(), JSON.stringify(s));
}

/* ------- one-tap check-in helpers (Carter's rule, 2026-11-26) ------- */
function newUuid(){
  if(window.crypto && crypto.randomUUID) return crypto.randomUUID();
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function(ch){ var r = (Math.random() * 16) | 0; var v = ch === 'x' ? r : ((r & 0x3) | 0x8); return v.toString(16); });
}
function getPos(){
  // GPS is a bonus, never a blocker: resolve with the position if the phone
  // offers one quickly, otherwise null after ~3.5s.
  return new Promise(function(res){
    if(!navigator.geolocation) return res(null);
    var done = false;
    var t = setTimeout(function(){ if(!done){ done = true; res(null); } }, 3500);
    try {
      navigator.geolocation.getCurrentPosition(function(p){
        if(done) return; done = true; clearTimeout(t);
        res({ lat: p.coords.latitude, lng: p.coords.longitude });
      }, function(){ if(!done){ done = true; clearTimeout(t); res(null); } }, { timeout: 10000, maximumAge: 60000 });
    } catch(e){ if(!done){ done = true; clearTimeout(t); res(null); } }
  });
}
function fmtTime(iso){
  var d = new Date(iso);
  return isNaN(d) ? '' : d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
}
function localOpenMap(){
  try { return JSON.parse(localStorage.getItem('cf_open_' + dateKey()) || '{}'); } catch(e){ return {}; }
}
function setLocalOpen(customerId, visitId, startedAtIso){
  var m = localOpenMap(); m[customerId] = { visitId: visitId, startedAt: startedAtIso };
  try { localStorage.setItem('cf_open_' + dateKey(), JSON.stringify(m)); } catch(e){}
}
function clearLocalOpen(customerId, visitId){
  var m = localOpenMap();
  if(m[customerId] && (!visitId || m[customerId].visitId === visitId)) delete m[customerId];
  try { localStorage.setItem('cf_open_' + dateKey(), JSON.stringify(m)); } catch(e){}
}

/* ------- Phase 3: customer dashboard addresses ------- */
// Slug rule matches the existing auto-website flow: the customer's name
// lowercased with non-alphanumerics removed, then 2, 3, ... appended while
// the slug is taken. Slugs are unique across the whole platform (enforced
// by a unique index in phase3.sql); the read below only sees this
// business's customers (RLS), so a cross-business collision surfaces as an
// insert error and the save handler retries with the next suffix.
function slugifyName(name){ return String(name || '').toLowerCase().replace(/[^a-z0-9]/g, ''); }
function slugCandidate(base, k){ return k === 0 ? base : base + (k + 1); }
function uniqueSlug(name, startK){
  var base = slugifyName(name) || 'pool';
  return sb.from('customers').select('slug').not('slug', 'is', null).then(function(r){
    var taken = {};
    (r.data || []).forEach(function(row){ taken[row.slug] = true; });
    var k = startK || 0;
    while(taken[slugCandidate(base, k)]) k++;
    return slugCandidate(base, k);
  });
}
function newDashboardToken(){
  // 40 hex chars, like the existing system's dashboard tokens.
  var out = '';
  if(window.crypto && crypto.getRandomValues){
    var bytes = new Uint8Array(20);
    crypto.getRandomValues(bytes);
    Array.prototype.forEach.call(bytes, function(b){ out += ('0' + b.toString(16)).slice(-2); });
  } else {
    for(var i = 0; i < 40; i++) out += '0123456789abcdef'[Math.floor(Math.random() * 16)];
  }
  return out;
}
function dashboardUrl(c){ return c && c.slug ? 'https://' + c.slug + '.genesischemflow.com/' : ''; }
function shareUrl(c){
  var u = dashboardUrl(c);
  if(!u) return '';
  return c.dashboard_token ? u + '?pool=' + c.dashboard_token : u;
}
function tryInsertCustomer(row, k){
  return uniqueSlug(row.name, k).then(function(slug){
    var attempt = Object.assign({}, row, { slug: slug, dashboard_token: newDashboardToken() });
    return sb.from('customers').insert(attempt).select().single().then(function(r){
      // Slug already taken by another business (invisible under RLS):
      // retry with the next suffix instead of failing the save.
      if(r.error && /slug/.test(r.error.message || '') && k < 8) return tryInsertCustomer(row, k + 1);
      return r;
    });
  });
}

/* ---------------- auth & bootstrap ---------------- */
var signupMode = false;
function setAuthMode(signup){
  signupMode = signup;
  $('auth-title').textContent = signup ? 'Create account' : 'Sign in';
  $('btn-auth-main').textContent = signup ? 'Create account' : 'Sign in';
  $('auth-bizname-wrap').classList.toggle('hidden', !signup);
  $('btn-auth-toggle').textContent = signup ? 'Already have an account? Sign in' : 'New here? Create account';
  $('auth-password').setAttribute('autocomplete', signup ? 'new-password' : 'current-password');
}
$('btn-auth-toggle').addEventListener('click', function(){ showErr('auth-err',''); showOk('auth-ok',''); setAuthMode(!signupMode); });

$('btn-auth-main').addEventListener('click', function(){
  var email = $('auth-email').value.trim(), pw = $('auth-password').value;
  showErr('auth-err',''); showOk('auth-ok','');
  if(!email || !pw){ showErr('auth-err','Enter your email and password.'); return; }
  var restoreAuth = guardBtn($('btn-auth-main'));
  if(!restoreAuth) return;
  if(signupMode){
    localStorage.setItem('cf_pending_biz', JSON.stringify({ bizName: $('auth-bizname').value.trim(), name: $('auth-name').value.trim() }));
    sb.auth.signUp({ email: email, password: pw }).then(function(r){
      if(r.error){ if(restoreAuth) restoreAuth(); showErr('auth-err', r.error.message); return; }
      if(!r.data.session){ if(restoreAuth) restoreAuth(); showOk('auth-ok','Account created — check your email to confirm, then sign in.'); setAuthMode(false); return; }
      rememberEmail(email); // Phase 20: a session-creating sign-up signs in too
      authLinkBlocked = false; // explicit fresh sign-in supersedes an expired-link landing
      boot();
    });
  } else {
    sb.auth.signInWithPassword({ email: email, password: pw }).then(function(r){
      if(r.error){ if(restoreAuth) restoreAuth(); showErr('auth-err', r.error.message); return; }
      rememberEmail(email); // Phase 20: fastest sign-in on this device next time
      authLinkBlocked = false; // explicit fresh sign-in supersedes an expired-link landing
      boot();
    });
  }
});
$('btn-signout').addEventListener('click', function(){ sb.auth.signOut().then(function(){ location.reload(); }); });

/* ---------------- password reset (Phase 3 polish, Phase 16 fix) ----------------
   Phase 16 diagnosis: a recovery link makes Supabase establish a REAL
   session and fire PASSWORD_RECOVERY, but the old code's only response
   to that event was showResetCard() — nothing stopped the ordinary
   bootstrap (init getSession -> boot -> getUser/loadMemberships ->
   enterApp, and boot's own isRecoveryLink() check raced Supabase
   consuming/stripping the hash). Whichever async chain finished last
   won, so the app entered over the reset card. The fix is a sticky
   recoveryMode flag: once set (from the arrival hash snapshot or the
   PASSWORD_RECOVERY event, in any order) boot(), enterApp() and
   showTab() all refuse to run until the reset is completed or
   cancelled, and completing it signs the recovery session OUT instead
   of booting into the app with it.
   Phase 20 (owner override, from his live test): the guard above still
   holds DURING the reset, but a successful save no longer signs the
   session out — the user just proved ownership with the email link,
   so completeResetToApp() exits recovery mode and boots straight into
   the app on the live session. The Cancel path still signs out. */
/* Phase 16 pure auth-link helpers (kept dependency-free for the harness) */
function parseAuthHash(hash){
  var out = { type: null, error: null, errorCode: null, errorDescription: null };
  var raw = String(hash || '').replace(/^#/, '');
  if(!raw) return out;
  raw.split('&').forEach(function(pair){
    if(!pair) return;
    var i = pair.indexOf('=');
    var key = i < 0 ? pair : pair.slice(0, i);
    var val = i < 0 ? '' : pair.slice(i + 1);
    try { val = decodeURIComponent(val.replace(/\+/g, ' ')); } catch(e){}
    if(key === 'type') out.type = val;
    else if(key === 'error') out.error = val;
    else if(key === 'error_code') out.errorCode = val;
    else if(key === 'error_description') out.errorDescription = val;
  });
  return out;
}
function authHashDecision(hash){
  var p = parseAuthHash(hash);
  if(p.error || p.errorCode) return { action: 'error', type: p.type, error: p.error, errorCode: p.errorCode };
  if(p.type === 'recovery') return { action: 'recovery', type: p.type, error: null, errorCode: null };
  return { action: 'none', type: p.type, error: null, errorCode: null };
}
function appEntryDecision(state){
  if(state && state.recoveryMode) return 'recovery';
  if(state && state.authLinkBlocked) return 'auth-error';
  return 'allow';
}
function shouldSuppressAppEntry(state){ return appEntryDecision(state) !== 'allow'; }
/* End of Phase 16 pure auth-link helpers */
/* Phase 19 helpers: prefill the reset card's email from the recovery
   session so the user only has to type the new password. applyResetEmail
   is the pure core (dependency-free for the harness): it fills the field
   and locks it read-only only when the user actually carries an email;
   a null user or a missing email leaves the field exactly as it was. */
function applyResetEmail(input, user){
  if(!input) return false;
  var email = (user && user.email) ? String(user.email) : '';
  if(!email) return false;
  input.value = email;
  input.readOnly = true;
  return true;
}
/* Phase 20 hardening of the Phase 19 prefill. Why v19 missed in the
   owner's live test: the card is first shown synchronously from the
   arrival-hash snapshot (init block below) in the SAME task that
   created the Supabase client — the client consumes the hash and
   establishes the session only in its async init chain, so that first
   getUser() necessarily found no session and returned a null user.
   The only retry was the single PASSWORD_RECOVERY listener; if that
   event was emitted before the listener won the race (or was missed),
   nothing ever attempted the prefill again, and getUser() (a server
   round-trip) was the only source tried. Fixes: try getSession()
   FIRST (the session user is readable locally as soon as the hash is
   consumed), fall back to getUser(); re-attempt on every auth event
   while recovery mode is active; and run a short retry loop while in
   recovery mode. The never-worse fallback is unchanged: total failure
   leaves the field blank/editable with no error shown. */
function prefillResetEmail(auth, input){
  var el = input || $('reset-email');
  if(!el || el.value) return Promise.resolve(false);
  var a = auth || sb.auth;
  if(!a) return Promise.resolve(false);
  var fromSession = (typeof a.getSession === 'function')
    ? a.getSession().then(function(r){
        var s = (r && r.data) ? r.data.session : null;
        return applyResetEmail(el, s ? s.user : null);
      }, function(){ return false; })
    : Promise.resolve(false);
  return fromSession.then(function(filled){
    if(filled || el.value) return true;
    if(typeof a.getUser !== 'function') return false;
    return a.getUser().then(function(r){
      var user = (r && r.data) ? r.data.user : null;
      return applyResetEmail(el, user);
    }, function(){ return false; });
  });
}
var resetPrefillTimer = null;
var resetPrefillTries = 0;
function ensureResetPrefillRetries(){
  if(resetPrefillTimer) return; // a loop is already running
  if(!recoveryMode) return;
  var el = $('reset-email');
  if(el && el.value) return; // already filled
  resetPrefillTries = 0;
  var step = function(){
    resetPrefillTimer = null;
    if(!recoveryMode) return; // recovery exited: do not reschedule
    var elNow = $('reset-email');
    if(elNow && elNow.value) return; // filled: stop
    resetPrefillTries++;
    prefillResetEmail().then(function(){
      if(!recoveryMode) return;
      var elDone = $('reset-email');
      if(elDone && elDone.value) return;
      if(resetPrefillTries < 6) resetPrefillTimer = setTimeout(step, 700);
    });
  };
  resetPrefillTimer = setTimeout(step, 700);
}
function stopResetPrefillRetries(){
  if(resetPrefillTimer){ clearTimeout(resetPrefillTimer); resetPrefillTimer = null; }
}
/* End of Phase 19/20 prefill helpers */
/* Phase 20: remembered sign-in email. The last email that successfully
   reset a password or signed in on this device is kept in localStorage
   and prefilled on the sign-in form (initial load and every return to
   the sign-in view), so signing in again takes only the password. A
   value the user typed themselves is never overwritten. */
var LAST_EMAIL_KEY = 'cf_last_email';
function rememberEmail(email){
  var e = String(email || '').trim();
  if(!e) return false;
  try { localStorage.setItem(LAST_EMAIL_KEY, e); return true; } catch(err){ return false; }
}
function rememberedEmail(){
  try { return String(localStorage.getItem(LAST_EMAIL_KEY) || ''); } catch(e){ return ''; }
}
function prefillSignInEmail(input){
  var el = input || $('auth-email');
  if(!el || el.value) return false; // never overwrite a typed email
  var e = rememberedEmail();
  if(!e) return false;
  el.value = e;
  return true;
}
/* End of Phase 20 remembered-email helpers */
var initialAuthDecision = authHashDecision(initialAuthHash);
var recoveryMode = initialAuthDecision.action === 'recovery';
var authLinkBlocked = initialAuthDecision.action === 'error';
var leavingRecovery = false;
function isRecoveryLink(){ return recoveryMode || authHashDecision(location.hash || '').action === 'recovery'; }
function currentEntryDecision(){ return appEntryDecision({ recoveryMode: recoveryMode, authLinkBlocked: authLinkBlocked }); }
function showResetCard(){
  $('view-auth').classList.remove('hidden');
  $('view-app').classList.add('hidden');
  $('tabbar').classList.add('hidden');
  $('btn-signout').classList.add('hidden');
  $('auth-card').classList.add('hidden');
  $('reset-card').classList.remove('hidden');
  window.scrollTo(0, 0);
  // Phase 19: fill the account email in the background (never delays
  // the card; a failed lookup just leaves the field as it was).
  // Phase 20: also arm the retry loop — the first attempt can race
  // the client establishing the recovery session (see Phase 20 note).
  prefillResetEmail();
  ensureResetPrefillRetries();
}
function enterRecoveryMode(){
  recoveryMode = true;
  authLinkBlocked = false;
  showResetCard();
}
function showSignInCard(message){
  recoveryMode = false;
  stopResetPrefillRetries(); // Phase 20: no prefill timers outlive recovery
  $('view-auth').classList.remove('hidden');
  $('view-app').classList.add('hidden');
  $('tabbar').classList.add('hidden');
  $('btn-signout').classList.add('hidden');
  $('reset-card').classList.add('hidden');
  $('auth-card').classList.remove('hidden');
  setAuthMode(false);
  showErr('auth-err','');
  showOk('auth-ok', message || '');
  // Phase 20: fastest possible sign-in — the remembered email is
  // already filled in; only the password needs typing.
  prefillSignInEmail();
  window.scrollTo(0, 0);
}
function showAuthLinkError(){
  authLinkBlocked = true;
  recoveryMode = false;
  if(location.hash) history.replaceState(null, '', location.pathname + location.search);
  showSignInCard('');
  showErr('auth-err','That password reset link has expired or is invalid. Enter your email above and tap "Forgot password?" to request a new one.');
}
function guardAppEntry(){
  var decision = currentEntryDecision();
  if(decision === 'recovery'){ showResetCard(); return true; }
  if(decision === 'auth-error'){ showAuthLinkError(); return true; }
  return false;
}
function leaveRecoveryToSignIn(message){
  if(leavingRecovery) return;
  leavingRecovery = true;
  // Phase 20: capture the reset account's email BEFORE clearing the
  // card, so the sign-in form can be prefilled with it.
  var knownEmail = ($('reset-email') && $('reset-email').value) || '';
  stopResetPrefillRetries();
  // Exit recovery mode BEFORE sign-out so no auth event fired by the
  // sign-out can be mistaken for a fresh recovery, and clear the hash
  // so a later reload boots as a plain signed-out visit.
  recoveryMode = false;
  if(location.hash) history.replaceState(null, '', location.pathname + location.search);
  var done = function(){
    leavingRecovery = false;
    $('reset-password').value = '';
    $('reset-email').value = '';
    showSignInCard(message);
    // The reset account's email wins over the remembered-email prefill
    // (it is the identity this reset was for); unknown -> the
    // remembered prefill inside showSignInCard stands.
    if(knownEmail){ var ae = $('auth-email'); if(ae) ae.value = knownEmail; }
  };
  sb.auth.signOut().then(done, done);
}
function completeResetToApp(){
  // Phase 20 success path (owner override of the Phase 16 bounce): the
  // password was just saved on a live recovery session — the user
  // proved ownership via the email link, so they ARE signed in. Exit
  // recovery mode and boot into the app on that session; do NOT sign
  // out. Capture the account email first: it feeds the remembered
  // email (fast sign-in next time) and the boot-failure fallback.
  var email = ($('reset-email') && $('reset-email').value) || '';
  if(email) rememberEmail(email);
  stopResetPrefillRetries();
  recoveryMode = false;
  if(location.hash) history.replaceState(null, '', location.pathname + location.search);
  $('reset-password').value = '';
  if($('reset-email')) $('reset-email').value = '';
  boot(function(){
    // Should not happen (the recovery session is live), but never
    // strand the user on a dead card: fall back to sign-in with the
    // reset account's email already filled in.
    showSignInCard('Password updated — sign in with your new password.');
    if(email){ var ae = $('auth-email'); if(ae) ae.value = email; }
  });
}
sb.auth.onAuthStateChange(function(event){
  if(event === 'PASSWORD_RECOVERY') enterRecoveryMode();
  // Phase 20: ANY auth event while recovery mode is active is another
  // chance to land the email prefill (the session may only become
  // readable after one of these fires).
  else if(recoveryMode) prefillResetEmail();
});
if(authLinkBlocked) showAuthLinkError();
else if(recoveryMode) showResetCard();
$('btn-forgot').addEventListener('click', function(){
  showErr('auth-err',''); showOk('auth-ok','');
  var email = $('auth-email').value.trim();
  if(!email){ showErr('auth-err','Enter your email above first, then tap Forgot password.'); return; }
  sb.auth.resetPasswordForEmail(email, { redirectTo: location.origin + location.pathname }).then(function(r){
    if(r.error){ showErr('auth-err', r.error.message); return; }
    showOk('auth-ok','Password reset email sent to ' + email + '. Open the link in it to set a new password.');
  });
});
$('btn-reset-save').addEventListener('click', function(){
  if(leavingRecovery) return;
  showErr('reset-err',''); showOk('reset-ok','');
  var pw = $('reset-password').value;
  if(!pw || pw.length < 6){ showErr('reset-err','Enter a new password (at least 6 characters).'); return; }
  var btn = $('btn-reset-save');
  btn.disabled = true;
  sb.auth.updateUser({ password: pw }).then(function(r){
    btn.disabled = false;
    if(r.error){ showErr('reset-err', r.error.message); return; }
    showOk('reset-ok','Password updated.');
    // Phase 20 (owner override): no sign-in bounce — the recovery
    // session is live and ownership was just proven, so enter the app
    // directly on it.
    completeResetToApp();
  });
});
$('btn-reset-cancel').addEventListener('click', function(){
  showErr('reset-err',''); showOk('reset-ok','');
  leaveRecoveryToSignIn('Password reset cancelled — sign in to continue.');
});

/* ---------------- memberships (Phase 11) ----------------
   profiles is now a membership table: one row per (user, team),
   keyed by user_id = auth uid, with is_active marking the team the
   app is acting as. `me` is the ACTIVE membership row; me.id is the
   membership id (what customers.technician_id, visits.tech_id etc.
   reference) and me.business_id the active team. The auth uid lives
   in myUid — never confuse the two. */
function pickActiveMembership(list){
  if(!list || !list.length) return null;
  for(var i = 0; i < list.length; i++){ if(list[i].is_active) return list[i]; }
  return list[0];
}
function loadMemberships(user){
  return sb.from('profiles').select('*').eq('user_id', user.id).order('created_at').then(function(pr){
    memberships = pr.data || [];
    var active = pickActiveMembership(memberships);
    if(active && !active.is_active){
      // Rows exist but none is flagged active (e.g. an invite was
      // accepted while another team held the flag, then that flag was
      // lost). Flag the first so my_business_id() has exactly one
      // answer; fire-and-forget — the local row is already consistent.
      active.is_active = true;
      sb.from('profiles').update({ is_active: true }).eq('id', active.id).then(function(){});
    }
    return active;
  });
}

function boot(onFail){
  // Phase 16: a recovery session (or an expired-link landing) must never
  // boot into the app, whatever order the auth events arrived in.
  if(guardAppEntry()) return;
  sb.auth.getUser().then(function(r){
    // Phase 20: optional onFail lets the post-reset entry fall back to
    // sign-in if the user somehow cannot be established; all other
    // callers pass nothing and keep the silent return.
    if(r.error || !r.data.user){ if(typeof onFail === 'function') onFail(); return; }
    var user = r.data.user;
    myUid = user.id;
    myEmail = user.email || '';
    loadMemberships(user).then(function(active){
      if(active){ me = active; enterApp(); return; }
      // No memberships yet: invited?
      sb.from('invites').select('*').eq('email', user.email).then(function(inv){
        if(inv.data && inv.data.length){
          var invite = inv.data[0];
          var pend = {};
          try { pend = JSON.parse(localStorage.getItem('cf_pending_biz') || '{}'); } catch(e){}
          // First membership: keep id = uid (the pre-Phase 11 shape)
          // and add the Phase 11 identity fields.
          var prof = { id: user.id, user_id: user.id, business_id: invite.business_id, role: invite.role, email: user.email, name: pend.name || user.email.split('@')[0], is_active: true };
          sb.from('profiles').insert(prof).then(function(ins){
            if(ins.error){ showErr('auth-err', ins.error.message); return; }
            me = prof;
            memberships = [prof];
            sb.from('invites').delete().eq('id', invite.id).then(function(){});
            localStorage.removeItem('cf_pending_biz');
            enterApp();
          });
          return;
        }
        // Not invited: create a new business (owner).
        showSetupCard(user);
      });
    });
  });
}

function showSetupCard(user){
  $('view-auth').classList.add('hidden');
  $('view-app').classList.remove('hidden');
  var pend = {};
  try { pend = JSON.parse(localStorage.getItem('cf_pending_biz') || '{}'); } catch(e){}
  var wrap = document.createElement('div');
  wrap.className = 'card';
  wrap.innerHTML = '<h3>Set up your business</h3>' +
    '<p class="muted">You are signed in as ' + esc(user.email) + '. Name your pool service business to finish.</p>' +
    '<label>Business name</label><input id="setup-biz" type="text" value="' + esc(pend.bizName || '') + '">' +
    '<label>Your name</label><input id="setup-name" type="text" value="' + esc(pend.name || '') + '">' +
    '<div class="err" id="setup-err"></div>' +
    '<button class="primary" id="btn-setup">Create business</button>';
  $('view-app').prepend(wrap);
  $('btn-setup').addEventListener('click', function(){
    var bizName = $('setup-biz').value.trim(), myName = $('setup-name').value.trim();
    if(!bizName){ showErr('setup-err','Business name is required.'); return; }
    // Client-generated id: the app must not read the new row back, because the
    // caller's profile (which the businesses SELECT policy keys off) is only
    // created next, using this id — an INSERT ... RETURNING fails RLS for a
    // first-time owner (chicken-and-egg, found by the 2026-11-26 re-test).
    var bizId = (window.crypto && crypto.randomUUID)
      ? crypto.randomUUID()
      : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function(ch){ var r = (Math.random() * 16) | 0; var v = ch === 'x' ? r : ((r & 0x3) | 0x8); return v.toString(16); });
    sb.from('businesses').insert({ id: bizId, name: bizName, owner_email: user.email }).then(function(b){
      if(b.error){ showErr('setup-err', b.error.message); return; }
      var prof = { id: user.id, user_id: user.id, business_id: bizId, role: 'owner', email: user.email, name: myName || user.email.split('@')[0], is_active: true };
      sb.from('profiles').insert(prof).then(function(ins){
        if(ins.error){ showErr('setup-err', ins.error.message); return; }
        me = prof;
        memberships = [prof];
        sb.from('checklist_templates').insert({ business_id: bizId, name: 'Standard Visit', steps: DEFAULT_STEPS }).then(function(){
          localStorage.removeItem('cf_pending_biz');
          wrap.remove();
          enterApp();
        });
      });
    });
  });
}

function enterApp(){
  // Phase 16 defense in depth: even a direct enterApp() call (setup
  // flow, invite flow) is refused while recovery mode is active.
  if(guardAppEntry()) return;
  $('view-auth').classList.add('hidden');
  $('view-app').classList.remove('hidden');
  $('tabbar').classList.remove('hidden');
  $('btn-signout').classList.remove('hidden');
  // Phase 21: the Settings tab button stays visible for techs too —
  // Phase 18 put "My service reminders" there. showTab('settings')
  // hides the owner-only cards from techs, and RLS enforces the same
  // rule on the data (phase3.sql), so techs still change nothing
  // permanent (Carter, 2026-11-28).
  sb.from('businesses').select('*').eq('id', me.business_id).single().then(function(b){
    business = b.data || { name: 'ChemFlow' };
    $('hdr-sub').textContent = business.name + ' · ' + (me.name || me.email) + (me.role === 'owner' ? ' (owner)' : ' (tech)');
    $('about-line').textContent = business.name + ' · Signed in as ' + me.email + ' · Role: ' + me.role;
    loadProfiles().then(function(){
      loadTemplate();
      loadCoverage();
      loadMyInvites();
      showTab('route');
      handleCoverageDeepLink(); // Phase 54: a ?cov= link lands on its coverage item
      renderTeam();
      renderSteps();
      updateQueueBar();
      flushQueue();
    });
  });
}
function loadProfiles(){
  return sb.from('profiles').select('*').eq('business_id', me.business_id).then(function(r){
    profilesMap = {};
    (r.data || []).forEach(function(p){ profilesMap[p.id] = p; });
  });
}
function loadTemplate(){
  return sb.from('checklist_templates').select('*').eq('business_id', me.business_id).limit(1).then(function(r){
    template = (r.data && r.data[0]) || null;
  });
}

/* ---------------- tabs ---------------- */
function showTab(name){
  // Phase 16: no home/tab navigation while recovery mode is active.
  if(guardAppEntry()) return;
  // Phase 54.1: leaving (or not entering) Notifications drops any
  // pending coverage deep-link highlight.
  if(name !== 'notifications') covFocusRequestId = null;
  // Phase 18: the Settings tab opens for every signed-in user,
  // but the business-settings cards stay owner-only (Carter,
  // 2026-11-28: techs change nothing permanent) — they are hidden
  // from techs below and their renderers are not called. A tech
  // lands on the personal "My service reminders" card (+ About).
  // The live location watch runs only while the Routes view is open.
  if(name !== 'route') stopMapWatch();
  ['route','notifications','office','coverage','team','settings'].forEach(function(t){
    $('tab-' + t).classList.toggle('hidden', t !== name);
  });
  $('tab-checkin').classList.add('hidden');
  $('tab-customer').classList.add('hidden');
  document.querySelectorAll('nav.tabs button').forEach(function(b){
    b.classList.toggle('active', b.getAttribute('data-tab') === name);
  });
  if(name === 'route'){ drawInviteBanner(); renderRoute(); }
  if(name === 'notifications') renderNotifications();
  if(name === 'office') renderOffice();
  if(name === 'coverage') renderCoverage();
  if(name === 'team') renderTeam();
  if(name === 'settings'){
    var isOwner = !!(me && me.role === 'owner');
    Array.prototype.forEach.call(document.querySelectorAll('.owner-card'), function(el){
      el.classList.toggle('hidden', !isOwner);
    });
    if(isOwner){ renderSteps(); renderDefaults(); renderTextingSettings(); renderTypes(); renderCoverageSettings(); renderAlertRules(); renderBranding(); renderTextTemplates(); renderAgentSettings(); }
    renderDevices();
    renderQuoteReminders();
  }
}
document.querySelectorAll('nav.tabs button').forEach(function(b){
  b.addEventListener('click', function(){ showTab(b.getAttribute('data-tab')); });
});

/* ---------------- routes (Phase 12: stops + map, per-tech) ----------------
   Merge precedence for TODAY's route, in order:
     1. Scheduled stops: customers whose service_day is today, assigned
        to customers.technician_id.
     2. Phase 7 coverage: an approved request for today reassigns the
        stop to the accepting tech (applyCoverageAssignments).
     3. Phase 12 route_overrides for today, applied LAST: a row
        reassigns the customer to its technician_id, or removes the
        stop from every route when technician_id is null. An override
        for a customer not scheduled today is an added stop.
   The signed-in tech always views their own route; an owner picks
   any team member (the picker defaults to the first tech with stops
   today, else the owner). */
function routeRoster(){
  var people = Object.keys(profilesMap).map(function(id){ return profilesMap[id]; });
  return people.sort(function(a, b){
    if(a.role !== b.role) return a.role === 'tech' ? -1 : 1;
    return profName(a.id).localeCompare(profName(b.id));
  });
}
function pickDefaultRouteTech(counts){
  if(!me) return null;
  if(me.role === 'tech') return me.id;
  var techs = routeRoster().filter(function(p){ return p.role === 'tech'; });
  for(var i = 0; i < techs.length; i++){
    if(counts && counts[techs[i].id]) return techs[i].id;
  }
  return me.id;
}
function renderRoutePicker(counts){
  var card = $('route-tech-card'), sel = $('route-tech-select');
  if(!card || !sel || !me) return;
  card.classList.toggle('hidden', me.role !== 'owner');
  var roster = routeRoster();
  if(!roster.length) roster = [me];
  sel.innerHTML = roster.map(function(p){
    var suffix = counts && counts[p.id] != null ? ' · ' + counts[p.id] + (counts[p.id] === 1 ? ' stop' : ' stops') : '';
    return '<option value="' + p.id + '">' + esc(profName(p.id)) + ' (' + esc(p.role) + ')' + esc(suffix) + '</option>';
  }).join('');
  sel.value = routeTechId && profilesMap[routeTechId] ? routeTechId : (me.role === 'tech' ? me.id : me.id);
  sel.onchange = function(){ routeTechId = sel.value; renderRoute(); };
}
// Pure coverage step (exercised in Node): approved requests point a
// stop at the accepting tech via _routeTechId; everything downstream
// (overrides, the per-tech filter) reads that, never the raw
// customers.technician_id alone.
function applyCoverageAssignments(customers, reqs){
  var byId = {};
  (customers || []).forEach(function(c){ byId[c.id] = c; });
  (reqs || []).forEach(function(req){
    if(!req || !req.accepted_by) return;
    var cust = byId[req.customer_id];
    if(!cust) return;
    cust._routeTechId = req.accepted_by;
    cust._coverageToday = true; // Phase 17: an approved coverage stop is on the route even off-schedule
    cust._coveringFor = req.accepted_by !== req.requester_id ? profName(req.requester_id) : null;
  });
  return customers;
}
function applyCoverageToRoute(customers){
  return sb.from('coverage_requests').select('*')
    .eq('business_id', me.business_id).eq('status', 'approved').eq('service_date', dateKey())
    .then(function(cr){
      var reqs = cr.data || [];
      if(!reqs.length) return customers;
      var have = {};
      customers.forEach(function(c){ have[c.id] = true; });
      var missing = reqs.filter(function(req){ return req.accepted_by && !have[req.customer_id]; });
      if(!missing.length) return applyCoverageAssignments(customers, reqs);
      var fetches = missing.map(function(req){
        return sb.from('customers').select('*').eq('id', req.customer_id).single().then(function(r2){
          if(r2.data) customers.push(r2.data);
        });
      });
      return Promise.all(fetches).then(function(){ return applyCoverageAssignments(customers, reqs); });
    })
    .catch(function(){ return customers; });
}
// Pure final merge (exercised in Node): coverage-adjusted customers +
// today's overrides -> one tech's route. Added stops are full customer
// rows (every field check-in needs rides along; finishRenderRoute
// adds _bodyId exactly as it does for scheduled stops).
// Phase 17: "scheduled" is the occurrence test (serviceDueInfo), not
// a bare weekday match — a 14-day pool is scheduled only on its
// on-weeks. Phase 33: with day-count frequencies the test is the
// ONLY scheduled filter — a 10-day pool's occurrences drift across
// weekdays, and it is scheduled exactly on its occurrence dates.
// For an unplanned customer the test reduces to exactly the old
// weekday match. A customer reaches a route only when scheduled
// today, carried by an approved coverage request, or placed by a
// route override — the same three doors as before (the renderRoute
// base query loads every active customer; coverage/override
// fetches add the rest).
function buildRouteForTech(customers, overrides, techId, dayName, now){
  var byCust = {};
  (overrides || []).forEach(function(o){ byCust[o.customer_id] = o; });
  var out = [];
  (customers || []).forEach(function(c){
    var x = Object.assign({}, c);
    var scheduled = isServiceOccurrence(x, now || new Date());
    var baseTech = x._routeTechId || x.technician_id || null;
    var o = byCust[x.id] || null;
    x._scheduledToday = scheduled;
    x._routeOverride = o;
    x._effectiveTechId = baseTech;
    x._addedToday = false;
    x._movedToday = false;
    x._removedToday = false;
    if(o){
      x._effectiveTechId = o.technician_id || null;
      x._removedToday = !o.technician_id;
      x._addedToday = !scheduled && !!o.technician_id;
      x._movedToday = scheduled && !!o.technician_id && o.technician_id !== baseTech;
    }
    if(!scheduled && !o && !x._coverageToday) return;
    if(x._effectiveTechId === techId) out.push(x);
  });
  return out.sort(function(a, b){ return String(a.name || '').localeCompare(String(b.name || '')); });
}
function loadRouteOverrides(customers){
  return sb.from('route_overrides').select('*')
    .eq('business_id', me.business_id).eq('service_date', dateKey())
    .then(function(r){
      if(r.error) return [];
      var overrides = r.data || [];
      routeOverridesByCustomer = {};
      overrides.forEach(function(o){ routeOverridesByCustomer[o.customer_id] = o; });
      var have = {};
      customers.forEach(function(c){ have[c.id] = true; });
      var missing = overrides.filter(function(o){ return o.technician_id && !have[o.customer_id]; });
      if(!missing.length) return overrides;
      var fetches = missing.map(function(o){
        return sb.from('customers').select('*').eq('id', o.customer_id).single().then(function(r2){
          if(r2.data) customers.push(r2.data);
        });
      });
      return Promise.all(fetches).then(function(){ return overrides; });
    })
    .catch(function(){ routeOverridesByCustomer = {}; return []; });
}
/* ---------------- Phase 25: due jobs on route stops ---------------- */
// Carter: each service listed in the route must also display if
// that customer has another job due — and list whatever it is BY
// NAME (filter cleaning, new equipment, vacuum rental, ...), so
// due EQUIPMENT service (cleaning) is a due item too, in the same
// list. What already existed: a separate "Jobs today" section
// under the route list (renderRouteJobs) showing full Office job
// cards for jobs dated exactly today — nothing on the stop cards
// themselves, nothing for overdue jobs, nothing in the customer
// detail. This phase adds the per-customer list; Jobs today stays.
// Open = the statuses jobCard/jobAction treat as not finished:
// 'scheduled' and 'in_progress' (completeJob -> 'completed',
// cancel -> 'cancelled'; neither is ever "due" here).
var OPEN_JOB_STATUSES = ['scheduled', 'in_progress'];
// Pure (exercised in Node): from any array of job rows, this
// customer's due jobs — open status, a scheduled_date that exists
// and is <= todayKey, oldest first. Scope: when viewerTechId is
// given (a tech viewing their own route, or the owner viewing
// that tech's route), only jobs assigned to that tech or
// unassigned (no technician_id) count — a tech never sees another
// tech's jobs on a stop. viewerTechId null = no tech filter
// (owner looking at an unassigned customer's detail).
function dueJobsForCustomer(jobs, customerId, todayKey, viewerTechId){
  var today = parseDateOnly(todayKey);
  var out = [];
  (jobs || []).forEach(function(j){
    if(!j || j.customer_id !== customerId) return;
    if(OPEN_JOB_STATUSES.indexOf(j.status) < 0) return;
    if(!j.scheduled_date || j.scheduled_date > todayKey) return;
    if(viewerTechId && j.technician_id && j.technician_id !== viewerTechId) return;
    var d = parseDateOnly(j.scheduled_date);
    var overdueDays = (today && d) ? Math.round((today.getTime() - d.getTime()) / 86400000) : 0;
    out.push({ id: j.id, title: j.title || 'Job', scheduled_date: j.scheduled_date, overdueDays: overdueDays });
  });
  out.sort(function(a, b){
    return String(a.scheduled_date).localeCompare(String(b.scheduled_date)) || String(a.title).localeCompare(String(b.title));
  });
  return out;
}
function dueJobWhenText(overdueDays){
  return overdueDays > 0 ? 'overdue by ' + overdueDays + ' day' + (overdueDays === 1 ? '' : 's') : 'due today';
}
// Pure: Carter wants each due item LISTED BY NAME — jobs and due
// equipment service together, oldest-due first. Jobs come from
// dueJobsForCustomer (tech-scoped); equipment belongs to the
// customer, not a tech, so the stop's own scoping covers it — its
// due state is the Office dueInfo() verdict (days <= 0 = due
// today or overdue; no base date or a future due date = not due).
function dueItemsForCustomer(jobs, equipment, customerId, todayKey, viewerTechId){
  var items = dueJobsForCustomer(jobs, customerId, todayKey, viewerTechId).map(function(j){
    return { kind: 'job', name: j.title, overdueDays: j.overdueDays };
  });
  (equipment || []).forEach(function(eq){
    if(!eq || eq.customer_id !== customerId) return;
    var info = dueInfo(eq);
    if(!info || info.days == null || info.days > 0) return;
    items.push({ kind: 'equip', name: eq.name || eq.kind || 'Equipment', overdueDays: -info.days });
  });
  items.sort(function(a, b){
    return (b.overdueDays - a.overdueDays) || String(a.name).localeCompare(String(b.name));
  });
  return items;
}
// Pure: one line per item — jobs by their title as entered,
// equipment as "<name> — cleaning <when>".
function dueItemLine(item){
  if(item.kind === 'equip') return item.name + ' — cleaning ' + dueJobWhenText(item.overdueDays);
  return item.name + ' — ' + dueJobWhenText(item.overdueDays);
}
// Pure: up to 3 named chips (JOB / EQUIP tag each), then a single
// "+N more due" line when there are more.
function dueItemsHtml(items){
  if(!items || !items.length) return '';
  var html = items.slice(0, 3).map(function(item){
    return '<div><span class="chip warn">' + (item.kind === 'equip' ? 'EQUIP' : 'JOB') + ' · ' + esc(dueItemLine(item)) + '</span></div>';
  }).join('');
  if(items.length > 3) html += '<div><span class="chip">+' + (items.length - 3) + ' more due</span></div>';
  return html;
}
// Phase 27 (pure): the SAME due list in highlighted-banner form —
// a strong-tinted block with a text heading ("ALSO DUE AT THIS
// POOL"), so due work at the top of the check-in / customer
// detail can't be missed and never relies on color alone. Used
// by BOTH the check-in view (renderCiDueItems) and the customer
// detail (renderDetailDueItems) so the two places look identical.
// Display only: no buttons, no actions inside.
function dueBannerHtml(items){
  if(!items || !items.length) return '';
  return '<div class="duebanner"><div class="duebanner-head">ALSO DUE AT THIS POOL</div>' + dueItemsHtml(items) + '</div>';
}
function renderRoute(){
  var day = todayName();
  $('route-title').textContent = 'Routes · ' + day;
  renderDirectory(); // Phase 14: the directory lives in this view now
  var bounds = dayBoundsISO();
  renderRoutePicker();
  // The base query loads every active customer in the business
  // (RLS lets members read them): coverage and overrides can move
  // any of them onto the viewed route, so filtering by tech here
  // would strand moved stops. The per-tech filter happens in the
  // merge. Phase 33: it no longer filters by service_day either —
  // a plan whose day-count is not a multiple of 7 falls on
  // DIFFERENT weekdays over time, so a weekday superset would
  // strand it on its actual due dates; buildRouteForTech's
  // occurrence test (isServiceOccurrence) does the real
  // scheduled-today filtering on the full set.
  sb.from('customers').select('*')
    .eq('business_id', me.business_id).eq('active', true)
    .order('name')
    .then(function(r){
      if(r.error){ renderRouteFromCache('Could not load stops (offline?). Showing the last saved list.'); return; }
      var customers = r.data || [];
      customers.forEach(function(c){ c._routeTechId = c.technician_id || null; });
      applyCoverageToRoute(customers).then(function(covered){
        loadRouteOverrides(covered).then(function(overrides){
          var counts = {};
          routeRoster().forEach(function(p){
            counts[p.id] = buildRouteForTech(covered, overrides, p.id, day).length;
          });
          if(me.role === 'tech') routeTechId = me.id;
          else if(!routeTechId || !profilesMap[routeTechId]) routeTechId = pickDefaultRouteTech(counts);
          renderRoutePicker(counts);
          var finalCustomers = buildRouteForTech(covered, overrides, routeTechId, day);
          finishRenderRoute(finalCustomers, bounds);
        });
      });
    });
}
function finishRenderRoute(customers, bounds){
    var ids = customers.map(function(c){ return c.id; });
    var visitedP = ids.length
      ? sb.from('visits').select('id, customer_id, ph, orp, tds, temp, fc, tc, ta, th, stabilizer, notes, started_at, finished_at').eq('business_id', me.business_id)
          .gte('started_at', bounds.start).lt('started_at', bounds.end)
        .then(function(v){ return v.data || []; })
      : Promise.resolve([]);
    var lastP = ids.length
      ? sb.from('visits').select('customer_id, ph, orp, tds, temp, started_at').eq('business_id', me.business_id)
          .in('customer_id', ids).order('started_at', { ascending: false })
        .then(function(v){ return v.data || []; })
      : Promise.resolve([]);
    var bodyP = ids.length
      ? sb.from('bodies_of_water').select('id, customer_id').eq('business_id', me.business_id)
          .in('customer_id', ids)
        .then(function(v){ return v.data || []; })
      : Promise.resolve([]);
    // Phase 32: the viewed tech's saved manual route order for
    // today's weekday (route_orders). Any failure — offline, table
    // not there yet — resolves to null and the route renders
    // exactly as before (Phase 30 optimizer / tier order).
    var orderP = routeTechId
      ? sb.from('route_orders').select('ordered_customer_ids')
          .eq('business_id', me.business_id).eq('membership_id', routeTechId)
          .eq('weekday', new Date().getDay()).maybeSingle()
        .then(function(r){
          return (r && !r.error && r.data && Array.isArray(r.data.ordered_customer_ids))
            ? r.data.ordered_customer_ids : null;
        }, function(){ return null; })
      : Promise.resolve(null);
    var keysP = loadCompletedVisitKeys(customers); // Phase 14: feeds customerStatus for rows + pins
    // Phase 25: ONE extra query for the whole render — every open,
    // dated job in the business that is due today or overdue.
    // drawRoute groups these per stop via dueJobsMap; the per-card
    // tech scoping happens in dueJobsForCustomer.
    var jobsP = sb.from('jobs').select('id, customer_id, title, status, scheduled_date, technician_id, created_at')
        .eq('business_id', me.business_id).in('status', OPEN_JOB_STATUSES)
        .not('scheduled_date', 'is', null).lte('scheduled_date', dateKey())
      .then(function(r){ return (r && !r.error && r.data) || []; });
    // Phase 25: the route path loads no equipment today, so ONE
    // more query — equipment for the whole business, filtered in
    // memory to the route's customers (grouped by customer below).
    var equipP = sb.from('equipment').select('id, customer_id, name, kind, last_serviced_on, installed_on, service_interval_days')
        .eq('business_id', me.business_id)
      .then(function(r){ return (r && !r.error && r.data) || []; });
    return Promise.all([visitedP, lastP, bodyP, keysP, jobsP, equipP, orderP]).then(function(res){
      dueJobsMap = {};
      (res[4] || []).forEach(function(j){ (dueJobsMap[j.customer_id] = dueJobsMap[j.customer_id] || []).push(j); });
      dueEquipMap = {};
      (res[5] || []).forEach(function(eq){ (dueEquipMap[eq.customer_id] = dueEquipMap[eq.customer_id] || []).push(eq); });
      var bodyByCust = {};
      res[2].forEach(function(b){ if(!bodyByCust[b.customer_id]) bodyByCust[b.customer_id] = b.id; });
      customers.forEach(function(c){ c._bodyId = bodyByCust[c.id] || null; });
      var visitedIds = {};
      var visitedAt = {};
      var openVisits = {};
      res[0].forEach(function(v){
        if(v.finished_at){
          visitedIds[v.customer_id] = true;
          // Phase 24: latest completion time today — the serviced
          // block at the bottom of the route list orders by it.
          var ft = new Date(v.finished_at).getTime();
          if(visitedAt[v.customer_id] == null || ft > visitedAt[v.customer_id]) visitedAt[v.customer_id] = ft;
        }
        else if(!openVisits[v.customer_id]) openVisits[v.customer_id] = v;
      });
      var lastByCust = {};
      res[1].forEach(function(v){ if(!lastByCust[v.customer_id]) lastByCust[v.customer_id] = v; });
      var payload = { customers: customers, visitedIds: visitedIds, visitedAt: visitedAt, openVisits: openVisits, lastByCust: lastByCust, completedKeys: res[3] || {}, profilesMap: profilesMap, templateSteps: template ? template.steps : DEFAULT_STEPS, savedAt: Date.now(), routeTechId: routeTechId };
      // Phase 32: the saved manual order rides the payload (and
      // the localStorage copy), so cache renders honor it too.
      payload.manualOrderIds = res[6] || null;
      routeOrderState = { membershipId: routeTechId, weekday: new Date().getDay(), ids: payload.manualOrderIds };
      try { localStorage.setItem('cf_route_' + dateKey(), JSON.stringify(payload)); } catch(e){}
      drawRoute(payload);
      renderRouteMap(payload);
      renderRouteJobs();
    });
}
function renderRouteFromCache(note){
  $('route-jobs').innerHTML = '';
  var raw = null;
  try { raw = localStorage.getItem('cf_route_' + dateKey()); } catch(e){}
  if(!raw){ $('route-list').innerHTML = '<div class="card"><p class="muted">' + esc(note) + ' No saved list for today yet — connect once to load it.</p></div>'; return; }
  var payload = JSON.parse(raw);
  profilesMap = payload.profilesMap || profilesMap;
  drawRoute(payload, note);
  renderRouteMap(payload);
}
function drawRoute(payload, note){
  var viewedTech = payload.routeTechId || routeTechId || (me ? me.id : null);
  var canEditRoute = !!me && (me.role === 'owner' || viewedTech === me.id);
  var pend = pendingSet();
  var html = '';
  if(note) html += '<div class="card"><p class="muted">' + esc(note) + '</p></div>';
  if(!payload.customers.length){
    html += '<div class="card"><p class="muted">No stops on this route today.</p></div>';
  }
  var localOpen = localOpenMap();
  // Phase 24: compute each stop's display status + completion
  // first, then order the list — uncompleted stops keep their route
  // order in the needs-service tier; stops completed today sink to
  // the bottom green block in completion order (sortServiceRows).
  var routeRows = payload.customers.map(function(c, i){
    var serverOpen = (payload.openVisits || {})[c.id];
    var localRec = localOpen[c.id];
    var openInfo = serverOpen
      ? { visitId: serverOpen.id, startedAt: serverOpen.started_at }
      : (localRec ? { visitId: localRec.visitId, startedAt: localRec.startedAt } : null);
    var done = !openInfo && (payload.visitedIds[c.id] || pend.indexOf(c.id) >= 0);
    var stKeys = (payload.completedKeys && payload.completedKeys[c.id]) || [];
    if(payload.visitedIds[c.id] && stKeys.indexOf(dateKey()) < 0) stKeys = stKeys.concat([dateKey()]);
    return {
      c: c, idx: i, openInfo: openInfo, done: done,
      st: displayStatus(c, stKeys, new Date()),
      tier: done ? 4 : 1, daysOverdue: 0, nextIn: 0,
      completedAt: (payload.visitedAt || {})[c.id] != null ? payload.visitedAt[c.id] : null,
      name: c.name || ''
    };
  });
  // Phase 24 hid green stops from this list; Phase 27 (Carter)
  // reverses that for the LIST only: completed (green) stops stay
  // ON the route list, sunk to the BOTTOM by the tier sort
  // (sortServiceRows: serviced tier last, completedAt ascending —
  // first completed first, most recent last), exactly like the
  // directory. Map pins still hide green (Phase 24, unchanged).
  // A stop with a visit still OPEN (checked in, not out) is never
  // in the completed tier (its row carries done=false, tier 1), so
  // it stays actionable in place. The "all stops serviced" line
  // below therefore only shows when the day genuinely has no
  // stops at all — when every stop is completed, the green stops
  // themselves are the list.
  var visibleRouteRows = sortServiceRows(routeRows);
  // Phase 32: a saved manual order for the viewed tech + today's
  // weekday wins COMPLETELY — the Phase 30 optimizer does not run
  // on top of it (Carter: "keep it that way"). With no saved
  // order, Phase 30 works exactly as before.
  var routeWeekday = new Date().getDay();
  var manualIds = resolveManualOrderIds(payload, viewedTech, routeWeekday);
  var manualRes = manualIds ? applyManualRouteOrder(visibleRouteRows, manualIds) : null;
  var optRes = null;
  if(manualRes){
    visibleRouteRows = manualRes.rows;
  } else {
    // Phase 30: drive-order optimization INSIDE the unserviced
    // working set (optimizeTodaysStops partitions the rows: the
    // checked-in stop stays first, serviced stops stay at the
    // bottom in completion order, untouched). When the optimized
    // order does not beat the tier order's straight-line distance,
    // the tier order stands and no line is shown.
    optRes = optimizeTodaysStops(visibleRouteRows);
    visibleRouteRows = optRes.rows;
  }
  if(manualRes){
    var manMiles = routeWorkingMiles(visibleRouteRows);
    var orderLabel = (me && viewedTech !== me.id)
      ? esc(profName(viewedTech)) + '’s saved order'
      : 'Your order';
    html += '<div class="card"><p class="muted">' + orderLabel +
      (manMiles != null ? ' · ~' + manMiles.toFixed(1) + ' mi total (straight-line estimate)' : '') + '</p>' +
      (canEditRoute ? '<div class="rowbtns"><button class="ghost" data-route-reset="1">Reset to optimized</button></div>' : '') +
      '</div>';
  } else if(optRes && optRes.improved){
    html += '<div class="card"><p class="muted">Optimized order · ~' + optRes.miles.toFixed(1) + ' mi total (straight-line estimate)</p></div>';
  }
  // Phase 32: remember what is on screen — the rearrange handlers
  // (arrows + drag) start from THIS order, so a first manual move
  // saves exactly what the tech sees.
  var workIdsOnScreen = visibleRouteRows.filter(function(r){ return !r.done && !r.openInfo; })
    .map(function(r){ return r.c.id; });
  routeViewCtx = { membershipId: viewedTech, weekday: routeWeekday, workingIds: workIdsOnScreen, manualActive: !!manualRes };
  lastRoutePayload = payload;
  // Phase 54: the next-stop popup reads the route EXACTLY as
  // displayed — this snapshot is the displayed order (manual
  // order / optimizer / tiers already applied), with each stop's
  // serviced/open state at render time. The checkout hook runs
  // before any re-render, so the snapshot it sees is the route
  // as it stood when the tech finished the pool.
  lastRouteRows = visibleRouteRows.map(function(r){
    return { customer: r.c, done: !!r.done, open: !!r.openInfo };
  });
  lastRouteViewTechId = viewedTech;
  visibleRouteRows.forEach(function(row){
    var c = row.c;
    var openInfo = row.openInfo;
    var done = row.done;
    var last = payload.lastByCust[c.id];
    var chip = last && last.ph != null
      ? '<span class="chip">Last: pH ' + esc(last.ph) + ' · ORP ' + esc(last.orp == null ? '—' : last.orp) + '</span>'
      : '<span class="chip">No readings yet</span>';
    // Phase 14: the unified status dot + chip (customerStatus,
    // Phase 24: rendered via displayStatus/statusStyle).
    var st = row.st;
    var statusDot = statusDotHtml(st);
    var statusChip = '<span class="chip' + (st.key === 'overdue' ? ' warn' : (st.key === 'done' ? ' done' : '')) + '">' + esc(statusChipText(st)) + '</span>';
    var effectiveTech = c._effectiveTechId || c._routeTechId || c.technician_id;
    var techName = effectiveTech && payload.profilesMap[effectiveTech] ? payload.profilesMap[effectiveTech].name || payload.profilesMap[effectiveTech].email : 'Unassigned';
    var covTag = '';
    if(c._coveringFor) covTag = '<span class="chip done">Covering for ' + esc(c._coveringFor) + '</span>';
    else if(c._coveredByName) covTag = '<span class="chip">Covered by ' + esc(c._coveredByName) + ' today</span>';
    if(c._addedToday) covTag += '<span class="chip done">Added</span>';
    else if(c._movedToday) covTag += '<span class="chip done">Moved here today</span>';
    // Phase 25: other work due for this customer, listed by name
    // — due jobs + due equipment cleaning, oldest-due first, each
    // its own display-only chip (no nested buttons; the card's
    // taps are unchanged, and it renders for open-visit stops
    // too). Jobs are scoped to the viewed route's tech (a tech's
    // own id; the owner sees the viewed tech's + unassigned jobs,
    // never another tech's); equipment rides the stop's scoping.
    var jobChip = dueItemsHtml(dueItemsForCustomer(dueJobsMap[c.id] || [], dueEquipMap[c.id] || [], c.id, dateKey(), viewedTech));
    var action = '';
    if(openInfo){
      action = ' <span class="chip done">Checked in · ' + esc(fmtTime(openInfo.startedAt)) + '</span>' +
        '<div class="rowbtns"><a class="btnlink" data-navlink href="https://www.google.com/maps/dir/?api=1&destination=' + encodeURIComponent(c.address || c.name) + '" target="_blank" rel="noopener">Navigate</a>' +
        '<button class="ghost" data-act="details" data-cust="' + c.id + '">Add details</button>' +
        '<button class="ghost" data-act="checkout" data-cust="' + c.id + '">Check Out</button></div>';
    } else if(done){
      action = ' <span class="chip done">Visited today</span>';
    } else {
      var enrouteBtn = '';
      if(c.notify_arrival_mode === 'before'){
        enrouteBtn = enrouteSent(c.id)
          ? '<button class="ghost" disabled>Heads-up sent</button>'
          : '<button class="ghost" data-act="enroute" data-cust="' + c.id + '">On my way</button>';
      }
      var covBtn = '';
      if(c.technician_id === me.id && !c._coveringFor){
        covBtn = '<div class="rowbtns"><button class="ghost" data-act="coverage" data-cust="' + c.id + '">Request coverage</button></div>';
      }
      action = '<div class="rowbtns">' + enrouteBtn + '<a class="btnlink" data-navlink href="https://www.google.com/maps/dir/?api=1&destination=' + encodeURIComponent(c.address || c.name) + '" target="_blank" rel="noopener">Navigate</a>' +
        '<button class="ghost" data-act="checkin" data-cust="' + c.id + '">Check In</button></div>' + covBtn;
    }
    var controls = '';
    if(canEditRoute){
      var others = routeRoster().filter(function(p){ return p.id !== effectiveTech; });
      controls = '<div class="rowbtns"><select data-move-select="' + c.id + '" aria-label="Move this stop to another team member"><option value="">Move to…</option>' +
        others.map(function(p){ return '<option value="' + p.id + '">' + esc(profName(p.id)) + '</option>'; }).join('') +
        '</select><button class="ghost" data-route-act="remove" data-cust="' + c.id + '">Remove today</button></div>';
    }
    // Phase 32: rearrange controls on UNSERVICED working-set
    // stops only (the checked-in stop is pinned, serviced stops
    // are the bottom block — neither is reorderable). Arrows are
    // the reliable path; the handle drags. Boundary arrows render
    // disabled. Status dot/chip markup above is untouched.
    var isWorking = !done && !openInfo;
    var ordControls = '';
    if(canEditRoute && isWorking){
      var wi = workIdsOnScreen.indexOf(c.id);
      ordControls = '<div class="rowbtns ordrow">' +
        '<button class="ghost ord-btn" data-ord="up" data-cust="' + c.id + '"' + (wi <= 0 ? ' disabled' : '') + ' aria-label="Move ' + esc(c.name) + ' up in the route">↑ Up</button>' +
        '<button class="ghost ord-btn" data-ord="down" data-cust="' + c.id + '"' + (wi < 0 || wi >= workIdsOnScreen.length - 1 ? ' disabled' : '') + ' aria-label="Move ' + esc(c.name) + ' down in the route">↓ Down</button>' +
        '<span class="draghandle" data-drag="' + c.id + '" role="button" aria-label="Drag to reorder ' + esc(c.name) + '" title="Drag to reorder">⠿</span>' +
        '</div>';
    }
    html += '<div class="card stopcard" data-cust="' + c.id + '"' + (isWorking ? ' data-work="1"' : '') + '>' +
      '<h3 data-open-cust="' + c.id + '">' + statusDot + esc(c.name) + '</h3>' +
      '<div class="muted" data-open-cust="' + c.id + '">' + esc(c.address || '') + '</div>' +
      '<div class="muted">Tech: ' + esc(techName) + '</div>' +
      chip + statusChip + covTag + jobChip + action + controls + ordControls +
      '</div>';
  });
  $('route-list').innerHTML = html;
  Array.prototype.forEach.call(document.querySelectorAll('.stopcard'), function(el){
    el.addEventListener('click', function(){
      var id = el.getAttribute('data-cust');
      var cust = payload.customers.filter(function(c){ return c.id === id; })[0];
      if(cust) openCheckin(cust, payload);
    });
  });
  // Phase 15: tapping a stop's name/address area opens the customer
  // detail (the rest of the card still opens check-in, and the row's
  // buttons/select stop propagation themselves, so this handler is
  // scoped to the name/address elements inside the route list only).
  Array.prototype.forEach.call($('route-list').querySelectorAll('[data-open-cust]'), function(el){
    el.addEventListener('click', function(ev){
      ev.stopPropagation();
      var id = el.getAttribute('data-open-cust');
      var cust = payload.customers.filter(function(c){ return c.id === id; })[0];
      if(cust) openCustomerDetail(cust);
    });
  });
  Array.prototype.forEach.call(document.querySelectorAll('[data-navlink]'), function(a){
    a.addEventListener('click', function(ev){ ev.stopPropagation(); });
  });
  Array.prototype.forEach.call(document.querySelectorAll('[data-act]'), function(btn){
    btn.addEventListener('click', function(ev){
      ev.stopPropagation();
      var id = btn.getAttribute('data-cust');
      var cust = payload.customers.filter(function(c){ return c.id === id; })[0];
      if(!cust) return;
      var act = btn.getAttribute('data-act');
      if(act === 'checkin'){
        btn.disabled = true; btn.textContent = 'Checking in…';
        doCheckin(cust).then(function(){ renderRoute(); }).catch(function(){
          btn.disabled = false; btn.textContent = 'Check In';
          showErr('route-err','Could not check in to ' + cust.name + ' — nothing was saved. Check your signal and try again.');
        });
      } else if(act === 'enroute'){
        btn.disabled = true; btn.textContent = 'Sending…';
        tapOnMyWay(cust);
        renderRoute();
      } else if(act === 'coverage'){
        openCoverageForm(cust);
      } else if(act === 'details'){
        openCheckin(cust, payload);
      } else if(act === 'checkout'){
        var serverOpen = (payload.openVisits || {})[cust.id];
        var localRec = localOpenMap()[cust.id];
        var info = serverOpen
          ? { visitId: serverOpen.id, startedAt: serverOpen.started_at }
          : (localRec ? { visitId: localRec.visitId, startedAt: localRec.startedAt } : null);
        if(info){
          btn.disabled = true; btn.textContent = 'Checking out…';
          // Phase 21: if this visit is open in the check-in view, flush
          // its unsaved details first — never close over them.
          flushCiDetailsIfOpen(info.visitId).then(function(){
            return doCheckoutFor(cust, info);
          }).then(function(){ renderRoute(); }).catch(function(){
            btn.disabled = false; btn.textContent = 'Check Out';
            showErr('route-err','Could not check out of ' + cust.name + ' — try again; if you were editing its details, they are still open in the visit view.');
          });
        }
      }
    });
  });
  Array.prototype.forEach.call(document.querySelectorAll('[data-move-select]'), function(sel){
    sel.addEventListener('click', function(ev){ ev.stopPropagation(); });
    sel.addEventListener('change', function(){
      var cust = payload.customers.filter(function(c){ return c.id === sel.getAttribute('data-move-select'); })[0];
      if(cust && sel.value) saveRouteOverride(cust, sel.value);
    });
  });
  Array.prototype.forEach.call(document.querySelectorAll('[data-route-act="remove"]'), function(btn){
    btn.addEventListener('click', function(ev){
      ev.stopPropagation();
      var cust = payload.customers.filter(function(c){ return c.id === btn.getAttribute('data-cust'); })[0];
      if(cust && window.confirm('Remove ' + cust.name + ' from today\'s route?')) removeRouteStop(cust);
    });
  });
  // Phase 32: rearrange bindings — arrows, reset, drag handles.
  // Scoped to the route list (the customer detail reuses some of
  // the same card classes elsewhere).
  Array.prototype.forEach.call($('route-list').querySelectorAll('[data-ord]'), function(btn){
    btn.addEventListener('click', function(ev){
      ev.stopPropagation();
      if(btn.disabled) return;
      moveRouteStop(btn.getAttribute('data-cust'), btn.getAttribute('data-ord'));
    });
  });
  var resetBtn = $('route-list').querySelector('[data-route-reset]');
  if(resetBtn){
    resetBtn.addEventListener('click', function(ev){
      ev.stopPropagation();
      resetRouteOrder();
    });
  }
  Array.prototype.forEach.call($('route-list').querySelectorAll('[data-drag]'), function(h){
    h.addEventListener('click', function(ev){ ev.stopPropagation(); });
    h.addEventListener('pointerdown', function(ev){ startRouteDrag(ev, h); });
  });
}
// Phase 12 override writes. An existing row is updated in place —
// only technician_id changes, so created_by keeps naming the
// original creator (the RLS rules in phase12.sql use it). A stop
// with no row yet gets a fresh insert stamped with the editor's
// membership id.
function saveRouteOverride(cust, techId){
  showErr('route-err', ''); showOk('route-ok', '');
  var done = function(r){
    if(r.error){ showErr('route-err', r.error.message); return; }
    showOk('route-ok', 'Route updated for today.');
    renderRoute();
  };
  if(cust._routeOverride && cust._routeOverride.id){
    return sb.from('route_overrides').update({ technician_id: techId }).eq('id', cust._routeOverride.id).then(done);
  }
  var existing = routeOverridesByCustomer[cust.id];
  if(existing && existing.id){
    return sb.from('route_overrides').update({ technician_id: techId }).eq('id', existing.id).then(done);
  }
  return sb.from('route_overrides').insert({
    business_id: me.business_id, customer_id: cust.id, service_date: dateKey(),
    technician_id: techId, created_by: me.id
  }).then(done);
}
function removeRouteStop(cust){
  showErr('route-err', ''); showOk('route-ok', '');
  // An added stop exists only because of its override row: deleting
  // the row removes the stop outright. A scheduled (or coverage)
  // stop is removed by nulling the override instead, so the removal
  // keeps winning over schedule + coverage in the merge.
  if(cust._addedToday && cust._routeOverride && cust._routeOverride.id){
    return sb.from('route_overrides').delete().eq('id', cust._routeOverride.id).then(function(r){
      if(r.error){ showErr('route-err', r.error.message); return; }
      showOk('route-ok', 'Route updated for today.');
      renderRoute();
    });
  }
  return saveRouteOverride(cust, null);
}
// Completed-visit date keys per customer (the Phase 10 rule's input:
// a visit counts when finished_at is set). Shared by the Phase 14
// directory and route/map status.
// Phase 17: the lookback is 6 days for weekly pools (their due date
// is never older), but a planned pool's current occurrence can be
// weeks back, and its covering visit sits in [D, D+6] — so when
// any known customer carries a plan, the window widens. Phase 33:
// the widened window scales with the largest day-count in play
// (a 30-day plan's occurrence can sit ~5 weeks back, the case the
// old flat 45 was tuned to; a longer interval needs more).
// Extra older keys are inert for weekly pools: the weekly rule
// only reads keys inside its own [D, D+6] window.
function visitLookbackDays(lists){
  var planned = false, maxFreq = 0;
  (lists || []).forEach(function(list){
    (list || []).forEach(function(c){
      if(hasServicePlan(c)){ planned = true; maxFreq = Math.max(maxFreq, freqDays(c.service_frequency)); }
    });
  });
  return planned ? Math.max(45, maxFreq + 6) : 6;
}
// Phase 24: side channel from loadCompletedVisitKeys — the same
// query already selects finished_at, so the completion TIMES ride
// along at no extra cost: customer id -> [{key, finishedAt(ms)}].
// The directory's serviced-block ordering reads these.
var completedVisitTimes = {};
function loadCompletedVisitKeys(extraList){
  var start = new Date(); start.setHours(0, 0, 0, 0);
  start.setDate(start.getDate() - visitLookbackDays([customersCache, extraList]));
  return sb.from('visits').select('customer_id, started_at, finished_at')
    .eq('business_id', me.business_id).gte('started_at', start.toISOString())
    .then(function(r){
      var map = {};
      var times = {};
      (r.data || []).forEach(function(v){
        if(!v.finished_at) return;
        var k = dateKeyOf(new Date(v.started_at));
        (map[v.customer_id] = map[v.customer_id] || []).push(k);
        (times[v.customer_id] = times[v.customer_id] || []).push({ key: k, finishedAt: new Date(v.finished_at).getTime() });
      });
      completedVisitTimes = times;
      return map;
    }, function(){ return {}; });
}
/* ---------------- check-in (one tap; everything else optional) ---------------- */
function doCheckin(customer){
  var startedAt = new Date();
  var visitId = newUuid();
  return getPos().then(function(pos){
    var visit = {
      id: visitId,
      business_id: me.business_id,
      customer_id: customer.id,
      body_id: customer._bodyId || null,
      tech_id: me.id,
      started_at: startedAt.toISOString(),
      label: 'Web Check-In',
      checkin_lat: pos ? pos.lat : null,
      checkin_lng: pos ? pos.lng : null
    };
    var info = { visitId: visitId, startedAt: visit.started_at };
    var queued = function(){
      return queueAdd({ type: 'checkin', visit: visit }).then(function(){
        setLocalOpen(customer.id, visitId, visit.started_at);
        updateQueueBar();
        return info;
      });
    };
    if(!navigator.onLine) return queued();
    return sb.from('visits').upsert(visit).then(function(r){
      if(r.error) return queued();
      setLocalOpen(customer.id, visitId, visit.started_at);
      notifyVisitEmail(visitId, 'checkin');
      notifyVisitSms(visitId, 'checkin');
      return info;
    }).catch(queued);
  });
}
// Phase 54.2: call an Edge Function with a plain fetch instead of
// the supabase-js client. That client always adds an X-Client-Info
// header, and the functions gateway's CORS preflight allows only
// authorization, apikey and content-type — so from a browser the
// preflight passed but the real POST was killed, and every call
// below silently failed (direct, non-browser calls worked).
// fnInvoke sends ONLY the three allowed headers. It returns a
// promise that ALWAYS resolves — { data, error }, shaped like the
// old client's response — so the fire-and-forget call sites keep
// their existing promise handling and every failure is swallowed.
function fnInvoke(fnName, body){
  function fail(err){ return { data: null, error: err || new Error('fnInvoke: ' + fnName + ' failed') }; }
  var sessionP = null;
  try { sessionP = sb.auth.getSession(); } catch(e){ sessionP = null; }
  return Promise.resolve(sessionP).then(function(res){
    return (res && res.data && res.data.session && res.data.session.access_token) || window.CF_CONFIG.anonKey;
  }, function(){
    return window.CF_CONFIG.anonKey;
  }).then(function(token){
    return fetch(window.CF_CONFIG.url + '/functions/v1/' + fnName, {
      method: 'POST',
      headers: {
        'apikey': window.CF_CONFIG.anonKey,
        'Authorization': 'Bearer ' + token,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(body || {})
    }).then(function(r){
      if(!r.ok) return fail(new Error('fnInvoke: ' + fnName + ' HTTP ' + r.status));
      return r.json().then(function(data){ return { data: data, error: null }; },
                           function(){ return { data: null, error: null }; });
    }, function(err){ return fail(err); });
  }).catch(function(err){ return fail(err); });
}
// Fire-and-forget: ask the backend to email the customer about a
// visit event (visit-email Edge Function, Phase 4/4b): 'checkin' =
// technician has arrived, 'checkout' = service finished. Never blocks
// or changes check-in/check-out — every failure is swallowed.
function notifyVisitEmail(visitId, event){
  try {
    var p = fnInvoke('visit-email', { visit_id: visitId, event: event || 'checkout' });
    if(p && p.catch) p.catch(function(){});
  } catch(e){ /* ignore */ }
}
// "On my way" heads-up (Phase 6b): for customers whose arrival mode
// is 'before', the tech taps the button on the route card and the
// backend emails the customer that the tech is ~15 minutes out
// (visit-email Edge Function, event 'enroute'). Fire-and-forget
// like notifyVisitEmail; the backend guards it to once per customer
// per day. A local flag flips the button to "Heads-up sent" for the
// rest of the day; offline taps are queued and flushed on reconnect.
function notifyEnroute(customerId){
  try {
    var p = fnInvoke('visit-email', { customer_id: customerId, tech_id: me.id, event: 'enroute' });
    if(p && p.catch) p.catch(function(){});
  } catch(e){ /* ignore */ }
}
// Phase 31: the SMS twins of the two helpers above (send-sms
// Edge Function). Same fire-and-forget contract: never blocks or
// changes check-in/check-out, every failure swallowed. The
// backend enforces the customer's notification settings, the
// customer's phone on file, and the business's carrier
// registration status — an unregistered business simply sends
// nothing, and email/dashboard notifications carry on unchanged.
function notifyVisitSms(visitId, event){
  try {
    var p = fnInvoke('send-sms', { visit_id: visitId, event: event || 'checkout' });
    if(p && p.catch) p.catch(function(){});
  } catch(e){ /* ignore */ }
}
function notifyEnrouteSms(customerId){
  try {
    var p = fnInvoke('send-sms', { customer_id: customerId, tech_id: me.id, event: 'enroute' });
    if(p && p.catch) p.catch(function(){});
  } catch(e){ /* ignore */ }
}
function enrouteKey(customerId){ return 'cf_enroute_' + customerId + '_' + dateKey(); }
function enrouteSent(customerId){
  try { return !!localStorage.getItem(enrouteKey(customerId)); } catch(e){ return false; }
}
function markEnrouteSent(customerId){
  try { localStorage.setItem(enrouteKey(customerId), '1'); } catch(e){}
}
function tapOnMyWay(customer){
  markEnrouteSent(customer.id);
  if(!navigator.onLine){
    queueAdd({ type: 'enroute', customerId: customer.id, queuedAt: Date.now() }).then(function(){ updateQueueBar(); });
  } else {
    notifyEnroute(customer.id);
    notifyEnrouteSms(customer.id);
  }
}
function doCheckoutFor(customer, openInfo){
  var finished = new Date();
  var started = new Date(openInfo.startedAt);
  var checkoutDone = getPos().then(function(pos){
    var patch = {
      finished_at: finished.toISOString(),
      duration_sec: Math.max(0, Math.round((finished - started) / 1000)),
      checkout_lat: pos ? pos.lat : null,
      checkout_lng: pos ? pos.lng : null
    };
    var doneLocal = function(){ clearLocalOpen(customer.id, openInfo.visitId); markPending(customer.id); };
    var queued = function(){
      return queueAdd({ type: 'checkout', visitId: openInfo.visitId, customerId: customer.id, patch: patch }).then(function(){
        doneLocal(); updateQueueBar();
      });
    };
    if(!navigator.onLine) return queued();
    return sb.from('visits').update(patch).eq('id', openInfo.visitId).then(function(r){
      if(r.error) return queued();
      notifyVisitEmail(openInfo.visitId, 'checkout');
      notifyVisitSms(openInfo.visitId, 'checkout');
      doneLocal();
    }).catch(queued);
  });
  // Phase 54: BOTH checkout paths (check-in screen button and
  // route-row Check Out) and BOTH outcomes (saved online, queued
  // offline) resolve through this one promise, so the next-stop
  // popup hooks here — once, after the checkout itself has
  // landed, never blocking or changing it. A rejected checkout
  // (nothing saved, nothing queued) shows no popup.
  return checkoutDone.then(function(){ onCheckoutCompleted(customer); });
}
/* ---------------- Phase 54: the next-stop popup ----------------
   Carter (2026-12-21, CORE feature): the moment a tech finishes
   a pool, the NEXT pool on today's route pops up on its own —
   "On my way" (the existing heads-up + the map) or "Request
   coverage" (the existing Phase 7 request flow) — plus a plain
   close for when the tech is not heading there next. Nothing
   here forks an existing path: On my way calls tapOnMyWay (the
   route card's own handler), coverage calls createCoverageRequest
   (the coverage form's own creation path), and dismissing
   changes nothing at all. */
var nextStopCustomer = null;
// Pure (exercised in Node): the next stop after the just-
// completed one, in the route's DISPLAYED order (drawRoute's
// snapshot — manual order / optimizer / coverage moves already
// applied), skipping stops already serviced today and any stop
// with a visit still open. The completed stop itself counts as
// serviced. Null when the completed stop is not on the list or
// nothing unserviced follows it — no popup either way.
function nextStopAfter(rows, completedId){
  if(!rows || !completedId) return null;
  var idx = -1;
  for(var i = 0; i < rows.length; i++){
    if(rows[i] && rows[i].customer && rows[i].customer.id === completedId){ idx = i; break; }
  }
  if(idx < 0) return null;
  for(var j = idx + 1; j < rows.length; j++){
    var r = rows[j];
    if(!r || !r.customer || r.customer.id === completedId) continue;
    if(!r.done && !r.open) return r.customer;
  }
  return null;
}
function onCheckoutCompleted(customer){
  // The popup must never break or block a checkout: any failure
  // here is swallowed, and a queued-offline checkout simply
  // shows the popup only when a next stop is already known.
  try { maybeShowNextStopPopup(customer); } catch(e){ /* ignore */ }
}
function maybeShowNextStopPopup(customer){
  if(!me || !customer) return;
  // The tech's OWN next stop only: the route on screen must be
  // the signed-in user's own route (an owner browsing someone
  // else's route gets no popup for it).
  if(!lastRouteRows || lastRouteViewTechId !== me.id) return;
  if(nextStopCustomer) return; // one popup at a time
  var next = nextStopAfter(lastRouteRows, customer.id);
  if(!next) return;
  showNextStopPopup(next);
}
function showNextStopPopup(customer){
  nextStopCustomer = customer;
  $('ns-name').textContent = customer.name || 'Next stop';
  $('ns-address').textContent = customer.address || '';
  // "On my way" mirrors the route card exactly: offered only
  // when this customer's arrival mode is 'before' (the senders
  // re-check it server-side), and shown as already-sent when
  // today's heads-up is out.
  var enr = $('btn-ns-enroute');
  if(customer.notify_arrival_mode === 'before'){
    enr.classList.remove('hidden');
    if(enrouteSent(customer.id)){ enr.disabled = true; enr.textContent = 'Heads-up sent'; }
    else { enr.disabled = false; enr.textContent = 'On my way'; }
  } else {
    enr.classList.add('hidden');
  }
  // Coverage mirrors the route card's rule too: the assigned
  // tech's ask, and never for a stop they are already covering.
  var cov = $('btn-ns-coverage');
  cov.disabled = false; cov.textContent = 'Request coverage';
  cov.classList.toggle('hidden', !(customer.technician_id === me.id && !customer._coveringFor));
  showErr('ns-note', '');
  $('nextstop-overlay').classList.remove('hidden');
}
function closeNextStopPopup(){
  nextStopCustomer = null;
  var ov = $('nextstop-overlay');
  if(ov) ov.classList.add('hidden');
}
// After "On my way": land on the Routes map centered on the
// pool when its pin is placed; otherwise fall back to the same
// Google Maps directions link every route card's Navigate
// button uses. The decision is made synchronously from the
// current map state so the fallback opens inside the tap.
function focusNextStopOnMap(customer){
  var entry = null;
  (mapState.entries || []).forEach(function(e){
    if(!entry && e.customer && e.customer.id === customer.id && e.marker) entry = e;
  });
  showTab('route');
  if(entry && mapState.map){
    var latlng = entry.marker.getLatLng();
    setTimeout(function(){
      if(mapState.map) mapState.map.setView(latlng, 15);
      var el = $('map-el');
      if(el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, 350);
    return 'map';
  }
  window.open('https://www.google.com/maps/dir/?api=1&destination=' +
    encodeURIComponent(customer.address || customer.name), '_blank');
  return 'directions';
}
$('btn-ns-close').addEventListener('click', function(){ closeNextStopPopup(); });
$('nextstop-overlay').addEventListener('click', function(ev){
  if(ev.target === this) closeNextStopPopup();
});
$('btn-ns-enroute').addEventListener('click', function(){
  var cust = nextStopCustomer;
  if(!cust) return;
  closeNextStopPopup();
  tapOnMyWay(cust); // identical to the route card's On my way button
  focusNextStopOnMap(cust);
});
$('btn-ns-coverage').addEventListener('click', function(){
  var cust = nextStopCustomer;
  if(!cust) return;
  var btn = $('btn-ns-coverage');
  btn.disabled = true; btn.textContent = 'Finding closest techs…';
  showErr('ns-note', '');
  // Today's stop, so the request is for TODAY, with the form's
  // optional fields at their defaults (no reason) — through the
  // same creation path the coverage form submits.
  createCoverageRequest(cust, dateKey(), null).then(function(req){
    if(req){ closeNextStopPopup(); renderRoute(); }
    else {
      btn.disabled = false; btn.textContent = 'Request coverage';
      showErr('ns-note', 'No one else is on your team to ask yet.');
    }
  }).catch(function(){
    btn.disabled = false; btn.textContent = 'Request coverage';
    showErr('ns-note', 'Could not send the request. Check your connection and try again.');
  });
});
function refreshCiChrome(){
  var open = !!(ci && ci.visitId);
  $('btn-checkin').classList.toggle('hidden', open);
  $('btn-save-details').classList.toggle('hidden', !open);
  $('btn-checkout').classList.toggle('hidden', !open);
  $('ci-status').textContent = open
    ? 'Checked in at ' + fmtTime(ci.startedAt.toISOString()) + ' — everything below is optional.'
    : 'Not checked in yet — tap Check In when you arrive. Nothing else is required.';
}
function openCheckin(customer, routePayload){
  var steps = (template && template.steps) || (routePayload && routePayload.templateSteps) || DEFAULT_STEPS;
  var last = routePayload && routePayload.lastByCust ? routePayload.lastByCust[customer.id] : null;
  var serverOpen = routePayload && routePayload.openVisits ? routePayload.openVisits[customer.id] : null;
  var localRec = localOpenMap()[customer.id];
  var openRow = serverOpen || null;
  var openInfo = serverOpen
    ? { visitId: serverOpen.id, startedAt: serverOpen.started_at }
    : (localRec ? { visitId: localRec.visitId, startedAt: localRec.startedAt } : null);
  ci = { customer: customer, visitId: openInfo ? openInfo.visitId : null, startedAt: openInfo ? new Date(openInfo.startedAt) : null, photos: [], steps: steps, savedPhotos: [], removedPhotos: [], extraChemicals: [] };
  stopMapWatch();
  ['route','notifications','office','coverage','team','settings'].forEach(function(t){ $('tab-' + t).classList.add('hidden'); });
  $('tab-customer').classList.add('hidden');
  $('tab-checkin').classList.remove('hidden');
  $('ci-name').textContent = customer.name;
  renderCiDueItems(customer); // Phase 27: highlighted due-work banner at the top of this view
  $('ci-address').textContent = customer.address || '';
  $('ci-nav').href = 'https://www.google.com/maps/dir/?api=1&destination=' + encodeURIComponent(customer.address || customer.name);
  if(customer.phone){
    $('ci-call').href = 'tel:' + customer.phone; $('ci-call').classList.remove('hidden');
    $('ci-text').href = 'sms:' + customer.phone; $('ci-text').classList.remove('hidden');
  } else { $('ci-call').classList.add('hidden'); $('ci-text').classList.add('hidden'); }
  // Prefill: the open visit's own saved readings win; otherwise the most
  // recent visit's (device prefill arrives with the device layer).
  var src = openRow || last;
  $('ci-ph').value = src && src.ph != null ? src.ph : '';
  $('ci-orp').value = src && src.orp != null ? src.orp : '';
  $('ci-tds').value = src && src.tds != null ? src.tds : '';
  $('ci-temp').value = src && src.temp != null ? src.temp : '';
  $('ci-fc').value = openRow && openRow.fc != null ? openRow.fc : '';
  $('ci-tc').value = openRow && openRow.tc != null ? openRow.tc : '';
  $('ci-ta').value = openRow && openRow.ta != null ? openRow.ta : '';
  $('ci-th').value = openRow && openRow.th != null ? openRow.th : '';
  $('ci-stab').value = openRow && openRow.stabilizer != null ? openRow.stabilizer : '';
  $('ci-notes').value = openRow && openRow.notes ? openRow.notes : '';
  $('ci-prefill-note').textContent = openRow
    ? 'Showing this visit\u2019s saved details — edit and tap Save details to update.'
    : (last ? 'Pre-filled from the last visit — confirm or correct before saving.' : '');
  showErr('ci-err',''); showOk('ci-ok','');
  $('ci-checklist').innerHTML = steps.map(function(s, i){
    return '<label class="checkrow"><input type="checkbox" id="ci-step-' + i + '"><span>' + esc(s) + '</span></label>';
  }).join('');
  $('ci-photoprev').innerHTML = '';
  var savedWrap = $('ci-savedphotos'); if(savedWrap) savedWrap.innerHTML = '';
  $('ci-photos').value = '';
  // Chemicals added always start blank for the visit being opened.
  $('ci-chem-acid-amt').value = ''; $('ci-chem-acid-unit').value = 'fl oz';
  $('ci-chem-chlorine-amt').value = ''; $('ci-chem-chlorine-unit').value = 'lbs';
  $('ci-chem-alk-amt').value = ''; $('ci-chem-alk-unit').value = 'lbs';
  $('ci-chem-custom-name').value = ''; $('ci-chem-custom-amt').value = ''; $('ci-chem-custom-unit').value = 'fl oz';
  refreshCiChrome();
  initDoseCalc(customer); // Phase 29: dosing calculator for this customer's bodies
  if(openInfo && navigator.onLine){
    var vid = openInfo.visitId;
    sb.from('visit_checklist').select('step_label, done').eq('visit_id', vid).then(function(r){
      if(!ci || ci.visitId !== vid) return;
      var doneMap = {};
      (r.data || []).forEach(function(row){ doneMap[row.step_label] = row.done; });
      ci.steps.forEach(function(s, i){
        var box = $('ci-step-' + i);
        if(box && doneMap[s]) box.checked = true;
      });
    });
    // Phase 21: load this visit's saved chemicals + photos too, so
    // re-opening shows what is actually saved and a later Save
    // replaces with what is shown — never a blank wipe.
    sb.from('visit_chemicals').select('chemical, amount, unit').eq('visit_id', vid).then(function(r){
      if(!ci || ci.visitId !== vid) return;
      fillChemicalFields(r.data || []);
    });
    loadSavedPhotos(vid);
  }
  window.scrollTo(0, 0);
}
$('btn-back-route').addEventListener('click', function(){ ci = null; showTab('route'); });
$('btn-checkin').addEventListener('click', function(){
  if(!ci || ci.visitId) return;
  var btn = $('btn-checkin');
  btn.disabled = true; btn.textContent = 'Checking in…';
  doCheckin(ci.customer).then(function(info){
    ci.visitId = info.visitId;
    ci.startedAt = new Date(info.startedAt);
    btn.disabled = false; btn.textContent = 'Check In';
    refreshCiChrome();
    showOk('ci-ok', 'Checked in at ' + fmtTime(info.startedAt) + '. Add any details below — or just Check Out when you leave.');
  }).catch(function(){
    btn.disabled = false; btn.textContent = 'Check In';
    showErr('ci-err','Could not check in — nothing was saved. Check your signal and tap Check In again.');
  });
});

function compressImage(file){
  return new Promise(function(res){
    var url = URL.createObjectURL(file);
    var img = new Image();
    img.onload = function(){
      var scale = Math.min(1, 1280 / Math.max(img.width, img.height));
      var cv = document.createElement('canvas');
      cv.width = Math.round(img.width * scale); cv.height = Math.round(img.height * scale);
      cv.getContext('2d').drawImage(img, 0, 0, cv.width, cv.height);
      URL.revokeObjectURL(url);
      cv.toBlob(function(b){ res(b || file); }, 'image/jpeg', 0.72);
    };
    img.onerror = function(){ URL.revokeObjectURL(url); res(file); };
    img.src = url;
  });
}
$('ci-photos').addEventListener('change', function(){
  var files = Array.prototype.slice.call($('ci-photos').files || []);
  files.forEach(function(f){
    compressImage(f).then(function(blob){
      ci.photos.push(blob);
      var img = document.createElement('img');
      img.className = 'ci-new-photo';
      img.src = URL.createObjectURL(blob);
      $('ci-photoprev').appendChild(img);
    });
  });
});

function blobToDataURL(blob){
  return new Promise(function(res){ var r = new FileReader(); r.onload = function(){ res(r.result); }; r.readAsDataURL(blob); });
}
function dataURLToBlob(d){
  return fetch(d).then(function(r){ return r.blob(); });
}

// Phase 21: prefill the chemical form from saved visit_chemicals rows.
// Known chemicals fill their own fields; the first other chemical uses
// the custom row, and any further others are kept in ci.extraChemicals
// and re-emitted by collectChemicals() so they are never dropped.
function fillChemicalFields(rows){
  var customUsed = false;
  var extras = [];
  (rows || []).forEach(function(row){
    var amt = row.amount != null ? row.amount : '';
    var unit = row.unit || 'fl oz';
    if(row.chemical === 'Acid'){ $('ci-chem-acid-amt').value = amt; if(row.unit) $('ci-chem-acid-unit').value = unit; }
    else if(row.chemical === 'Chlorine'){ $('ci-chem-chlorine-amt').value = amt; if(row.unit) $('ci-chem-chlorine-unit').value = unit; }
    else if(row.chemical === 'Alkalinity increaser'){ $('ci-chem-alk-amt').value = amt; if(row.unit) $('ci-chem-alk-unit').value = unit; }
    else if(!customUsed){
      customUsed = true;
      $('ci-chem-custom-name').value = row.chemical || '';
      $('ci-chem-custom-amt').value = amt;
      if(row.unit) $('ci-chem-custom-unit').value = unit;
    } else extras.push({ name: row.chemical, amount: parseFloat(row.amount), unit: unit });
  });
  if(ci) ci.extraChemicals = extras;
}
function renderSavedPhotos(){
  var wrap = $('ci-savedphotos');
  if(!wrap) return;
  wrap.innerHTML = '';
  (ci ? ci.savedPhotos : []).forEach(function(row, idx){
    var cell = document.createElement('span');
    cell.style.cssText = 'position:relative;display:inline-block';
    var img = document.createElement('img');
    img.alt = 'Saved visit photo';
    if(row._url) img.src = row._url;
    var rm = document.createElement('button');
    rm.type = 'button'; rm.className = 'ghost small'; rm.textContent = 'Remove';
    rm.setAttribute('data-rm-saved', String(idx));
    rm.addEventListener('click', function(){
      if(!ci) return;
      var gone = ci.savedPhotos.splice(idx, 1)[0];
      if(gone) ci.removedPhotos.push(gone);
      renderSavedPhotos();
    });
    cell.appendChild(img); cell.appendChild(rm);
    wrap.appendChild(cell);
  });
}
function loadSavedPhotos(visitId){
  return sb.from('visit_photos').select('id, storage_path').eq('visit_id', visitId).then(function(r){
    if(!ci || ci.visitId !== visitId) return;
    ci.savedPhotos = (r.data || []).slice();
    renderSavedPhotos();
    ci.savedPhotos.forEach(function(row){
      sb.storage.from('visit-photos').createSignedUrl(row.storage_path, 3600).then(function(sg){
        if(!ci || ci.visitId !== visitId) return;
        if(sg && sg.data && sg.data.signedUrl){ row._url = sg.data.signedUrl; renderSavedPhotos(); }
      });
    });
  });
}
function collectChemicals(){
  var out = [];
  [['Acid', 'ci-chem-acid'], ['Chlorine', 'ci-chem-chlorine'], ['Alkalinity increaser', 'ci-chem-alk']].forEach(function(row){
    var amt = num(row[1] + '-amt');
    if(amt !== null && amt > 0) out.push({ name: row[0], amount: amt, unit: $(row[1] + '-unit').value });
  });
  var customName = $('ci-chem-custom-name').value.trim();
  var customAmt = num('ci-chem-custom-amt');
  if(customName && customAmt !== null && customAmt > 0){
    out.push({ name: customName, amount: customAmt, unit: $('ci-chem-custom-unit').value });
  }
  // Phase 21: chemicals loaded from the saved visit that have no form
  // field of their own ride along unchanged.
  if(ci && ci.extraChemicals){
    ci.extraChemicals.forEach(function(x){
      if(x && x.name && x.amount > 0 && !out.some(function(o){ return o.name === x.name; })) out.push(x);
    });
  }
  return out;
}

function collectDetails(){
  return {
    fields: {
      ph: num('ci-ph'), orp: num('ci-orp'), temp: num('ci-temp'),
      fc: num('ci-fc'), tc: num('ci-tc'), tds: num('ci-tds'),
      ta: num('ci-ta'), th: num('ci-th'), stabilizer: num('ci-stab'),
      notes: $('ci-notes').value.trim() || null
    },
    checklist: ci.steps.map(function(s, i){
      return { step_label: s, done: $('ci-step-' + i).checked };
    }),
    chemicals: collectChemicals()
  };
}

/* ---------------- Phase 29: dosing calculator ----------------
   Method: the industry-standard LSI + difference-based dosing model
   (continuous LSI formula, CYA-corrected carbonate alkalinity, doses
   scaled per 10,000 gallons) — see dosing-calculator-spec.md. Pure
   functions first (unit-tested in the Phase 29 harness), then the
   visit-flow / customer-page wiring. ORP is NOT a dosing input.
   The calculator is OPTIONAL assistance: nothing here is wired into
   collectDetails/collectChemicals, so check-in/out work exactly as
   before for anyone who never opens it. */

// Chlorine products: strength = % available chlorine; amount unit is
// fl oz for liquids, oz by weight for solids. Side effects are per
// +1 ppm FC added.
var DOSE_CHLORINE_PRODUCTS = {
  liquid125: { label: 'Liquid chlorine 12.5%', strength: 12.5, unit: 'fl oz' },
  liquid10:  { label: 'Liquid chlorine 10%', strength: 10, unit: 'fl oz' },
  calhypo65: { label: 'Cal-hypo 65%', strength: 65, unit: 'oz', chPerFc: 0.71 },
  calhypo73: { label: 'Cal-hypo 73%', strength: 73, unit: 'oz', chPerFc: 0.71 },
  dichlor56: { label: 'Dichlor 56%', strength: 56, unit: 'oz', cyaPerFc: 0.91 },
  dichlor62: { label: 'Dichlor 62%', strength: 62, unit: 'oz', cyaPerFc: 0.91 },
  trichlor:  { label: 'Trichlor 90%', strength: 90, unit: 'oz', cyaPerFc: 0.61 }
};
var DOSE_ACID_PRODUCTS = {
  muriatic: { label: 'Muriatic acid 31.45%', unit: 'fl oz', dryFactor: 1 },
  dryacid:  { label: 'Dry acid (sodium bisulfate) 93%', unit: 'oz', dryFactor: 1.35 }
};
// Typical single-visit change for each factor — a computed dose past
// 4x this is almost certainly a typo'd reading, so we warn (spec §5d).
var DOSE_TYPICAL_DELTA = { fc: 3, ph: 0.2, ta: 20, ch: 20, cya: 10, salt: 500 };

function doseRound(x, step){ if(x == null || isNaN(x)) return x; return Math.round(x / step) * step; }
function doseFmt(x){ return (Math.round(x * 10) / 10).toString(); }

// Taylor CYA correction factors by pH (spec §2c), linear-interpolated.
function cyaCorrectionFactor(ph){
  var P = [7.0, 7.1, 7.2, 7.3, 7.4, 7.5, 7.6, 7.7, 7.8, 7.9, 8.0];
  var F = [0.22, 0.24, 0.26, 0.28, 0.30, 0.32, 0.33, 0.34, 0.35, 0.36, 0.37];
  var p = Math.min(8.0, Math.max(7.0, ph));
  for(var i = 0; i < P.length - 1; i++){
    if(p <= P[i + 1]){ var f = (p - P[i]) / (P[i + 1] - P[i]); return F[i] + f * (F[i + 1] - F[i]); }
  }
  return F[F.length - 1];
}

// LSI bands (spec §2d). Every band carries a text label AND a symbol —
// the meaning never rides on color alone (Phase 24 rule).
function lsiBandFor(lsi){
  if(lsi == null || isNaN(lsi)) return null;
  if(lsi <= -0.30) return { key: 'red', label: 'Aggressive — corrosive', hex: '#c62828', symbol: '!' };
  if(lsi < 0) return { key: 'yellow', label: 'Slightly aggressive', hex: '#b8860b', symbol: '◐' };
  if(lsi <= 0.30) return { key: 'green', label: 'Balanced', hex: '#2e7d32', symbol: '✓' };
  return { key: 'purple', label: 'Scale-forming', hex: '#7b1fa2', symbol: '▲' };
}

// Continuous LSI (spec §2a). r: {ph, tempF, ch, ta, cya, tds, salt,
// sanitizer}. Needs ph/ta/ch; temp defaults to 84°F, CYA to 0, TDS to
// 1000 (chlorine pool) or salt+1000 (salt pool) — defaults are flagged
// estimated so the UI can say so.
function computeLSI(r){
  if(!r || r.ph == null || r.ta == null || r.ch == null) return null;
  var tempF = r.tempF != null ? r.tempF : 84;
  var cya = r.cya != null ? r.cya : 0;
  var tds, tdsEstimated = false;
  if(r.tds != null) tds = r.tds;
  else if(r.salt != null){ tds = r.salt + 1000; tdsEstimated = true; }
  else if(r.sanitizer === 'salt'){ tds = 4200; tdsEstimated = true; }
  else { tds = 1000; tdsEstimated = true; }
  var carb = r.ta - cya * cyaCorrectionFactor(r.ph);
  var carbClamped = false;
  if(carb <= 0){ carb = 1; carbClamped = true; }
  var ch = r.ch > 0 ? r.ch : 1;
  var A = (Math.log10(tds) - 1) / 10;
  var TK = (tempF - 32) * 5 / 9 + 273.15;
  var B = -13.12 * Math.log10(TK) + 34.55;
  var C = Math.log10(ch) - 0.4;
  var D = Math.log10(carb);
  var pHs = (9.3 + A + B) - (C + D);
  var lsi = r.ph - pHs;
  return { lsi: lsi, band: lsiBandFor(lsi), carbonateAlk: carb, carbClamped: carbClamped,
           tdsUsed: tds, tdsEstimated: tdsEstimated, tempEstimated: r.tempF == null };
}

// FC targets from CYA (spec §5b formulas — min 7.5% of CYA, dose-to
// ~10%, shock 40%; salt pools min 5%). Floors: min 2, target 3,
// shock 10.
function fcTargetsFor(cya, sanitizer){
  if(cya == null) return { min: null, target: null, shock: null };
  var minPct = sanitizer === 'salt' ? 0.05 : 0.075;
  return {
    min: Math.max(2, minPct * cya),
    target: Math.max(3, 0.10 * cya),
    shock: Math.max(10, 0.40 * cya)
  };
}

// Default dose targets for a body (spec §5b). pH target is the spec's
// 7.5 clamped into the customer's own stored ph_min/ph_max range.
function defaultDoseTargets(customer, body, readings){
  var sanitizer = body ? body.sanitizer_type : null;
  var ft = fcTargetsFor(readings && readings.cya != null ? readings.cya : null, sanitizer);
  var phT = 7.5;
  if(customer){
    if(customer.ph_min != null && phT < customer.ph_min) phT = Number(customer.ph_min);
    if(customer.ph_max != null && phT > customer.ph_max) phT = Number(customer.ph_max);
  }
  var surface = body ? body.surface_type : null;
  var chT = (surface === 'vinyl' || surface === 'fiberglass') ? 200 : 300;
  return {
    fc: ft.target, ph: phT, ta: 80, ch: chT,
    cya: sanitizer === 'salt' ? 75 : 40,
    salt: sanitizer === 'salt' ? 3200 : null
  };
}

// Volume estimator (spec §5a). shape: 'rectangle' (a=length, b=width),
// 'round' (a=diameter), 'oval' (a=long, b=short), 'kidney'
// (a=length, b=width, uses the 0.45–0.6 factor's midpoint 0.525).
// depthFt = average depth. Result rounded to the nearest 10 gal —
// it is an estimate, the UI labels it as one.
function estimateGallons(shape, a, b, depthFt){
  if(!(a > 0) || !(depthFt > 0)) return null;
  var g = null;
  if(shape === 'round') g = a * a * depthFt * 5.9;
  else if(shape === 'oval'){ if(!(b > 0)) return null; g = a * b * depthFt * 5.9; }
  else if(shape === 'kidney'){ if(!(b > 0)) return null; g = a * b * depthFt * 7.48 * 0.525; }
  else { if(!(b > 0)) return null; g = a * b * depthFt * 7.48; }
  return Math.round(g / 10) * 10;
}

// The calculator itself. input: { volume, sanitizer, readings:
// {fc, ph, ta, cya, ch, salt, tempF, tds}, targets: {fc, ph, ta, ch,
// cya, salt}, products: {chlorine: key, acid: key} }.
// Returns { blocked:'novolume' } when volume is missing — never a
// guessed dose. Otherwise { doses (in spec §5c order: TA, pH,
// CH/CYA/salt, FC last), notes, warnings, predicted, lsiNow,
// lsiAfter, noSwim }. Dose entries: { key, order, label, productLabel,
// logName (visit_chemicals name or null when not apply-able), staged,
// amountRaw, amount (rounded to measurable), unit, bags, note }.
function computeDoses(input){
  var volume = input && input.volume != null ? Number(input.volume) : null;
  if(!volume || !(volume > 0)){
    return { blocked: 'novolume', doses: [], notes: [], warnings: [], predicted: null, lsiNow: null, lsiAfter: null, noSwim: false };
  }
  var r = input.readings || {};
  var t = input.targets || {};
  var products = input.products || {};
  var chlorine = DOSE_CHLORINE_PRODUCTS[products.chlorine] || DOSE_CHLORINE_PRODUCTS.liquid125;
  var acidProd = DOSE_ACID_PRODUCTS[products.acid] || DOSE_ACID_PRODUCTS.muriatic;
  var sanitizer = input.sanitizer || null;
  var scale = volume / 10000;
  var doses = [], notes = [], warnings = [];
  var pred = { fc: r.fc, ph: r.ph, ta: r.ta, cya: r.cya, ch: r.ch, salt: r.salt };
  var inRange = function(key, v){
    var ranges = { ph: [7.0, 8.0], ta: [0, 240], ch: [0, 1200], cya: [0, 200], fc: [0, 60], salt: [0, 8000] };
    var rg = ranges[key]; if(!rg) return true;
    if(v < rg[0] || v > rg[1]){ warnings.push('Target ' + key.toUpperCase() + ' of ' + v + ' is outside the safe range (' + rg[0] + '–' + rg[1] + ') — that correction was skipped. Check the target.'); return false; }
    return true;
  };
  var tooBig = function(key, delta){
    if(delta > 4 * DOSE_TYPICAL_DELTA[key]) warnings.push('The ' + key.toUpperCase() + ' change here is more than 4× a typical visit dose — double-check the reading before adding this much.');
  };

  // ---- 1. Alkalinity first (it buffers everything else) ----
  var hasBicarb = false;
  if(t.ta != null && r.ta != null && inRange('ta', t.ta)){
    if(t.ta > r.ta){
      var dTa = t.ta - r.ta; tooBig('ta', dTa);
      var bicarbRaw = scale * (dTa / 10) * 1.40;
      doses.push({ key: 'bicarb', order: 1, label: 'Raise alkalinity', productLabel: 'Sodium bicarbonate (baking soda)',
        logName: 'Alkalinity increaser', staged: false, amountRaw: bicarbRaw, amount: doseRound(bicarbRaw, 0.25), unit: 'lbs',
        note: 'Bicarb raises pH only slightly — the right tool when TA is low but pH is fine.' });
      pred.ta = t.ta; hasBicarb = true;
    } else if(t.ta < r.ta){
      var dTaDown = r.ta - t.ta;
      var totalAcidFl = scale * (dTaDown / 10) * 25.6; // muriatic-equivalent total
      var totAmt = acidProd.dryFactor > 1 ? totalAcidFl * 1.35 : totalAcidFl;
      doses.push({ key: 'taLower', order: 1, label: 'Lower alkalinity (staged)', productLabel: acidProd.label,
        logName: null, staged: true, amountRaw: totAmt, amount: doseRound(totAmt, acidProd.unit === 'oz' ? 0.5 : 1), unit: acidProd.unit,
        note: 'Lower TA in stages, never one pour: add acid to bring pH to about 7.2, then aerate to raise pH back toward 7.6 (aeration raises pH without raising TA). Repeat until TA reaches target. Total acid across all stages ≈ the amount shown.' });
    }
  }

  // ---- 2. pH ----
  var hasAcid = false;
  if(t.ph != null && r.ph != null && Math.abs(t.ph - r.ph) >= 0.05 && inRange('ph', t.ph)){
    if(t.ph < r.ph){
      var move = r.ph - t.ph;
      var cappedMove = Math.min(move, 0.4); // spec §5d: never one dose past a 0.4 pH move
      if(move > 0.4) warnings.push('That pH drop is more than 0.4 — the dose shown only covers the first 0.4. Retest and repeat if needed.');
      var taBuf = pred.ta != null ? pred.ta : r.ta;
      var acidFl = scale * ((taBuf != null ? taBuf : 100) / 100) * (cappedMove / 0.1) * 8.0; // muriatic fl oz
      var aAmt = acidProd.dryFactor > 1 ? acidFl * 1.35 : acidFl;
      doses.push({ key: 'acid', order: 2, label: 'Lower pH', productLabel: acidProd.label,
        logName: 'Acid', staged: false, amountRaw: aAmt, amount: doseRound(aAmt, acidProd.unit === 'oz' ? 0.5 : 1), unit: acidProd.unit,
        note: 'Add ¾ of this first, circulate at least 30 minutes, then retest before adding the rest.' });
      hasAcid = true;
      if(pred.ta != null) pred.ta = pred.ta - (acidFl / scale) / 25.6 * 10; // acid also lowers TA (spec §3.2)
      pred.ph = r.ph - cappedMove;
    } else {
      var dPhUp = t.ph - r.ph; tooBig('ph', dPhUp);
      var sodaRaw = scale * (dPhUp / 0.2) * 6;
      doses.push({ key: 'sodaash', order: 2, label: 'Raise pH', productLabel: 'Soda ash (sodium carbonate)',
        logName: 'Soda ash', staged: false, amountRaw: sodaRaw, amount: doseRound(sodaRaw, 0.5), unit: 'oz',
        note: 'Add ¾ of this first, circulate at least 30 minutes, then retest before adding the rest.' + (r.ta != null && r.ta >= 100 ? ' TA is already high — aeration alone raises pH without raising TA, and may be the better fix.' : '') });
      if(pred.ta != null) pred.ta = pred.ta + (sodaRaw / 16) / scale * 11; // soda ash also raises TA (spec §3.3)
      pred.ph = t.ph;
    }
  }

  // ---- 3. Calcium / CYA / salt (slow, infrequent) ----
  if(t.ch != null && r.ch != null && inRange('ch', t.ch)){
    if(t.ch > r.ch){
      var dCh = t.ch - r.ch; tooBig('ch', dCh);
      var caRaw = scale * (dCh / 10) * 1.22;
      doses.push({ key: 'calcium', order: 3, label: 'Raise calcium hardness', productLabel: 'Calcium chloride',
        logName: 'Calcium chloride', staged: false, amountRaw: caRaw, amount: doseRound(caRaw, 0.25), unit: 'lbs',
        note: 'Pre-dissolve in a bucket of pool water and add in split doses around the pool.' + (hasBicarb ? ' Do not add at the same time as the baking soda — it can cloud the water.' : '') });
      pred.ch = t.ch;
    } else if(t.ch < r.ch) notes.push('Nothing lowers calcium hardness except draining some water and refilling (about ' + Math.round((r.ch - t.ch) / r.ch * 100) + '% for this target).');
  }
  if(t.cya != null && r.cya != null && inRange('cya', t.cya)){
    if(t.cya > r.cya){
      var dCya = t.cya - r.cya; tooBig('cya', dCya);
      var cyaRaw = scale * (dCya / 10) * 13;
      doses.push({ key: 'cya', order: 4, label: 'Raise stabilizer (CYA)', productLabel: 'Cyanuric acid',
        logName: 'Stabilizer', staged: false, amountRaw: cyaRaw, amount: doseRound(cyaRaw, 0.5), unit: 'oz',
        note: 'Dissolves slowly — sock in the skimmer. Retest after 24–48 hours before adding any more; overshooting can only be fixed by draining.' });
      pred.cya = t.cya;
    } else if(t.cya < r.cya) notes.push('Nothing lowers CYA except draining some water and refilling (about ' + Math.round((r.cya - t.cya) / r.cya * 100) + '% for this target).');
  }
  if(t.salt != null && r.salt != null && (sanitizer === 'salt' || r.salt != null) && inRange('salt', t.salt)){
    if(t.salt > r.salt){
      var dSalt = t.salt - r.salt; tooBig('salt', dSalt);
      var saltRaw = scale * (dSalt / 1000) * 83.4;
      doses.push({ key: 'salt', order: 5, label: 'Raise salt', productLabel: 'Pool salt',
        logName: 'Salt', staged: false, amountRaw: saltRaw, amount: doseRound(saltRaw, 0.5), unit: 'lbs', bags: saltRaw / 40,
        note: 'Turn the salt cell OFF while the salt dissolves, brush it around, and retest after 24 hours before adding more.' });
      pred.salt = t.salt;
    } else if(t.salt < r.salt) notes.push('Nothing lowers salt except draining some water and refilling (about ' + Math.round((r.salt - t.salt) / r.salt * 100) + '% for this target).');
  }

  // ---- 4. Chlorine last ----
  var hasChlorine = false;
  if(t.fc != null && r.fc != null && inRange('fc', t.fc)){
    if(t.fc > r.fc){
      var dFc = t.fc - r.fc; tooBig('fc', dFc);
      var fcRaw = scale * dFc * 133.3 / chlorine.strength;
      doses.push({ key: 'chlorine', order: 6, label: 'Raise free chlorine', productLabel: chlorine.label,
        logName: 'Chlorine', staged: false, amountRaw: fcRaw, amount: doseRound(fcRaw, chlorine.unit === 'oz' ? 0.5 : 1), unit: chlorine.unit,
        note: '' });
      hasChlorine = true;
      pred.fc = t.fc;
      if(chlorine.cyaPerFc) pred.cya = (pred.cya != null ? pred.cya : 0) + dFc * chlorine.cyaPerFc;
      if(chlorine.chPerFc) pred.ch = (pred.ch != null ? pred.ch : 0) + dFc * chlorine.chPerFc;
    } else if(t.fc < r.fc) notes.push('No chemical lowers chlorine — it burns off on its own. Retest before swimming if it is high.');
  }
  if(hasAcid && hasChlorine) notes.push('Add the acid and the chlorine at different times and different spots in the pool — at least 30 minutes apart, pump running. Never mix chemicals together outside the pool.');

  var shock = fcTargetsFor(r.cya, sanitizer).shock;
  var noSwim = !!((t.fc != null && shock != null && t.fc > shock) || (t.ph != null && t.ph < 7.2));
  if(noSwim) warnings.push('Do not swim: ' + ((t.fc != null && shock != null && t.fc > shock) ? 'the chlorine target is above shock level (' + doseFmt(shock) + ' ppm for this CYA)' : 'pH is below 7.2') + '.');
  if(r.cya != null && r.cya > 90) warnings.push('CYA is over 90 — lower it with a partial drain instead of chasing chlorine higher.');

  doses.sort(function(a, b){ return a.order - b.order; });
  var lsiInput = function(x){ return { ph: x.ph, tempF: r.tempF, ch: x.ch, ta: x.ta, cya: x.cya, tds: r.tds, salt: x.salt, sanitizer: sanitizer }; };
  return { blocked: null, doses: doses, notes: notes, warnings: warnings, predicted: pred,
           lsiNow: computeLSI(lsiInput(r)), lsiAfter: computeLSI(lsiInput(pred)), noSwim: noSwim };
}

/* ---- Phase 29 wiring: visit-flow calculator ---- */
var doseCalc = { bodies: [], bodyId: null, result: null, loadFailed: false };
function doseBusinessDefaults(){
  var d = (business && business.settings && business.settings.dosing) || {};
  return {
    chlorine: DOSE_CHLORINE_PRODUCTS[d.chlorine] ? d.chlorine : 'liquid125',
    acid: DOSE_ACID_PRODUCTS[d.acid] ? d.acid : 'muriatic'
  };
}
/* Phase 53: the calculator remembers the products it was last run
   with. The Settings "Dosing defaults" card is gone — settings.
   dosing is now pure calculator memory: seeded from whatever the
   business already had saved, and rewritten (via the
   set_dosing_products RPC, because businesses UPDATE is
   owner-only under RLS while techs are the calculator's main
   users) whenever a calculation runs or is applied with
   different products picked. Fire-and-forget by design: memory
   is a convenience, so a failed write changes nothing on screen
   and never blocks or delays the dose math. */
function rememberDoseProducts(){
  var chEl = $('ci-calc-chlorine'), acEl = $('ci-calc-acid');
  if(!chEl || !acEl || !sb) return;
  var ch = chEl.value, ac = acEl.value;
  var cur = doseBusinessDefaults();
  if(ch === cur.chlorine && ac === cur.acid) return;
  try {
    Promise.resolve(sb.rpc('set_dosing_products', { p_chlorine: ch, p_acid: ac })).then(function(r){
      if(r && !r.error){
        business = business || {};
        business.settings = business.settings || {};
        business.settings.dosing = { chlorine: ch, acid: ac };
      }
    }).catch(function(){});
  } catch(e){ /* swallowed: remembering products must never break dosing */ }
}
function calcBody(){
  for(var i = 0; i < doseCalc.bodies.length; i++) if(doseCalc.bodies[i].id === doseCalc.bodyId) return doseCalc.bodies[i];
  return null;
}
function currentCalcReadings(){
  return { fc: num('ci-fc'), ph: num('ci-ph'), ta: num('ci-ta'), cya: num('ci-stab'), ch: num('ci-th'),
           salt: num('ci-calc-saltnow'), tempF: num('ci-temp'), tds: num('ci-tds') };
}
function lsiChipHtml(res){
  if(!res || !res.band) return '<span class="muted">Enter pH, alkalinity and hardness above to see the water balance (LSI).</span>';
  var b = res.band;
  return '<span class="statusdot" style="background:' + b.hex + '"></span> <strong>LSI ' + (res.lsi >= 0 ? '+' : '') + res.lsi.toFixed(2) + ' — ' + esc(b.symbol + ' ' + b.label) + '</strong>' +
    (res.tdsEstimated ? ' <span class="muted">(TDS estimated)</span>' : '') +
    (res.carbClamped ? ' <span class="muted">(alkalinity correction bottomed out — check CYA/TA)</span>' : '');
}
function updateCalcLsi(){
  var el = $('ci-calc-lsi'); if(!el) return;
  var body = calcBody();
  var rd = currentCalcReadings();
  rd.sanitizer = body ? body.sanitizer_type : null;
  el.innerHTML = lsiChipHtml(computeLSI(rd));
}
function setCalcBody(id){
  doseCalc.bodyId = id;
  doseCalc.result = null;
  var results = $('ci-calc-results'); if(results) results.innerHTML = '';
  var msg = $('ci-calc-msg'); if(msg) msg.textContent = '';
  var applyBtn = $('btn-calc-apply'); if(applyBtn) applyBtn.classList.add('hidden');
  var body = calcBody();
  var block = $('ci-calc-block'), main = $('ci-calc-main');
  var showBlock = function(text){
    block.classList.remove('hidden'); main.classList.add('hidden');
    $('ci-calc-blockmsg').textContent = text;
    var owner = !!me && me.role === 'owner';
    $('ci-calc-volwrap').classList.toggle('hidden', !(owner && body && !doseCalc.loadFailed));
    $('ci-calc-volwho').classList.toggle('hidden', owner || !body || doseCalc.loadFailed);
  };
  if(doseCalc.loadFailed){ showBlock('Could not load this pool\u2019s details — the calculator needs the pool\u2019s volume. Check your signal and reopen this visit.'); return; }
  if(!body){ showBlock('This customer has no body of water on file yet, so there is no volume to dose against.'); return; }
  if(body.volume_gallons == null){
    showBlock('Add this pool\u2019s volume to calculate doses — every amount depends on it, so the calculator never guesses.');
    return;
  }
  block.classList.add('hidden'); main.classList.remove('hidden');
  // Targets pre-filled from the defaults (spec §5b); the tech can edit.
  var tg = defaultDoseTargets(ci ? ci.customer : null, body, currentCalcReadings());
  $('ci-t-fc').value = tg.fc != null ? doseFmt(tg.fc) : '';
  $('ci-t-ph').value = tg.ph != null ? tg.ph : '';
  $('ci-t-ta').value = tg.ta;
  $('ci-t-ch').value = tg.ch;
  $('ci-t-cya').value = tg.cya;
  $('ci-t-salt').value = tg.salt != null ? tg.salt : '';
  var isSalt = body.sanitizer_type === 'salt';
  $('ci-t-salt-wrap').classList.toggle('hidden', !isSalt);
  $('ci-saltnow-wrap').classList.toggle('hidden', !isSalt);
  var defs = doseBusinessDefaults();
  $('ci-calc-chlorine').value = defs.chlorine;
  $('ci-calc-acid').value = defs.acid;
  updateCalcLsi();
}
function initDoseCalc(customer){
  doseCalc = { bodies: [], bodyId: null, result: null, loadFailed: false };
  var sel = $('ci-calc-body'); if(sel) sel.innerHTML = '';
  if(!customer || !navigator.onLine){ doseCalc.loadFailed = true; setCalcBody(null); return; }
  sb.from('bodies_of_water').select('*').eq('customer_id', customer.id).order('name').then(function(r){
    if(!ci || ci.customer !== customer) return;
    doseCalc.bodies = (r && r.data) || [];
    doseCalc.loadFailed = !!(r && r.error);
    var s = $('ci-calc-body');
    if(s) s.innerHTML = doseCalc.bodies.map(function(b){ return '<option value="' + b.id + '">' + esc(b.name) + '</option>'; }).join('');
    var pick = doseCalc.bodies.filter(function(b){ return b.id === customer._bodyId; })[0] || doseCalc.bodies[0] || null;
    if(s && pick) s.value = pick.id;
    setCalcBody(pick ? pick.id : null);
  }).catch(function(){
    if(!ci || ci.customer !== customer) return;
    doseCalc.loadFailed = true; setCalcBody(null);
  });
}
// Results renderer (pure apart from esc — exercised in the harness).
function doseResultsHtml(res){
  if(!res) return '';
  if(res.blocked === 'novolume') return '<p class="muted">Add this pool\u2019s volume to calculate doses.</p>';
  var h = '';
  (res.warnings || []).forEach(function(w){ h += '<div class="err" style="display:block">' + esc(w) + '</div>'; });
  if(res.lsiNow) h += '<p>Now: ' + lsiChipHtml(res.lsiNow) + '</p>';
  if(!res.doses.length && !(res.notes || []).length) h += '<p class="muted">Everything is already at its target — no doses needed.</p>';
  (res.doses || []).forEach(function(d){
    h += '<div class="stepitem"><span style="flex:1"><strong>' + esc(d.label) + '</strong> — ' + esc(d.productLabel) + ': <strong>' + esc(doseFmt(d.amount)) + ' ' + esc(d.unit) + '</strong>' +
      (d.bags ? ' (about ' + doseFmt(d.bags) + ' × 40-lb bags)' : '') +
      (d.staged ? ' total, added in stages' : '') +
      (d.note ? '<br><span class="muted">' + esc(d.note) + '</span>' : '') + '</span></div>';
  });
  (res.notes || []).forEach(function(n){ h += '<p class="muted">' + esc(n) + '</p>'; });
  if(res.predicted){
    var p = res.predicted;
    var bits = [];
    if(p.fc != null) bits.push('Chlorine ' + doseFmt(p.fc));
    if(p.ph != null) bits.push('pH ' + doseFmt(p.ph));
    if(p.ta != null) bits.push('Alkalinity ' + Math.round(p.ta));
    if(p.ch != null) bits.push('Hardness ' + Math.round(p.ch));
    if(p.cya != null) bits.push('Stabilizer ' + Math.round(p.cya));
    if(p.salt != null) bits.push('Salt ' + Math.round(p.salt));
    if(bits.length) h += '<p><strong>After these doses:</strong> ' + esc(bits.join(' · ')) + '</p>';
    if(res.lsiAfter) h += '<p>Predicted balance: ' + lsiChipHtml(res.lsiAfter) + '</p>';
  }
  if(res.noSwim) h += '<div class="err" style="display:block">Do not swim until the water is retested in range.</div>';
  return h;
}
function runDoseCalc(){
  var body = calcBody(); if(!body) return;
  rememberDoseProducts();
  var targets = { fc: num('ci-t-fc'), ph: num('ci-t-ph'), ta: num('ci-t-ta'), ch: num('ci-t-ch'), cya: num('ci-t-cya'), salt: num('ci-t-salt') };
  var res = computeDoses({ volume: body.volume_gallons, sanitizer: body.sanitizer_type,
    readings: currentCalcReadings(), targets: targets,
    products: { chlorine: $('ci-calc-chlorine').value, acid: $('ci-calc-acid').value } });
  doseCalc.result = res;
  $('ci-calc-results').innerHTML = doseResultsHtml(res);
  $('ci-calc-msg').textContent = '';
  var anyApply = (res.doses || []).some(function(d){ return d.logName && !d.staged && d.amount > 0; });
  $('btn-calc-apply').classList.toggle('hidden', !anyApply);
}
// One tap: the chosen amounts land in the Chemicals added fields
// (known chemicals in their own fields, the rest in the custom row
// or ci.extraChemicals — the same places fillChemicalFields reads),
// editable there, and saved by the normal Save details / Check Out
// flush. The calculator never saves anything by itself.
function applyDoseCalc(){
  var res = doseCalc.result; if(!res || !ci) return;
  rememberDoseProducts();
  var applied = [], staged = [];
  var setField = function(prefix, d){
    $(prefix + '-amt').value = doseFmt(d.amount);
    $(prefix + '-unit').value = d.unit;
  };
  (res.doses || []).forEach(function(d){
    if(!(d.amount > 0) || !d.logName) return;
    if(d.staged){ staged.push(d.label); return; }
    if(d.logName === 'Acid') setField('ci-chem-acid', d);
    else if(d.logName === 'Chlorine') setField('ci-chem-chlorine', d);
    else if(d.logName === 'Alkalinity increaser') setField('ci-chem-alk', d);
    else {
      var cn = $('ci-chem-custom-name').value.trim();
      if(!cn || cn === d.logName){
        $('ci-chem-custom-name').value = d.logName;
        $('ci-chem-custom-amt').value = doseFmt(d.amount);
        $('ci-chem-custom-unit').value = d.unit;
      } else {
        ci.extraChemicals = (ci.extraChemicals || []).filter(function(x){ return x.name !== d.logName; });
        ci.extraChemicals.push({ name: d.logName, amount: d.amount, unit: d.unit });
      }
    }
    applied.push(d.logName);
  });
  var msg = $('ci-calc-msg');
  if(msg) msg.textContent = applied.length
    ? 'Added to Chemicals added below: ' + applied.join(', ') + '. Check the amounts, then Save details or Check Out as usual.' + (staged.length ? ' (' + staged.join(', ') + ' not added — those are added in stages at the pool.)' : '')
    : 'Nothing to add.';
}

$('ci-calc-body').addEventListener('change', function(){ setCalcBody($('ci-calc-body').value); });
$('btn-calc-run').addEventListener('click', runDoseCalc);
$('btn-calc-apply').addEventListener('click', applyDoseCalc);
$('btn-calc-vol-save').addEventListener('click', function(){
  var body = calcBody(); if(!body) return;
  var g = num('ci-calc-volume');
  if(!(g > 0)){ showErr('ci-calc-volerr', 'Enter the pool\u2019s volume in gallons.'); return; }
  saveBodyDetails(body.id, { volume_gallons: Math.round(g) }).then(function(r){
    if(r && r.error){ showErr('ci-calc-volerr', 'Could not save the volume: ' + (r.error.message || 'try again.')); return; }
    body.volume_gallons = Math.round(g);
    showErr('ci-calc-volerr', '');
    setCalcBody(body.id);
  });
});
// Live LSI: recompute as readings are typed (display only).
['ci-ph', 'ci-ta', 'ci-th', 'ci-stab', 'ci-temp', 'ci-tds', 'ci-fc'].forEach(function(id){
  var el = $(id);
  if(el) el.addEventListener('input', function(){ if(ci && !$('ci-calc-main').classList.contains('hidden')) updateCalcLsi(); });
});

/* ---- Phase 29: body facts (volume / surface / sanitizer) ---- */
// Owner-only write, enforced here AND by the bow_write RLS policy
// (phase29.sql). Techs never reach a write: the UI hides the
// controls and this function refuses before any database call.
function saveBodyDetails(bodyId, patch){
  if(!me || me.role !== 'owner') return Promise.resolve({ error: { message: 'Only the business owner can change a pool\u2019s volume, surface or sanitizer type.' }, refused: true });
  return sb.from('bodies_of_water').update(patch).eq('id', bodyId);
}
var bodyEditId = null;
var BODY_SURFACES = [['plaster', 'Plaster'], ['vinyl', 'Vinyl'], ['fiberglass', 'Fiberglass'], ['pebble', 'Pebble'], ['other', 'Other']];
var BODY_SANITIZERS = [['chlorine', 'Chlorine'], ['salt', 'Salt (saltwater generator)']];
function bodyOptionLabel(list, v){
  for(var i = 0; i < list.length; i++) if(list[i][0] === v) return list[i][1];
  return v || '';
}
function bodyFactsText(b){
  var bits = [];
  bits.push(b.volume_gallons != null ? Number(b.volume_gallons).toLocaleString('en-US') + ' gal' : 'volume not set');
  if(b.surface_type) bits.push(bodyOptionLabel(BODY_SURFACES, b.surface_type));
  if(b.sanitizer_type) bits.push(bodyOptionLabel(BODY_SANITIZERS, b.sanitizer_type));
  return bits.join(' · ');
}
function bodySelectOptions(list, v){
  return '<option value="">Not set</option>' + list.map(function(o){
    return '<option value="' + o[0] + '"' + (o[0] === v ? ' selected' : '') + '>' + o[1] + '</option>';
  }).join('');
}

function saveDetailsOnline(visitId, details, photoBlobs, removedPhotos){
  removedPhotos = removedPhotos || details.removedPhotos || [];
  return sb.from('visits').update(details.fields).eq('id', visitId).then(function(r){
    if(r.error) throw r.error;
    return sb.from('visit_checklist').delete().eq('visit_id', visitId);
  }).then(function(r){
    if(r && r.error) throw r.error;
    var chain = Promise.resolve();
    details.checklist.forEach(function(item){
      chain = chain.then(function(){
        return sb.from('visit_checklist').insert({ business_id: me.business_id, visit_id: visitId, step_label: item.step_label, done: item.done })
          .then(function(rr){ if(rr.error) throw rr.error; });
      });
    });
    // Chemicals added: replace-on-save like the checklist. Skipped
    // entirely when the caller didn't supply them (legacy queue items
    // flushed through submitVisitOnline never reach this function, and
    // a details object without the key leaves existing rows alone).
    if(details.chemicals !== undefined){
      chain = chain.then(function(){
        return sb.from('visit_chemicals').delete().eq('visit_id', visitId)
          .then(function(rr){ if(rr.error) throw rr.error; });
      });
      (details.chemicals || []).forEach(function(c){
        chain = chain.then(function(){
          return sb.from('visit_chemicals').insert({ business_id: me.business_id, visit_id: visitId, chemical: c.name, amount: c.amount, unit: c.unit })
            .then(function(rr){ if(rr.error) throw rr.error; });
        });
      });
    }
    // Phase 21: photos the tech removed in the visit view are deleted
    // (row + file) as part of the same save, so what is shown is what
    // stays saved.
    removedPhotos.forEach(function(row){
      chain = chain.then(function(){
        return sb.from('visit_photos').delete().eq('id', row.id)
          .then(function(rr){ if(rr && rr.error) throw rr.error; });
      }).then(function(){
        return sb.storage.from('visit-photos').remove([row.storage_path]);
      }).then(function(){ /* a missing file must not fail the save */ });
    });
    photoBlobs.forEach(function(blob, i){
      chain = chain.then(function(){
        var path = me.business_id + '/' + visitId + '/' + Date.now() + '-' + i + '.jpg';
        return sb.storage.from('visit-photos').upload(path, blob, { contentType: 'image/jpeg' })
          .then(function(rr){
            if(rr.error) throw rr.error;
            return sb.from('visit_photos').insert({ business_id: me.business_id, visit_id: visitId, storage_path: path });
          }).then(function(rr){ if(rr && rr.error) throw rr.error; });
      });
    });
    return chain;
  });
}

// Used only to flush legacy queue items written by the pre-one-tap version
// (a whole visit saved in one go).
function submitVisitOnline(payload, photoBlobs){
  return sb.from('visits').insert(payload.visit).select().single().then(function(v){
    if(v.error) throw v.error;
    var visitId = v.data.id;
    var chain = Promise.resolve();
    payload.checklist.forEach(function(item){
      chain = chain.then(function(){
        return sb.from('visit_checklist').insert({ business_id: me.business_id, visit_id: visitId, step_label: item.step_label, done: item.done })
          .then(function(r){ if(r.error) throw r.error; });
      });
    });
    photoBlobs.forEach(function(blob, i){
      chain = chain.then(function(){
        var path = me.business_id + '/' + visitId + '/' + Date.now() + '-' + i + '.jpg';
        return sb.storage.from('visit-photos').upload(path, blob, { contentType: 'image/jpeg' })
          .then(function(r){
            if(r.error) throw r.error;
            return sb.from('visit_photos').insert({ business_id: me.business_id, visit_id: visitId, storage_path: path });
          }).then(function(r){ if(r && r.error) throw r.error; });
      });
    });
    return chain.then(function(){ return visitId; });
  });
}

$('btn-save-details').addEventListener('click', function(){
  if(!ci || !ci.visitId) return;
  showErr('ci-err',''); showOk('ci-ok','');
  var visitId = ci.visitId;
  var btn = $('btn-save-details');
  var restore = guardBtn(btn);
  flushVisitDetails(visitId).then(function(how){
    if(restore) restore();
    showOk('ci-ok', how === 'queued' ? 'Saved on this phone — will sync when you have signal.' : 'Details saved.');
  }).catch(function(){
    if(restore) restore();
    showErr('ci-err','Could not save these details — they are still on this screen. Check your signal and tap Save details again.');
  });
});
function queueDetails(visitId, details, photoBlobs, removedPhotos){
  return Promise.all(photoBlobs.map(blobToDataURL)).then(function(urls){
    return queueAdd({ type: 'details', visitId: visitId, fields: details.fields, checklist: details.checklist, chemicals: details.chemicals || [], photoDataUrls: urls, removedPhotos: (removedPhotos || details.removedPhotos || []).map(function(r){ return { id: r.id, storage_path: r.storage_path }; }), queuedAt: Date.now() });
  }).then(updateQueueBar);
}
// Phase 21: one shared flush for the visit view's current details.
// Used by Save Details AND by Check Out (which must never close a
// visit over unsaved form data). Resolves 'online' or 'queued';
// REJECTS only when both the live save and the on-phone queue fail,
// so the caller can warn instead of silently losing the details.
function flushVisitDetails(visitId){
  var details = collectDetails();
  var blobs = ci ? ci.photos.slice() : [];
  var removed = ci ? ci.removedPhotos.slice() : [];
  var after = function(){
    if(ci && ci.visitId === visitId){
      ci.photos = []; ci.removedPhotos = [];
      var f = $('ci-photos'); if(f) f.value = '';
      Array.prototype.forEach.call(document.querySelectorAll('.ci-new-photo'), function(el){ el.remove(); });
      if(navigator.onLine) loadSavedPhotos(visitId);
    }
  };
  if(navigator.onLine){
    return saveDetailsOnline(visitId, details, blobs, removed).then(function(){
      after(); return 'online';
    }, function(){
      return queueDetails(visitId, details, blobs, removed).then(function(){ after(); return 'queued'; });
    });
  }
  return queueDetails(visitId, details, blobs, removed).then(function(){ after(); return 'queued'; });
}
// Flush only when the check-in view is open (or holds unsaved edits)
// for exactly this visit — route-card check-out uses this so a visit
// being edited in the check-in view is never closed over its edits.
function flushCiDetailsIfOpen(visitId){
  if(ci && ci.visitId && ci.visitId === visitId) return flushVisitDetails(visitId);
  return Promise.resolve('none');
}
$('btn-checkout').addEventListener('click', function(){
  if(!ci || !ci.visitId) return;
  var cust = ci.customer;
  var info = { visitId: ci.visitId, startedAt: ci.startedAt.toISOString() };
  var btn = $('btn-checkout');
  btn.disabled = true; btn.textContent = 'Checking out…';
  // Phase 21: flush the details shown in this view FIRST — Check Out
  // must never silently discard unsaved chemistry / checklist /
  // chemicals / photos / notes. If the flush cannot even queue, warn
  // and stay here instead of closing the visit over the data.
  flushVisitDetails(info.visitId).then(function(){
    return doCheckoutFor(cust, info);
  }).then(function(){
    ci = null;
    showTab('route');
  }).catch(function(){
    btn.disabled = false; btn.textContent = 'Check Out';
    showErr('ci-err','Could not check out — your details are still on this screen. Check your signal and tap Check Out again.');
  });
});
function updateQueueBar(){
  queueAll().then(function(items){
    var bar = $('queuebar');
    if(items.length){
      bar.style.display = 'block';
      bar.textContent = items.length + ' visit(s) saved on this phone, waiting to sync. They send automatically when you have signal.';
    } else bar.style.display = 'none';
  }).catch(function(){});
}
function flushQueue(){
  if(!navigator.onLine || !me) return;
  queueAll().then(function(items){
    var chain = Promise.resolve();
    items.forEach(function(item){
      chain = chain.then(function(){
        var op;
        if(item.type === 'checkin'){
          op = sb.from('visits').upsert(item.visit).then(function(r){
            if(r.error) throw r.error;
            notifyVisitEmail(item.visit.id, 'checkin');
            notifyVisitSms(item.visit.id, 'checkin');
          });
        } else if(item.type === 'details'){
          op = Promise.all((item.photoDataUrls || []).map(dataURLToBlob)).then(function(blobs){
            return saveDetailsOnline(item.visitId, { fields: item.fields, checklist: item.checklist, chemicals: item.chemicals || [] }, blobs, item.removedPhotos || []);
          });
        } else if(item.type === 'checkout'){
          op = sb.from('visits').update(item.patch).eq('id', item.visitId).then(function(r){
            if(r.error) throw r.error;
            clearLocalOpen(item.customerId, item.visitId);
            notifyVisitEmail(item.visitId, 'checkout');
            notifyVisitSms(item.visitId, 'checkout');
          });
        } else if(item.type === 'enroute'){
          // Fire-and-forget like the online path — notifyEnroute
          // swallows its own failures, and the backend's per-day
          // guard makes a duplicate flush harmless.
          op = Promise.resolve().then(function(){ notifyEnroute(item.customerId); notifyEnrouteSms(item.customerId); });
        } else {
          // Legacy queue item (pre one-tap): a whole visit saved in one go.
          op = Promise.all((item.photoDataUrls || []).map(dataURLToBlob)).then(function(blobs){
            return submitVisitOnline({ visit: item.visit, checklist: item.checklist }, blobs);
          });
        }
        return op.then(function(){ return queueRemove(item.qid); })
          .catch(function(){ /* leave in queue for next time */ });
      });
    });
    return chain;
  }).then(function(){ updateQueueBar(); if(me) renderRoute(); });
}
window.addEventListener('online', flushQueue);

/* ---------------- customers ---------------- */
/* ---------------- Phase 14: directory + unified customer status -------
   The Customers tab is retired: Today's Stops, the Map, and the
   customer directory all live in the Routes tab. renderDirectory()
   replaces the old renderCustomers(): it sets up the customer form
   (moved into the Routes view, below the directory), renders the
   directory, and runs the same end-of-render hooks the Customers
   view used to run — the Phase 9 probe sweep and the Phase 10
   notifications rebuild — so both still fire at sign-in (enterApp
   reaches here through renderRoute) and on every Routes render. */
var STATUS_HEX = { red: '#c0392b', amber: '#b7791f', green: '#1e7d46', grey: '#7a8a91', blue: '#2f6db3', yellow: '#d9a400' };
/* ---------------- Phase 24: colorblind status colors ----------------
   A personal DISPLAY preference (Settings → Display, both roles):
   'standard' keeps the palette above with no symbols; 'colorblind'
   swaps in the Okabe-Ito colorblind-safe palette AND gives every
   status a symbol, so status never rides on color alone. Stored on
   the device only (localStorage cf_color_mode) — it changes nothing
   permanent and nobody else's view. statusStyle() is the ONE place
   status → {hex, symbol, dark} is decided; every surface (Routes
   stop rows, directory rows/chips, map pins/popups) renders through
   it (statusDotHtml / statusChipText / placePin). */
var colorMode = 'standard';
try { if(localStorage.getItem('cf_color_mode') === 'colorblind') colorMode = 'colorblind'; } catch(e){}
var CB_STATUS = {
  overdue:     { hex: '#D55E00', symbol: '!', dark: false },
  due:         { hex: '#E69F00', symbol: '●', dark: false },
  done:        { hex: '#009E73', symbol: '✓', dark: false },
  ontrack:     { hex: '#009E73', symbol: '✓', dark: false },
  early:       { hex: '#F0E442', symbol: '◐', dark: true },
  unscheduled: { hex: '#999999', symbol: '–', dark: false },
  ended:       { hex: '#999999', symbol: '–', dark: false },
  scheduled:   { hex: '#0072B2', symbol: '▸', dark: false }
};
var CB_BY_COLOR = {
  red: CB_STATUS.overdue, amber: CB_STATUS.due, green: CB_STATUS.ontrack,
  yellow: CB_STATUS.early, grey: CB_STATUS.unscheduled, blue: CB_STATUS.scheduled
};
function statusStyle(st){
  if(colorMode === 'colorblind'){
    var cb = (st && CB_STATUS[st.key]) || (st && CB_BY_COLOR[st.color]) || CB_STATUS.unscheduled;
    return { hex: cb.hex, symbol: cb.symbol, dark: !!cb.dark };
  }
  return { hex: (st && STATUS_HEX[st.color]) || STATUS_HEX.grey, symbol: '', dark: false };
}
function statusDotHtml(st){
  var s = statusStyle(st);
  if(!s.symbol) return '<span class="statusdot" style="background:' + s.hex + '"></span>';
  return '<span class="statusdot cb-dot' + (s.dark ? ' cb-dark' : '') + '" style="background:' + s.hex + '">' + esc(s.symbol) + '</span>';
}
function statusChipText(st){
  var s = statusStyle(st);
  return (s.symbol ? s.symbol + ' ' : '') + (st ? st.label : '');
}
function setColorMode(mode){
  colorMode = mode === 'colorblind' ? 'colorblind' : 'standard';
  try { localStorage.setItem('cf_color_mode', colorMode); } catch(e){}
  applyColorMode();
  // Re-render the current view's statuses/pins in the new mode.
  if(me && typeof renderRoute === 'function' && !$('tab-route').classList.contains('hidden')) renderRoute();
  else if(me && typeof renderDirectory === 'function') renderDirectory();
}
function applyColorMode(){
  if(document.body) document.body.classList.toggle('cb-mode', colorMode === 'colorblind');
  var sel = $('display-color-mode');
  if(sel) sel.value = colorMode;
  renderMapLegend();
}
// The Routes map legend renders through statusStyle like every
// other surface, so it tracks the active palette (and gains the
// Phase 24 "can service early" entry the yellow pins need).
function renderMapLegend(){
  var el = $('map-legend');
  if(!el) return;
  var items = [
    { key: 'overdue', color: 'red', label: 'Overdue' },
    { key: 'due', color: 'amber', label: 'Due today' },
    { key: 'early', color: 'yellow', label: 'Can service early' },
    { key: 'ontrack', color: 'green', label: 'Serviced / on track' },
    { key: 'unscheduled', color: 'grey', label: 'No service day' }
  ];
  el.innerHTML = items.map(function(it){
    var s = statusStyle(it);
    return '<span><i style="background:' + s.hex + '"></i>' + (s.symbol ? esc(s.symbol) + ' ' : '') + esc(it.label) + '</span>';
  }).join('');
}
var dirRows = []; // latest buildDirectoryRows output; the directory search filters this

// One status language for every surface (Routes stop rows, the
// directory, map pins), built on the Phase 10 rule (serviceItemFor):
// a completed visit has finished_at set and is bucketed by the
// local date of started_at, covering the window [D, D+6] around the
// most recent scheduled day D. Pure — exercised in Node.
function customerStatus(c, completedKeys, now){
  now = now || new Date();
  var keys = completedKeys || [];
  var start = new Date(now); start.setHours(0, 0, 0, 0);
  if(keys.indexOf(dateKeyOf(start)) >= 0) return { key: 'done', color: 'green', label: 'Serviced today' };
  // Phase 17: a planned pool outside its timeframe gets its own
  // states instead of falling through to the weekly labels.
  if(hasServicePlan(c)){
    var pinfo = serviceDueInfo(c, now);
    if(pinfo.state === 'before'){
      var first = pinfo.nextDue || (c.service_start ? parseDateOnly(c.service_start) : null);
      return { key: 'scheduled', color: 'blue', label: 'Starts ' + (first ? fmtServiceDate(dateKeyOf(first)) : '') };
    }
    if(pinfo.state === 'ended') return { key: 'ended', color: 'grey', label: 'Service ended' };
  }
  var it = serviceItemFor(c, keys, now);
  if(it && it.kind === 'overdue'){
    var days = Math.round((start.getTime() - it.time) / 86400000);
    return { key: 'overdue', color: 'red', label: 'Overdue · ' + days + (days === 1 ? ' day' : ' days') };
  }
  if(it && it.kind === 'due') return { key: 'due', color: 'amber', label: 'Due today' };
  if(WEEKDAY_NAMES.indexOf(c.service_day || '') >= 0) return { key: 'ontrack', color: 'green', label: 'Due ' + c.service_day };
  return { key: 'unscheduled', color: 'grey', label: 'No service day' };
}
// Days from today's weekday to the customer's next scheduled day
// (0 = today), or null when there is no usable service_day.
function nextDueInDays(c, now){
  var idx = WEEKDAY_NAMES.indexOf(c.service_day || '');
  if(idx < 0) return null;
  return (idx - (now || new Date()).getDay() + 7) % 7;
}
/* ---------------- Phase 24: "can service early" (yellow) + sorting ----
   The yellow tier is DISPLAY-ONLY: a pool that is not due today but
   whose next occurrence lands in 1–2 days can reasonably be serviced
   early, so lists/pins show it yellow ("Due <Weekday> — can service
   early") and sort it above the rest of the on-track pools. It is
   computed here, at the status-for-display layer — customerStatus,
   serviceItemFor and every due/overdue/notification/coverage
   consumer keep their original semantics untouched. */
// Pure: an on-track status becomes the early status only when the
// next occurrence is 1–2 days out and the pool has not already been
// serviced for that upcoming occurrence.
function earlyStatus(st, daysUntil, serviced, weekdayName){
  if(!st || st.key !== 'ontrack' || serviced) return null;
  if(daysUntil == null || daysUntil < 1 || daysUntil > 2) return null;
  return { key: 'early', color: 'yellow', label: 'Due ' + (weekdayName || '') + ' — can service early' };
}
// True when a completed-visit key falls inside [due, due+6] for the
// occurrence starting at dueDate.
function servicedInWindow(completedKeys, dueDate){
  if(!dueDate) return false;
  var dk = dateKeyOf(dueDate), ek = dateKeyOf(addDaysTo(dueDate, 6));
  return (completedKeys || []).some(function(k){ return k >= dk && k <= ek; });
}
// The status the lists/pins DISPLAY for a customer: customerStatus,
// upgraded to the yellow early status when it qualifies. Planned
// pools use their frequency-aware next occurrence (serviceDueInfo),
// never a raw weekday.
function displayStatus(c, completedKeys, now){
  var st = customerStatus(c, completedKeys, now);
  if(st.key !== 'ontrack') return st;
  var info = serviceDueInfo(c, now || new Date());
  if(!info.nextDue) return st;
  var start = dayStartOf(now || new Date());
  var days = Math.round((dayStartOf(info.nextDue).getTime() - start.getTime()) / 86400000);
  var e = earlyStatus(st, days, servicedInWindow(completedKeys, info.nextDue), WEEKDAY_NAMES[info.nextDue.getDay()]);
  return e || st;
}
// The latest completion time (ms) inside the customer's CURRENT
// window [currentDue, currentDue+6], or null when the pool has not
// been serviced in this window. times = [{key, finishedAt}] for the
// customer (see completedVisitTimes). Falls back to key coverage
// (completedAt stays null) when no times are available.
function servicedAtFor(c, completedKeys, times, now){
  var info = serviceDueInfo(c, now || new Date());
  if(!info.currentDue || info.state !== 'active') return null;
  if(!servicedInWindow(completedKeys, info.currentDue)) return null;
  var dk = dateKeyOf(info.currentDue), ek = dateKeyOf(addDaysTo(info.currentDue, 6));
  var best = null;
  (times || []).forEach(function(t){
    if(t.key >= dk && t.key <= ek && t.finishedAt != null && (best == null || t.finishedAt > best)) best = t.finishedAt;
  });
  return { completedAt: best };
}
// Sort tiers for the tech-facing lists: 0 overdue, 1 due today,
// 2 can-service-early (yellow), 3 everything else, 4 serviced in the
// current window (sinks to the bottom, green).
function serviceTierFor(st, serviced){
  if(st && st.key === 'overdue') return 0;
  if(st && st.key === 'due') return 1;
  // Early beats serviced: a yellow pool WAS serviced for its last
  // occurrence (that is what makes it a candidate), but its display
  // status has left green — it is actionable again, not bottom-block.
  if(st && st.key === 'early') return 2;
  if(serviced || (st && st.key === 'done')) return 4;
  return 3;
}
// Pure shared ordering (exercised in Node) for directory rows and
// today's stops. Rows carry {tier, daysOverdue, nextIn, completedAt,
// name, idx}: tiers ascend; overdue by most-overdue first; the
// serviced block reads in completion order (first completed first,
// most recently completed LAST); other tiers by next-due soonest;
// idx (original order) breaks remaining ties, then name.
function sortServiceRows(rows){
  return (rows || []).slice().sort(function(a, b){
    if(a.tier !== b.tier) return a.tier - b.tier;
    if(a.tier === 0 && (a.daysOverdue || 0) !== (b.daysOverdue || 0)) return (b.daysOverdue || 0) - (a.daysOverdue || 0);
    if(a.tier === 4){
      var av = a.completedAt == null ? -Infinity : a.completedAt;
      var bv = b.completedAt == null ? -Infinity : b.completedAt;
      if(av !== bv) return av - bv;
    }
    if(a.tier !== 0 && a.tier !== 4 && (a.nextIn == null ? 99 : a.nextIn) !== (b.nextIn == null ? 99 : b.nextIn)) return (a.nextIn == null ? 99 : a.nextIn) - (b.nextIn == null ? 99 : b.nextIn);
    if(a.idx != null && b.idx != null && a.idx !== b.idx) return a.idx - b.idx;
    return String(a.name || '').localeCompare(String(b.name || ''));
  });
}
/* ---------------- Phase 30: route optimization ----------------
   Drive-order optimization for today's stops (Carter, 2026-12-04).
   Pure functions (exercised in Node). Distances are straight-line
   haversine — an estimate, labeled as such in the UI; no routing
   API is involved.
   Start-point rule: when the caller passes a startPoint (the map's
   live location fix, mapState.myPos), the path starts there and
   2-opt may move any stop. With NO startPoint the path is seeded
   from the FIRST stop in the order handed in (the current tier
   order): nearest-neighbor grows from that stop and 2-opt never
   moves it out of first place, so the day still begins with the
   stop the list already led with.
   Stops without coordinates are never dropped: when the optimized
   order wins, they follow the geocoded stops in their incoming
   relative order. When it does not beat the incoming order, the
   incoming order is returned untouched (never make it worse).
   The optimizer is only ever handed the UNSERVICED working set —
   serviced stops are pinned by the caller (optimizeTodaysStops)
   and never reach these functions. */
var ROUTE_MI_PER_KM = 0.621371;
function routeStopPt(s){
  if(!s || s.lat == null || s.lng == null) return null;
  var lat = Number(s.lat), lng = Number(s.lng);
  if(!isFinite(lat) || !isFinite(lng)) return null;
  return { lat: lat, lng: lng };
}
// Total straight-line miles along startPoint (optional) -> stops,
// counting only stops that have coordinates.
function routePathMiles(stops, startPoint){
  var pts = [];
  if(startPoint) pts.push(startPoint);
  (stops || []).forEach(function(s){ var p = routeStopPt(s); if(p) pts.push(p); });
  var km = 0;
  for(var i = 1; i < pts.length; i++) km += haversineKm(pts[i - 1], pts[i]);
  return km * ROUTE_MI_PER_KM;
}
// Nearest-neighbor construction. Deterministic: distance ties keep
// the earliest stop in the incoming order (strict < scan).
function nearestNeighborOrder(geo, startPoint){
  var remaining = geo.slice();
  var out = [];
  var cur;
  if(startPoint){
    cur = startPoint;
  } else {
    var seed = remaining.shift();
    out.push(seed);
    cur = routeStopPt(seed);
  }
  while(remaining.length){
    var bestI = 0, bestD = Infinity;
    for(var i = 0; i < remaining.length; i++){
      var d = haversineKm(cur, routeStopPt(remaining[i]));
      if(d < bestD){ bestD = d; bestI = i; }
    }
    cur = routeStopPt(remaining[bestI]);
    out.push(remaining.splice(bestI, 1)[0]);
  }
  return out;
}
// 2-opt improvement on an OPEN path (no return leg). First-
// improvement with a full rescan after each accepted reversal —
// deterministic. Without a startPoint, index 0 (the seed stop)
// never moves; with one, every position is in play because the
// start leg is priced into routePathMiles.
function twoOptImprove(order, startPoint){
  var best = order.slice();
  var bestMiles = routePathMiles(best, startPoint);
  var minI = startPoint ? 0 : 1;
  var improved = true, guard = 0;
  while(improved && guard++ < 100){
    improved = false;
    for(var i = minI; i < best.length - 1 && !improved; i++){
      for(var j = i + 1; j < best.length; j++){
        var cand = best.slice(0, i).concat(best.slice(i, j + 1).reverse(), best.slice(j + 1));
        var m = routePathMiles(cand, startPoint);
        if(m < bestMiles - 1e-9){ best = cand; bestMiles = m; improved = true; break; }
      }
    }
  }
  return best;
}
// The optimizer. stops: the unserviced working set in its current
// (tier) order, each {lat, lng} with nulls allowed. Returns
// {stops, miles, baselineMiles, improved}: on a win, the geocoded
// stops in drive order followed by the coordinate-less stops in
// their incoming relative order; otherwise the incoming stops
// untouched and improved=false.
function optimizeRouteOrder(stops, startPoint){
  var list = (stops || []).slice();
  var geo = [], plain = [];
  list.forEach(function(s){ (routeStopPt(s) ? geo : plain).push(s); });
  var baseline = routePathMiles(geo, startPoint);
  if(geo.length < 2) return { stops: list, miles: baseline, baselineMiles: baseline, improved: false };
  var opt = twoOptImprove(nearestNeighborOrder(geo, startPoint), startPoint);
  var miles = routePathMiles(opt, startPoint);
  if(!(miles < baseline - 1e-9)) return { stops: list, miles: baseline, baselineMiles: baseline, improved: false };
  return { stops: opt.concat(plain), miles: miles, baselineMiles: baseline, improved: true };
}
// drawRoute-side wrapper (NOT pure: reads the geocode cache and
// the map's live position). Partitions the tier-sorted rows into
// the checked-in stop (pinned first — the tech is standing there;
// it never moves), the unserviced working set (optimized), and
// the serviced tier (pinned last, in completion order, NEVER
// reordered — Phases 24/27). Coordinates come from the same
// geocode cache the map pins use, keyed by exact address text.
// Memoized on the stop set + coords + start bucket (Phase 21's
// double-render lesson): repeat renders with the same inputs
// reuse the computed order instead of recomputing.
var routeOptMemo = { key: null, orderIds: null, miles: 0, improved: false };
function optimizeTodaysStops(rows){
  var openRows = [], workRows = [], doneRows = [];
  (rows || []).forEach(function(r){
    if(r.done) doneRows.push(r);
    else if(r.openInfo) openRows.push(r);
    else workRows.push(r);
  });
  if(workRows.length < 2) return { rows: rows, miles: null, improved: false };
  var cache = geoCache();
  var stops = workRows.map(function(r){
    var addr = (r.c.address || '').trim();
    var hit = addr ? cache[addr] : null;
    var pt = hit && hit.lat != null ? hit : null;
    return { row: r, lat: pt ? pt.lat : null, lng: pt ? pt.lng : null };
  });
  var startPoint = (typeof mapState !== 'undefined' && mapState && mapState.myPos)
    ? { lat: mapState.myPos.lat, lng: mapState.myPos.lng } : null;
  var key = JSON.stringify({
    o: openRows.map(function(r){ return r.c.id; }),
    w: stops.map(function(s){ return [s.row.c.id, s.lat, s.lng]; }),
    d: doneRows.map(function(r){ return r.c.id; }),
    sp: startPoint ? [Math.round(startPoint.lat * 1000) / 1000, Math.round(startPoint.lng * 1000) / 1000] : null
  });
  var orderIds, miles, improved;
  if(routeOptMemo.key === key){
    orderIds = routeOptMemo.orderIds; miles = routeOptMemo.miles; improved = routeOptMemo.improved;
  } else {
    var res = optimizeRouteOrder(stops, startPoint);
    orderIds = res.stops.map(function(s){ return s.row.c.id; });
    miles = res.miles; improved = res.improved;
    routeOptMemo = { key: key, orderIds: orderIds, miles: miles, improved: improved };
  }
  if(!improved) return { rows: rows, miles: miles, improved: false };
  var byId = {};
  workRows.forEach(function(r){ byId[r.c.id] = r; });
  var orderedWork = orderIds.map(function(id){ return byId[id]; }).filter(Boolean);
  // Safety net: a stop must never vanish — any mismatch falls
  // back to the incoming order untouched.
  if(orderedWork.length !== workRows.length) return { rows: rows, miles: miles, improved: false };
  return { rows: openRows.concat(orderedWork, doneRows), miles: miles, improved: true };
}
/* ---------------- Phase 32: manual route rearrange ----------------
   Carter (2026-12-04): "Tech must be able to rearrange their
   route. And keep it that way." A tech (or the owner viewing that
   tech's route) reorders the UNSERVICED working set with arrows
   or by dragging; the order is saved server-side in route_orders
   per (business, membership, weekday) and stands week to week.
   A saved manual order wins completely: the Phase 30 optimizer
   never runs on top of it, re-renders never re-sort it away, and
   only an explicit "Reset to optimized" clears it.
   The status system is untouched: rows are the SAME objects with
   their tiers/colors/symbols; the checked-in stop stays pinned
   first and serviced stops stay at the bottom in completion
   order (last completed last) — the manual order governs the
   sequence WITHIN the working set only. A stop that joins the
   route and is not in the saved order appends at the END of the
   working set; a stop that left drops out silently. */
var routeOrderState = { membershipId: null, weekday: null, ids: null };
var routeViewCtx = null;    // what drawRoute last put on screen
var lastRoutePayload = null;
var lastRouteRows = null;       // Phase 54: drawRoute's displayed rows (see drawRoute)
var lastRouteViewTechId = null; // Phase 54: whose route lastRouteRows shows
// Where the manual ids for this render come from: the payload
// (loaded fresh in finishRenderRoute, or restored from the
// route cache — both carry manualOrderIds), falling back to the
// in-session state for payloads that predate Phase 32.
function resolveManualOrderIds(payload, membershipId, weekday){
  if(payload && payload.manualOrderIds !== undefined) return payload.manualOrderIds;
  if(routeOrderState.membershipId === membershipId && routeOrderState.weekday === weekday) return routeOrderState.ids;
  return null;
}
// Pure: apply a saved manual order to tier-sorted rows. Returns
// null when there is no saved order (empty list included — an
// empty save carries no arrangement). Otherwise returns
// {rows, workingIds}: checked-in first, working set in saved
// order with unlisted stops appended at the end in their
// incoming relative order, serviced block last untouched.
function applyManualRouteOrder(rows, savedIds){
  if(!savedIds || !savedIds.length) return null;
  var open = [], work = [], done = [];
  (rows || []).forEach(function(r){
    if(r.done) done.push(r);
    else if(r.openInfo) open.push(r);
    else work.push(r);
  });
  var byId = {};
  work.forEach(function(r){ byId[r.c.id] = r; });
  var used = {}, ordered = [];
  savedIds.forEach(function(id){
    if(byId[id] && !used[id]){ used[id] = true; ordered.push(byId[id]); }
  });
  work.forEach(function(r){
    if(!used[r.c.id]){ used[r.c.id] = true; ordered.push(r); }
  });
  return { rows: open.concat(ordered, done), workingIds: ordered.map(function(r){ return r.c.id; }) };
}
// Pure: one arrow move — swap a stop with its neighbor. Boundary
// and unknown ids return the list unchanged.
function moveRouteStopId(ids, customerId, dir){
  var list = (ids || []).slice();
  var i = list.indexOf(customerId);
  if(i < 0) return list;
  var j = dir === 'up' ? i - 1 : i + 1;
  if(j < 0 || j >= list.length) return list;
  var t = list[i]; list[i] = list[j]; list[j] = t;
  return list;
}
// Pure: drag placement — remove a stop and re-insert it at
// targetIndex (clamped), shifting the others.
function placeRouteStopId(ids, customerId, targetIndex){
  var list = (ids || []).slice();
  var i = list.indexOf(customerId);
  if(i < 0) return list;
  list.splice(i, 1);
  var t = Math.max(0, Math.min(targetIndex, list.length));
  list.splice(t, 0, customerId);
  return list;
}
// Straight-line miles for the working set in its CURRENT order
// (same basis as the Phase 30 line: geocoded working stops only,
// live fix as the start when there is one). Null when no working
// stop has coordinates — the line then just omits the mileage.
function routeWorkingMiles(rows){
  var cache = geoCache();
  var stops = [];
  (rows || []).forEach(function(r){
    if(r.done || r.openInfo) return;
    var addr = (r.c.address || '').trim();
    var hit = addr ? cache[addr] : null;
    stops.push({ lat: hit && hit.lat != null ? hit.lat : null, lng: hit && hit.lng != null ? hit.lng : null });
  });
  if(!stops.some(function(s){ return !!routeStopPt(s); })) return null;
  var startPoint = (typeof mapState !== 'undefined' && mapState && mapState.myPos)
    ? { lat: mapState.myPos.lat, lng: mapState.myPos.lng } : null;
  return routePathMiles(stops, startPoint);
}
function moveRouteStop(customerId, dir){
  var ctx = routeViewCtx;
  if(!ctx || !ctx.workingIds) return;
  var next = moveRouteStopId(ctx.workingIds, customerId, dir);
  if(next.join('') === ctx.workingIds.join('')) return;
  saveRouteOrder(next);
}
// Save the order for the VIEWED tech (routeViewCtx.membershipId):
// when the owner rearranges a tech's route, they are editing that
// tech's saved order — same row, same table. The screen updates
// optimistically from the in-session state; a failed write is
// surfaced, never silent.
function saveRouteOrder(ids){
  var ctx = routeViewCtx;
  if(!ctx || !ctx.membershipId) return;
  routeOrderState = { membershipId: ctx.membershipId, weekday: ctx.weekday, ids: ids.slice() };
  if(lastRoutePayload) lastRoutePayload.manualOrderIds = ids.slice();
  ctx.workingIds = ids.slice();
  ctx.manualActive = true;
  if(lastRoutePayload) drawRoute(lastRoutePayload);
  sb.from('route_orders').upsert({
    business_id: me.business_id, membership_id: ctx.membershipId, weekday: ctx.weekday,
    ordered_customer_ids: ids, updated_at: new Date().toISOString()
  }, { onConflict: 'business_id,membership_id,weekday' }).then(function(r){
    if(r && r.error) showErr('route-err', 'Could not save the route order — it is kept on this screen, but may not stick. ' + (r.error.message || ''));
  });
}
// "Reset to optimized": delete the saved row and re-render — the
// Phase 30 optimizer (or plain tier order) takes over again.
function resetRouteOrder(){
  var ctx = routeViewCtx;
  if(!ctx || !ctx.membershipId) return;
  routeOrderState = { membershipId: ctx.membershipId, weekday: ctx.weekday, ids: null };
  if(lastRoutePayload) lastRoutePayload.manualOrderIds = null;
  ctx.manualActive = false;
  if(lastRoutePayload) drawRoute(lastRoutePayload);
  sb.from('route_orders').delete()
    .eq('business_id', me.business_id).eq('membership_id', ctx.membershipId).eq('weekday', ctx.weekday)
    .then(function(r){
      if(r && r.error) showErr('route-err', 'Could not clear the saved route order. ' + (r.error.message || ''));
    });
}
/* Drag (pointer events, so it works with touch): pressing the
   handle lifts the card; moving the finger slides it (siblings
   stay put); releasing commits the drop position computed from
   the other cards' midpoints — the same placeRouteStopId the
   harness exercises. A plain tap on the handle does nothing. */
var routeDrag = null;
function startRouteDrag(ev, handle){
  if(ev.button != null && ev.button > 0) return;
  var card = handle.closest ? handle.closest('.stopcard') : null;
  if(!card || !routeViewCtx) return;
  ev.preventDefault();
  ev.stopPropagation();
  var cards = Array.prototype.slice.call($('route-list').querySelectorAll('.stopcard[data-work="1"]'));
  var idx = cards.indexOf(card);
  if(idx < 0) return;
  routeDrag = {
    id: handle.getAttribute('data-drag'), card: card, index: idx,
    startY: ev.clientY, target: idx,
    rects: cards.map(function(c){ var r = c.getBoundingClientRect(); return { top: r.top, height: r.height }; })
  };
  card.classList.add('dragging');
  try { handle.setPointerCapture(ev.pointerId); } catch(e){}
  handle.addEventListener('pointermove', onRouteDragMove);
  handle.addEventListener('pointerup', onRouteDragEnd);
  handle.addEventListener('pointercancel', onRouteDragEnd);
}
function onRouteDragMove(ev){
  if(!routeDrag) return;
  ev.preventDefault();
  var dy = ev.clientY - routeDrag.startY;
  routeDrag.card.style.transform = 'translateY(' + dy + 'px)';
  // Drop position: how many OTHER working cards' midpoints the
  // pointer has passed.
  var y = ev.clientY, target = 0;
  routeDrag.rects.forEach(function(r, i){
    if(i === routeDrag.index) return;
    if(y > r.top + r.height / 2) target++;
  });
  routeDrag.target = target;
}
function onRouteDragEnd(ev){
  var handle = ev.currentTarget;
  handle.removeEventListener('pointermove', onRouteDragMove);
  handle.removeEventListener('pointerup', onRouteDragEnd);
  handle.removeEventListener('pointercancel', onRouteDragEnd);
  if(!routeDrag) return;
  var drag = routeDrag;
  routeDrag = null;
  drag.card.classList.remove('dragging');
  drag.card.style.transform = '';
  if(drag.target === drag.index || !routeViewCtx) return;
  var next = placeRouteStopId(routeViewCtx.workingIds, drag.id, drag.target);
  if(next.join('') !== routeViewCtx.workingIds.join('')) saveRouteOrder(next);
}
// Pure directory ordering (exercised in Node), Phase 24 tiers:
// overdue first (most days overdue first), then due today, then
// can-service-early, then the rest by next due (soonest first), and
// pools serviced in their current window at the BOTTOM in
// completion order. timesByCust (optional) maps customer id ->
// [{key, finishedAt}] and supplies the completion times.
function buildDirectoryRows(list, keysByCust, now, timesByCust){
  now = now || new Date();
  var start = new Date(now); start.setHours(0, 0, 0, 0);
  var rows = (list || []).map(function(c, i){
    var keys = (keysByCust || {})[c.id] || [];
    var st = displayStatus(c, keys, now);
    var daysOverdue = 0;
    if(st.key === 'overdue'){
      var it = serviceItemFor(c, keys, now);
      if(it) daysOverdue = Math.round((start.getTime() - it.time) / 86400000);
    }
    // Next occurrence (frequency-aware) drives the within-tier
    // order; fall back to the plain weekday distance.
    var info = serviceDueInfo(c, now);
    var nextIn = null;
    if(info.nextDue) nextIn = Math.round((dayStartOf(info.nextDue).getTime() - start.getTime()) / 86400000);
    if(nextIn == null) nextIn = nextDueInDays(c, now);
    if(nextIn === 0 && st.key !== 'due' && st.key !== 'done') nextIn = 7;
    var serviced = servicedAtFor(c, keys, (timesByCust || {})[c.id] || [], now);
    return {
      c: c, st: st, tier: serviceTierFor(st, serviced),
      daysOverdue: daysOverdue, nextIn: nextIn == null ? 99 : nextIn,
      completedAt: serviced ? serviced.completedAt : null,
      name: c.name || '', idx: i
    };
  });
  return sortServiceRows(rows);
}
function renderDirectory(){
  if(!me || !$('dir-list')) return;
  var isOwner = me.role === 'owner';
  $('cust-form-card').classList.toggle('hidden', !isOwner);
  $('dir-add-row').classList.toggle('hidden', !isOwner);
  if(!editingCustomerId) resetCustomerForm(); // fresh defaults each render, as the old Customers view did
  var techSel = $('cf-tech');
  var prevTech = techSel.value;
  techSel.innerHTML = '<option value="">Unassigned</option>' + Object.keys(profilesMap).map(function(id){
    var p = profilesMap[id];
    return '<option value="' + id + '">' + esc(p.name || p.email) + ' (' + p.role + ')</option>';
  }).join('');
  if(prevTech && profilesMap[prevTech]) techSel.value = prevTech;
  loadCustomersCache().then(function(list){
    // Directory visibility: the owner sees every customer; a tech
    // sees only pools assigned to them (canUseDashboard — the same
    // rule the Notifications feed and the dose panel use).
    var visible = list.filter(function(c){ return canUseDashboard(c); });
    return loadCompletedVisitKeys(list).then(function(keysByCust){
      dirRows = buildDirectoryRows(visible, keysByCust, new Date(), completedVisitTimes);
      drawDirectoryList();
      // Phase 42 amendment: with the cost sort active, refresh
      // its totals against the fresh directory (async redraw).
      if(dirSortMode === 'chemcost') loadDirChemCosts();
      refreshProbeAlerts(list);
      refreshNotifications();
    });
  });
}
function drawDirectoryList(){
  var el = $('dir-list');
  if(!el || !me) return;
  var q = (($('dir-search').value || '').trim().toLowerCase());
  var rows = dirRows.filter(function(r){
    return !q || (r.c.name || '').toLowerCase().indexOf(q) >= 0 || (r.c.address || '').toLowerCase().indexOf(q) >= 0;
  });
  // Phase 42 amendment: the chemical-cost sort. While the
  // totals load (or if the load failed), say so instead of
  // rendering a wrong order or made-up $0.00s.
  if(dirSortMode === 'chemcost' && !dirChemCosts){
    el.innerHTML = '<div class="card"><p class="muted">' +
      (dirChemCostFailed ? 'Couldn\'t load chemical costs — check your connection and try again.' : 'Loading chemical costs…') +
      '</p></div>';
    return;
  }
  if(dirSortMode === 'chemcost') rows = sortDirRowsByChemCost(rows, dirChemCosts);
  if(!dirRows.length){
    el.innerHTML = '<div class="card"><p class="muted">No customers yet.' + (me.role === 'owner' ? ' Add the first one below.' : '') + '</p></div>';
    return;
  }
  if(!rows.length){
    el.innerHTML = '<div class="card"><p class="muted">No customers match your search.</p></div>';
    return;
  }
  el.innerHTML = rows.map(function(r){
    var c = r.c;
    var techName = c.technician_id && profilesMap[c.technician_id] ? (profilesMap[c.technician_id].name || profilesMap[c.technician_id].email) : 'Unassigned';
    var chipCls = r.st.key === 'overdue' ? ' warn' : (r.st.key === 'done' ? ' done' : '');
    return '<div class="card stopcard" data-dir-cust="' + c.id + '">' +
      '<h3>' + statusDotHtml(r.st) + esc(c.name) + '</h3>' +
      '<div class="muted">' + esc(c.address || '') + '</div>' +
      '<div class="muted">Ideal day: ' + esc(c.service_day || 'Not set') + ' · ' + esc(techName) + '</div>' +
      (dirSortMode === 'chemcost' ? '<div class="muted">Chemical cost (last 30 days): ' + money((dirChemCosts && dirChemCosts[c.id]) || 0) + '</div>' : '') +
      '<span class="chip' + chipCls + '">' + esc(statusChipText(r.st)) + '</span>' +
      '</div>';
  }).join('');
  Array.prototype.forEach.call(el.querySelectorAll('[data-dir-cust]'), function(row){
    row.addEventListener('click', function(){
      var r = dirRows.filter(function(x){ return x.c.id === row.getAttribute('data-dir-cust'); })[0];
      if(r) openCustomerDetail(r.c);
    });
  });
}
$('dir-search').addEventListener('input', drawDirectoryList);
$('dir-sort').addEventListener('change', function(){
  dirSortMode = $('dir-sort').value;
  if(dirSortMode === 'chemcost' && !dirChemCosts && !dirChemCostFailed) loadDirChemCosts();
  else drawDirectoryList();
});
$('btn-dir-add').addEventListener('click', function(){
  resetCustomerForm();
  $('cust-form-card').scrollIntoView();
});

// Phase 6: the customer form's arrival heads-up radio group.
function arrivalModeValue(){
  var r = document.querySelector('input[name="cf-arrival"]:checked');
  return r ? r.value : 'at';
}
function setArrivalMode(v){
  var target = (v === 'before' || v === 'off') ? v : 'at';
  Array.prototype.forEach.call(document.querySelectorAll('input[name="cf-arrival"]'), function(r){
    r.checked = (r.value === target);
  });
}
// Phase 45: the arrival notification CHANNEL — 'text' (text
// only) or 'text_email' (text + email). 'text_email' is the
// default and today's behavior; the choice persists as
// customers.notify_arrival_channel and is enforced server-side
// (visit-email suppresses the arrival email for 'text'; send-sms
// is unaffected — text is part of both choices).
function arrivalChannelValue(){
  var r = document.querySelector('input[name="cf-arrival-channel"]:checked');
  return r && r.value === 'text' ? 'text' : 'text_email';
}
function setArrivalChannel(v){
  var target = v === 'text' ? 'text' : 'text_email';
  Array.prototype.forEach.call(document.querySelectorAll('input[name="cf-arrival-channel"]'), function(r){
    r.checked = (r.value === target);
  });
}
// Phase 45: the texting hint under the arrival controls. Texts
// only send once the business's texting registration is approved
// with a number provisioned (the send-sms gate), so until then
// the form points the owner at Settings → Texting. Mirrors the
// server-side gate; reads the Phase 31 textingProfile.
function arrivalTextingHintVisible(profile){
  return !(profile && profile.status === 'approved' && profile.texting_phone_number);
}
function drawArrivalHint(){
  var hint = $('cf-texting-hint');
  if(hint) hint.classList.toggle('hidden', !arrivalTextingHintVisible(textingProfile));
}
var arrivalHintFetched = false;
function ensureArrivalHint(){
  drawArrivalHint();
  if(!me || me.role !== 'owner' || textingProfile || arrivalHintFetched) return;
  arrivalHintFetched = true;
  sb.from('business_texting').select('*').eq('business_id', me.business_id).maybeSingle().then(function(r){
    if(r && r.data) textingProfile = r.data;
    drawArrivalHint();
  });
}
function fillCustomerForm(c){
  editingCustomerId = c.id;
  $('cust-form-title').textContent = 'Edit customer';
  $('cf-name').value = c.name || ''; $('cf-address').value = c.address || '';
  $('cf-phone').value = c.phone || ''; $('cf-email').value = c.email || '';
  $('cf-day').value = c.service_day || 'Thursday';
  $('cf-tech').value = c.technician_id || '';
  $('cf-phmin').value = c.ph_min; $('cf-phmax').value = c.ph_max;
  $('cf-orpmin').value = c.orp_min; $('cf-orpmax').value = c.orp_max;
  $('cf-dose-secs').value = doseSecondsFieldValue(c);
  setArrivalMode(c.notify_arrival_mode);
  setArrivalChannel(c.notify_arrival_channel);
  ensureArrivalHint();
  $('cf-notify-checkout').checked = c.notify_checkout_email !== false;
  $('cf-notify-dose').checked = c.notify_dose_email !== false;
  $('cf-notify-alerts').checked = c.notify_alert_email !== false;
  $('btn-cust-cancel').classList.remove('hidden');
  window.scrollTo(0, document.body.scrollHeight);
}
function resetCustomerForm(){
  editingCustomerId = null;
  $('cust-form-title').textContent = 'Add customer';
  ['cf-name','cf-address','cf-phone','cf-email'].forEach(function(id){ $(id).value = ''; });
  // Phase 21: never inherit the previous customer's service day or
  // technician — a fresh form starts on the default day, unassigned.
  $('cf-day').value = 'Thursday';
  $('cf-tech').value = '';
  var d = (business && business.settings && business.settings.defaults) || {};
  $('cf-phmin').value = d.ph_min != null ? d.ph_min : 7.2;
  $('cf-phmax').value = d.ph_max != null ? d.ph_max : 7.8;
  $('cf-orpmin').value = d.orp_min != null ? d.orp_min : 800;
  $('cf-orpmax').value = d.orp_max != null ? d.orp_max : 850;
  // Phase 52: a fresh form starts on the current dose default,
  // pre-filled and editable — never the previous customer's.
  $('cf-dose-secs').value = DOSE_SECONDS_DEFAULT;
  setArrivalMode('at');
  setArrivalChannel('text_email');
  ensureArrivalHint();
  $('cf-notify-checkout').checked = true;
  $('cf-notify-dose').checked = true;
  $('cf-notify-alerts').checked = true;
  $('btn-cust-cancel').classList.add('hidden');
}
$('btn-cust-cancel').addEventListener('click', resetCustomerForm);
$('btn-cust-save').addEventListener('click', function(){
  var custSaveBtn = $('btn-cust-save');
  showErr('cust-err','');
  var row = {
    business_id: me.business_id,
    name: $('cf-name').value.trim(),
    address: $('cf-address').value.trim() || null,
    phone: $('cf-phone').value.trim() || null,
    email: $('cf-email').value.trim() || null,
    service_day: $('cf-day').value,
    technician_id: $('cf-tech').value || null,
    ph_min: num('cf-phmin') != null ? num('cf-phmin') : 7.2,
    ph_max: num('cf-phmax') != null ? num('cf-phmax') : 7.8,
    orp_min: num('cf-orpmin') != null ? num('cf-orpmin') : 800,
    orp_max: num('cf-orpmax') != null ? num('cf-orpmax') : 850,
    notify_arrival_mode: arrivalModeValue(),
    notify_arrival_channel: arrivalChannelValue(),
    notify_checkout_email: $('cf-notify-checkout').checked,
    notify_dose_email: $('cf-notify-dose').checked,
    notify_alert_email: $('cf-notify-alerts').checked
  };
  if(!row.name){ showErr('cust-err','Name is required.'); return; }
  // Phase 52: dose length — blank or the untouched default
  // stores NULL (backend default rules); anything else must be
  // a whole number of seconds in [5, 3600].
  var doseParsed = doseSecondsFromField($('cf-dose-secs').value);
  if(doseParsed.error){ showErr('cust-err', doseParsed.error); return; }
  row.dose_seconds = doseParsed.value;
  var restoreCust = guardBtn(custSaveBtn);
  if(!restoreCust) return;
  var finishSave = function(r){
    if(r.error){ restoreCust(); showErr('cust-err', r.error.message); return; }
    // Phase 55 audit fix: a dose-length (or name/address) change
    // made in THIS form never reached the device backend — this
    // save path had no notifyPairing call, so the backend kept
    // dosing the old length under the old name. Sync the pool
    // whenever an edit changes any of those fields. (New
    // customers have no devices yet, so there is nothing to sync.)
    if(editingCustomerId){
      var exC = customersCache.filter(function(x){ return x.id === editingCustomerId; })[0];
      if(exC && (exC.dose_seconds !== row.dose_seconds || exC.name !== row.name ||
          (row.address !== undefined && exC.address !== row.address))){
        var mergedC = Object.assign({}, exC);
        mergedC.dose_seconds = row.dose_seconds;
        mergedC.name = row.name;
        if(row.address !== undefined) mergedC.address = row.address;
        notifyPairing(mergedC);
      }
    }
    var done = function(){ restoreCust(); resetCustomerForm(); renderDirectory(); renderRoute(); };
    if(!editingCustomerId && r.data){
      sb.from('bodies_of_water').insert({ business_id: me.business_id, customer_id: r.data.id, name: 'Main Pool' }).then(done);
    } else done();
  };
  if(editingCustomerId){
    // Phase 3: customers created before dashboards existed get their slug +
    // token on this save. An existing slug never changes — links already
    // shared with the customer keep working.
    var existing = customersCache.filter(function(x){ return x.id === editingCustomerId; })[0];
    if(existing && (!existing.slug || !existing.dashboard_token)){
      uniqueSlug(row.name, 0).then(function(slug){
        if(!existing.slug) row.slug = slug;
        if(!existing.dashboard_token) row.dashboard_token = newDashboardToken();
        sb.from('customers').update(row).eq('id', editingCustomerId).then(finishSave);
      });
    } else {
      sb.from('customers').update(row).eq('id', editingCustomerId).then(finishSave);
    }
  } else {
    // New customer: the dashboard address + private token are created with
    // the customer — nothing else for the employer to set up.
    tryInsertCustomer(row, 0).then(finishSave);
  }
});

/* ---------------- team ---------------- */
function renderTeam(){
  var isOwner = me.role === 'owner';
  $('invite-card').classList.toggle('hidden', !isOwner);
  drawInvitations();
  drawMyTeams();
  var people = Object.keys(profilesMap).map(function(id){ return profilesMap[id]; });
  $('team-list').innerHTML = people.map(function(p){
    return '<div class="card"><h3>' + esc(p.name || p.email) + '</h3>' +
      '<div class="muted">' + esc(p.email || '') + '</div>' +
      '<span class="chip">' + esc(p.role) + '</span></div>';
  }).join('') || '<div class="card"><p class="muted">No team members yet.</p></div>';
  if(isOwner){
    sb.from('invites').select('*').eq('business_id', me.business_id).order('created_at').then(function(r){
      var inv = r.data || [];
      $('inv-pending').innerHTML = inv.length
        ? '<p class="muted" style="margin-top:12px">Waiting to join:</p>' + inv.map(function(i){
            var emailLine = i.emailed_at
              ? 'Email sent ' + new Date(i.emailed_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
              : 'No email sent yet — share the sign-up link with them directly';
            return '<div class="muted">• ' + esc(i.email) + ' (' + esc(i.role) + ') — Pending · ' + esc(emailLine) + '</div>';
          }).join('')
        : '';
    });
  }
}
$('btn-invite').addEventListener('click', function(){
  showErr('inv-err',''); showOk('inv-ok','');
  var email = $('inv-email').value.trim().toLowerCase();
  if(!email){ showErr('inv-err','Enter an email.'); return; }
  sb.from('invites').insert({ business_id: me.business_id, email: email, role: 'tech' }).select().single().then(function(r){
    if(r.error){ showErr('inv-err', r.error.message); return; }
    $('inv-email').value = '';
    showOk('inv-ok','Invite saved for ' + email + '. Share the app link with them directly so they can sign up with this email — an invitation email only goes out if email is set up. If they already have an account, the invite also waits in their Team tab.');
    if(r.data && r.data.id) notifyInviteEmail(r.data.id);
    renderTeam();
  });
});
// Fire-and-forget: ask the backend to email the invited person
// (invite-email Edge Function, Phase 11). Ships with the Resend
// package — until it is deployed this call fails silently and the
// invite still works in-app exactly as before.
function notifyInviteEmail(inviteId){
  try {
    var p = fnInvoke('invite-email', { invite_id: inviteId });
    if(p && p.catch) p.catch(function(){});
  } catch(e){ /* ignore */ }
}

/* ---------------- invitations + team switching (Phase 11) ----------------
   Invites addressed to MY email are visible even though I already
   have a profile — before Phase 11 the bootstrap only looked at
   invites for users with no profile at all, so an invite to a second
   team was invisible and could never be accepted. */
function loadMyInvites(){
  myInvites = [];
  if(!myEmail){ drawInvitations(); drawInviteBanner(); return Promise.resolve(); }
  return sb.from('invites').select('*').eq('email', myEmail).order('created_at').then(function(r){
    var rows = (r.data || []).filter(function(inv){
      return !memberships.some(function(m){ return m.business_id === inv.business_id; });
    });
    if(!rows.length){ drawInvitations(); drawInviteBanner(); return; }
    var ids = rows.map(function(inv){ return inv.business_id; });
    return sb.from('businesses').select('id, name').in('id', ids).then(function(b){
      var names = {};
      (b.data || []).forEach(function(x){ names[x.id] = x.name; });
      myInvites = rows.map(function(inv){ return { invite: inv, bizName: names[inv.business_id] || 'A team' }; });
      drawInvitations();
      drawInviteBanner();
    });
  });
}
function drawInvitations(){
  var card = $('invitations-card'), list = $('invitations-list');
  if(!card || !list) return;
  card.classList.toggle('hidden', !myInvites.length);
  list.innerHTML = myInvites.map(function(entry){
    var inv = entry.invite;
    return '<div class="stepitem"><span style="flex:1"><strong>' + esc(entry.bizName) + '</strong>' +
      '<div class="muted">invited you to join as ' + esc(inv.role) + '</div></span>' +
      '<button class="primary small" data-accept-inv="' + inv.id + '">Accept</button>' +
      '<button class="ghost small" data-decline-inv="' + inv.id + '">Decline</button></div>';
  }).join('');
  Array.prototype.forEach.call(list.querySelectorAll('[data-accept-inv]'), function(btn){
    btn.addEventListener('click', function(){
      var id = btn.getAttribute('data-accept-inv');
      var entry = myInvites.filter(function(x){ return x.invite.id === id; })[0];
      if(entry) acceptInvite(entry);
    });
  });
  Array.prototype.forEach.call(list.querySelectorAll('[data-decline-inv]'), function(btn){
    btn.addEventListener('click', function(){
      var id = btn.getAttribute('data-decline-inv');
      var entry = myInvites.filter(function(x){ return x.invite.id === id; })[0];
      if(entry) declineInvite(entry);
    });
  });
}
function drawInviteBanner(){
  var banner = $('invite-banner');
  if(banner) banner.classList.toggle('hidden', !myInvites.length);
}
function acceptInvite(entry){
  var inv = entry.invite;
  showErr('myinv-err',''); showOk('myinv-ok','');
  // A new membership starts inactive — unless it is the user's only
  // team — so joining never yanks the app out of the current team.
  // The Your teams card below offers the switch.
  var prof = { user_id: myUid, business_id: inv.business_id, role: inv.role, email: myEmail, name: me.name || (myEmail ? myEmail.split('@')[0] : ''), is_active: memberships.length === 0 };
  sb.from('profiles').insert(prof).select().single().then(function(ins){
    if(ins.error){ showErr('myinv-err', ins.error.message); return; }
    memberships.push(ins.data);
    // NOTE: a supabase-js builder only sends its request once
    // .then() is attached — a bare .delete() chain never executes
    // (that is why the pre-Phase 11 bootstrap left consumed invites
    // behind). Always terminate the chain.
    sb.from('invites').delete().eq('id', inv.id).then(function(){});
    myInvites = myInvites.filter(function(x){ return x.invite.id !== inv.id; });
    showOk('myinv-ok','You joined ' + entry.bizName + '. Use “Your teams” below to switch to it.');
    drawInvitations();
    drawInviteBanner();
    drawMyTeams();
  });
}
function declineInvite(entry){
  var inv = entry.invite;
  sb.from('invites').delete().eq('id', inv.id).then(function(){
    myInvites = myInvites.filter(function(x){ return x.invite.id !== inv.id; });
    drawInvitations();
    drawInviteBanner();
  });
}
function drawMyTeams(){
  var list = $('my-teams-list');
  if(!list) return;
  var ids = memberships.map(function(m){ return m.business_id; });
  if(!ids.length){ list.innerHTML = '<p class="muted">No teams yet.</p>'; return; }
  sb.from('businesses').select('id, name').in('id', ids).then(function(b){
    var names = {};
    (b.data || []).forEach(function(x){ names[x.id] = x.name; });
    list.innerHTML = memberships.map(function(m){
      var active = me && m.id === me.id;
      return '<div class="stepitem"><span style="flex:1"><strong>' + esc(names[m.business_id] || 'Team') + '</strong>' +
        '<div class="muted">You are ' + (m.role === 'owner' ? 'the owner' : 'a technician') + '</div></span>' +
        (active ? '<span class="chip">Active</span>'
                : '<button class="ghost small" data-switch-team="' + m.id + '">Switch</button>') + '</div>';
    }).join('') || '<p class="muted">No teams yet.</p>';
    Array.prototype.forEach.call(list.querySelectorAll('[data-switch-team]'), function(btn){
      btn.addEventListener('click', function(){
        var target = memberships.filter(function(m){ return m.id === btn.getAttribute('data-switch-team'); })[0];
        if(target) switchTeam(target);
      });
    });
  });
}
function switchTeam(target){
  if(!target || !me || target.id === me.id) return;
  showErr('teams-err','');
  // Clear the old flag first: a partial unique index allows only one
  // active membership per user. Then set the new one and reload —
  // the bootstrap rebuilds all app state for the new team.
  sb.from('profiles').update({ is_active: false }).eq('id', me.id).then(function(r1){
    if(r1.error){ showErr('teams-err', r1.error.message); return; }
    sb.from('profiles').update({ is_active: true }).eq('id', target.id).then(function(r2){
      if(r2.error){
        // Best effort: restore the old flag so the account is never
        // left with no active team.
        sb.from('profiles').update({ is_active: true }).eq('id', me.id).then(function(){});
        showErr('teams-err', r2.error.message);
        return;
      }
      location.reload();
    });
  });
}
$('invite-banner').addEventListener('click', function(){ showTab('team'); });

/* ---------------- settings: checklist steps ---------------- */
var editSteps = null;
function renderSteps(){
  var isOwner = me.role === 'owner';
  loadTemplate().then(function(){
    editSteps = template ? (template.steps || []).slice() : DEFAULT_STEPS.slice();
    drawSteps(isOwner);
  });
}
function drawSteps(isOwner){
  $('steps-list').innerHTML = editSteps.map(function(s, i){
    return '<div class="stepitem"><span style="flex:1">' + (i + 1) + '. ' + esc(s) + '</span>' +
      (isOwner ? '<button class="ghost small" data-delstep="' + i + '">Remove</button>' : '') + '</div>';
  }).join('') || '<p class="muted">No steps yet.</p>';
  $('btn-steps-save').classList.toggle('hidden', !isOwner);
  $('btn-step-add').classList.toggle('hidden', !isOwner);
  $('step-new').classList.toggle('hidden', !isOwner);
  Array.prototype.forEach.call(document.querySelectorAll('[data-delstep]'), function(btn){
    btn.addEventListener('click', function(){
      editSteps.splice(parseInt(btn.getAttribute('data-delstep'), 10), 1);
      drawSteps(isOwner);
    });
  });
}
$('btn-step-add').addEventListener('click', function(){
  var v = $('step-new').value.trim();
  if(!v) return;
  editSteps.push(v);
  $('step-new').value = '';
  drawSteps(me.role === 'owner');
});
$('btn-steps-save').addEventListener('click', function(){
  showOk('steps-ok',''); showErr('steps-err','');
  var save = template
    ? sb.from('checklist_templates').update({ steps: editSteps }).eq('id', template.id)
    : sb.from('checklist_templates').insert({ business_id: me.business_id, name: 'Standard Visit', steps: editSteps });
  save.then(function(r){
    if(r.error){ showErr('steps-err','Could not save the checklist: ' + r.error.message); return; }
    loadTemplate().then(function(){ showOk('steps-ok','Checklist saved.'); });
  });
});

/* ---------------- Phase 2: office (quotes, jobs, invoices, equipment, reports) ---------------- */
var customersCache = [];
var officeSection = 'quotes';
var equipPhotoBlob = null;
var detailCustomer = null;
var editTypes = null;

function money(n){ var v = parseFloat(n); if(isNaN(v)) v = 0; return '$' + v.toFixed(2); }
function numOr(id, fb){ var v = num(id); return v == null ? fb : v; }
function custName(id){ var c = customersCache.filter(function(x){ return x.id === id; })[0]; return c ? c.name : 'Customer'; }
function techNameOf(id){ var p = id && profilesMap[id]; return p ? (p.name || p.email) : 'Unassigned'; }
function parseDateOnly(s){ if(!s) return null; var p = String(s).split('-'); return new Date(+p[0], +p[1] - 1, +p[2]); }
function fmtDateOnly(s){ var d = parseDateOnly(s); return d ? d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) : ''; }
function dueInfo(eq){
  var base = eq.last_serviced_on || eq.installed_on;
  if(!base) return { days: null, label: 'No service date set', cls: '' };
  var next = parseDateOnly(base); next.setDate(next.getDate() + (parseInt(eq.service_interval_days, 10) || 90));
  var today = new Date(); today.setHours(0, 0, 0, 0);
  var days = Math.round((next - today) / 86400000);
  var dueStr = next.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  if(days < 0) return { days: days, label: 'Overdue by ' + (-days) + ' day(s) · was due ' + dueStr, cls: 'warn' };
  if(days === 0) return { days: 0, label: 'Due today', cls: 'warn' };
  if(days <= 7) return { days: days, label: 'Due in ' + days + ' day(s) · ' + dueStr, cls: 'warn' };
  return { days: days, label: 'Due in ' + days + ' day(s) · ' + dueStr, cls: 'done' };
}
function loadCustomersCache(){
  return sb.from('customers').select('*').eq('business_id', me.business_id).eq('active', true).order('name').then(function(r){
    customersCache = r.data || [];
    resyncAllPairings(); // Phase 55: once-per-session pairing-sync safety net (owner only, no-ops until business + endpoint are loaded)
    return customersCache;
  });
}
function fillOfficeForms(){
  var opts = customersCache.map(function(c){ return '<option value="' + c.id + '">' + esc(c.name) + '</option>'; }).join('');
  ['qf-customer','jf-customer','inf-customer','ef-customer'].forEach(function(id){ $(id).innerHTML = opts; });
  $('jf-tech').innerHTML = '<option value="">Unassigned</option>' + Object.keys(profilesMap).map(function(id){
    var p = profilesMap[id];
    return '<option value="' + id + '">' + esc(p.name || p.email) + ' (' + p.role + ')</option>';
  }).join('');
  // Phase 17: the quote form's Regular service technician picker —
  // same roster source as the job form's; an in-progress edit keeps
  // its selection across Office re-renders (the cf-tech pattern).
  var qfTech = $('qf-tech'), prevQfTech = qfTech.value;
  qfTech.innerHTML = '<option value="">Unassigned</option>' + Object.keys(profilesMap).map(function(id){
    var p = profilesMap[id];
    return '<option value="' + id + '">' + esc(p.name || p.email) + ' (' + p.role + ')</option>';
  }).join('');
  if(prevQfTech && profilesMap[prevQfTech]) qfTech.value = prevQfTech;
  if(!$('qf-start').value && !editingQuoteId) $('qf-start').value = dateKey();
  var types = (business && business.settings && business.settings.service_types) || [];
  $('jf-types').innerHTML = types.map(function(t){ return '<option value="' + esc(t) + '">'; }).join('');
  var isOwner = me.role === 'owner';
  ['quote-form-card','job-form-card','invoice-form-card','equip-form-card'].forEach(function(id){ $(id).classList.toggle('hidden', !isOwner); });
  // Phase 50: the Agent inbox is owner-only — techs do not
  // even get the pill (the section renderer refuses them too,
  // and RLS gives them no read on the conversation tables).
  var agentPill = $('office-pill-agent');
  if(agentPill) agentPill.classList.toggle('hidden', !isOwner);
}
function renderOffice(){
  loadCustomersCache().then(function(){
    fillOfficeForms();
    renderDosePanel(); // Phase 14: the dose card lives at the top of this view now
    setOfficeSection(officeSection);
  });
}
function setOfficeSection(name){
  officeSection = name;
  Array.prototype.forEach.call(document.querySelectorAll('#office-pills button'), function(b){
    b.classList.toggle('active', b.getAttribute('data-office') === name);
  });
  ['quotes','jobs','invoices','equipment','reports','scorecards','inventory','agent'].forEach(function(s){
    $('office-' + s).classList.toggle('hidden', s !== name);
  });
  if(name === 'quotes') renderQuotes();
  if(name === 'jobs') renderJobs();
  if(name === 'invoices') renderInvoices();
  if(name === 'equipment') renderEquipment();
  if(name === 'reports') renderReports();
  if(name === 'scorecards') renderScorecards();
  if(name === 'inventory') renderInventory();
  if(name === 'agent') renderAgentInbox();
}
Array.prototype.forEach.call(document.querySelectorAll('#office-pills button'), function(b){
  b.addEventListener('click', function(){ setOfficeSection(b.getAttribute('data-office')); });
});

/* Phase 23: Office empty-state copy is role-aware. Only the
   employer/owner can approve quotes, add jobs, create invoices,
   or record equipment (the create forms are owner-only in
   fillOfficeForms and the writes are owner-only in RLS), so a
   tech must never see an empty state that tells them to do one
   of those things — they get a neutral "your employer handles
   this" version instead. Pure (harness-exercised). */
function officeEmptyText(section, role){
  var owner = role === 'owner';
  if(section === 'jobs') return owner
    ? 'No jobs yet. Approve a quote or add one above.'
    : "No jobs assigned to you yet — your employer creates jobs by approving quotes, and they'll show up here.";
  if(section === 'quotes') return owner
    ? 'No quotes yet.'
    : 'No quotes yet — your employer creates quotes.';
  if(section === 'invoices') return owner
    ? 'No invoices yet.'
    : 'No invoices yet — your employer handles invoices.';
  if(section === 'equipment') return owner
    ? 'No equipment yet.'
    : 'No equipment yet — your employer records equipment.';
  if(section === 'detailEquipment') return owner
    ? 'No equipment recorded. Add it in Office → Equipment.'
    : 'No equipment recorded.';
  return '';
}

/* ----- quotes ----- */
/* Phase 17: a quote can carry a SERVICE PLAN — technician,
   service day, frequency, start/end dates. The employer forwards
   it by text/email (device share links, below), then approves it
   MANUALLY here; approval writes the plan through to the customer
   (applyQuotePlan), whose route and due math then follow it.
   Quotes are fully editable: Edit loads the same form, prefilled,
   and saving an approved plan quote re-applies its plan.
   Phase 18: there is no "regular service" switch — the plan
   fields are a plain, always-visible section of the form, and a
   quote IS a plan exactly when it has BOTH a technician and a
   service day (isPlanQuote). The is_regular_service column is
   still written, derived the same way, so stored data agrees. */
/* Phase 33: frequency is a DAY COUNT, not a named cadence
   (Carter, 2026-12-05: 'Change frequency to "frequency (days)"
   and allow for numerical input'). quotes.frequency and
   customers.service_frequency are integers now (phase33.sql
   converted the stored text: weekly→7, biweekly→14,
   monthly→30). Any positive integer is a valid plan: 7 = weekly,
   14 = every 2 weeks, 10 = every 10 days (drifts across
   weekdays — intended), 1 = every day. */
// The one read path for a stored frequency: returns a positive
// integer day-count, defaulting to 7 (weekly). Legacy text from
// an unmigrated row is coerced defensively (weekly→7,
// biweekly→14, monthly→30); numeric strings, empty, zero,
// negative and non-numeric input all land on a sane value —
// nothing invalid is ever stored or stepped on.
function freqDays(f){
  if(f == null || f === '') return 7;
  if(typeof f === 'string'){
    var t = f.trim().toLowerCase();
    if(t === 'weekly') return 7;
    if(t === 'biweekly') return 14;
    if(t === 'monthly') return 30;
    var n = parseInt(t, 10);
    return (isFinite(n) && n >= 1) ? n : 7;
  }
  var v = Math.floor(Number(f));
  return (isFinite(v) && v >= 1) ? v : 7;
}
function freqLabel(f){
  var n = freqDays(f);
  return n === 1 ? 'Every day' : 'Every ' + n + ' days';
}
// THE plan-ness rule (Phase 18): technician AND service day set.
// Every Phase 17 read of is_regular_service now goes through this.
function isPlanQuote(q){
  return !!(q && q.technician_id && q.service_day);
}
// Pure derivation of the plan columns from the form's values:
// plan fields are only stored when the quote is a plan; the
// technician assignment itself is always stored as chosen.
function quotePlanFields(techId, day, freq, start, end){
  var isPlan = !!(techId && day);
  return {
    is_regular_service: isPlan,
    technician_id: techId || null,
    service_day: isPlan ? day : null,
    frequency: isPlan ? freqDays(freq) : null,
    service_start: isPlan ? (start || null) : null,
    service_end: isPlan ? (end || null) : null
  };
}
// One-line plan description, shared by the quote card and the
// forwarded summary. Pure apart from the roster lookup.
function quotePlanLine(q){
  if(!isPlanQuote(q)) return '';
  var line = 'Service plan: ' + freqLabel(q.frequency) + ' on ' + (q.service_day || '') + 's, assigned to ' + techNameOf(q.technician_id);
  if(q.service_start) line += ', starting ' + fmtDateOnly(q.service_start);
  if(q.service_end) line += ', through ' + fmtDateOnly(q.service_end);
  return line;
}
function planAppliedLine(q){
  return custName(q.customer_id) + ' is now on ' + techNameOf(q.technician_id) + "'s " + (q.service_day || '') + ' route, ' + freqLabel(q.frequency) + '.';
}
// The forwarded quote text. Quotes carry a single amount (no
// line-item rows in the schema), so the summary lists the quote
// itself with its price and the same figure as the total.
// Forwarding uses device share links ONLY (sms:/mailto:) — the
// employer's own messaging/mail app does the sending; there is
// no backend send.
function quoteSummary(q){
  var cust = customersCache.filter(function(x){ return x.id === q.customer_id; })[0];
  var lines = ['Quote from ' + (business ? brandNameOf(business) : 'ChemFlow')];
  lines.push('For: ' + (cust ? cust.name : 'Customer'));
  lines.push(q.title + ' — ' + money(q.amount));
  if(q.details) lines.push(q.details);
  lines.push('Total: ' + money(q.amount));
  var plan = quotePlanLine(q);
  if(plan) lines.push(plan);
  var link = cust ? shareUrl(cust) : '';
  if(link) lines.push('Your pool dashboard: ' + link);
  return lines.join('\n');
}
function quoteForwardLinks(q){
  var cust = customersCache.filter(function(x){ return x.id === q.customer_id; })[0];
  var body = quoteSummary(q);
  return {
    sms: 'sms:?&body=' + encodeURIComponent(body),
    mail: 'mailto:' + (cust && cust.email ? cust.email : '') +
      '?subject=' + encodeURIComponent('Your ChemFlow quote from ' + (business ? brandNameOf(business) : 'ChemFlow')) +
      '&body=' + encodeURIComponent(body)
  };
}
// Approval write-through: the plan lands on the customer —
// assignment (technician + service day) plus the plan fields the
// route builder and due math read. customersCache is patched in
// step so Routes/Directory reflect it without a reload.
function applyQuotePlan(q){
  var patch = {
    technician_id: q.technician_id || null,
    service_day: q.service_day || null,
    service_frequency: freqDays(q.frequency),
    service_start: q.service_start || null,
    service_end: q.service_end || null,
    service_quote_id: q.id
  };
  return sb.from('customers').update(patch).eq('id', q.customer_id).then(function(r){
    if(r.error){ showErr('quotes-err', 'The quote saved, but its service plan could not be put on the customer\'s route: ' + r.error.message); return r; }
    var c = customersCache.filter(function(x){ return x.id === q.customer_id; })[0];
    if(c) Object.assign(c, patch);
    showOk('quotes-ok', planAppliedLine(q));
    return r;
  });
}
// Un-approving / declining / deleting the applied quote clears
// the plan fields but leaves the plain assignment (technician +
// service day) in place. The service_quote_id guard means a
// quote only ever clears its OWN plan, never a newer quote's.
function clearQuotePlan(q){
  var patch = { service_quote_id: null, service_frequency: null, service_start: null, service_end: null };
  return sb.from('customers').update(patch).eq('id', q.customer_id).eq('service_quote_id', q.id).then(function(r){
    if(r.error){ showErr('quotes-err', 'The service plan could not be cleared from the customer\'s route: ' + r.error.message); return r; }
    var c = customersCache.filter(function(x){ return x.id === q.customer_id; })[0];
    if(c && c.service_quote_id === q.id) Object.assign(c, patch);
    return r;
  });
}
$('btn-quote-cancel').addEventListener('click', function(){ resetQuoteForm(); });
function resetQuoteForm(){
  editingQuoteId = null; editingQuote = null;
  $('quote-form-title').textContent = 'New quote';
  $('qf-title').value = ''; $('qf-details').value = ''; $('qf-amount').value = '';
  $('qf-tech').value = ''; $('qf-day').value = ''; $('qf-freq').value = '7';
  $('qf-start').value = dateKey(); $('qf-end').value = '';
  $('btn-quote-cancel').classList.add('hidden');
  showErr('qf-err', '');
}
function fillQuoteForm(q){
  editingQuoteId = q.id; editingQuote = q;
  $('quote-form-title').textContent = 'Edit quote';
  $('qf-customer').value = q.customer_id;
  $('qf-title').value = q.title || '';
  $('qf-amount').value = q.amount != null ? q.amount : '';
  $('qf-details').value = q.details || '';
  $('qf-tech').value = q.technician_id || '';
  $('qf-day').value = q.service_day || '';
  $('qf-freq').value = freqDays(q.frequency);
  $('qf-start').value = q.service_start || '';
  $('qf-end').value = q.service_end || '';
  $('btn-quote-cancel').classList.remove('hidden');
  showErr('qf-err', '');
  $('quote-form-card').scrollIntoView({ behavior: 'smooth', block: 'center' });
}
// Creating for a customer pre-fills the plan from their current
// assignment, so the common case is two taps.
$('qf-customer').addEventListener('change', function(){
  if(editingQuoteId) return;
  var c = customersCache.filter(function(x){ return x.id === $('qf-customer').value; })[0];
  if(!c) return;
  if(c.service_day) $('qf-day').value = c.service_day;
  $('qf-tech').value = c.technician_id || '';
});
/* Phase 18: the quotes list is searchable + filterable. The
   full list is cached on fetch (quotesListCache); the search box
   and the status/technician selects filter it client-side and
   re-render without refetching. Filters combine (AND). */
var quotesListCache = [];
// Pure filter test (harness-exercised): search matches the
// quote's title, its details, or its customer's name.
function quoteMatchesFilters(q, f){
  if(f.status && q.status !== f.status) return false;
  if(f.tech === 'none'){ if(q.technician_id) return false; }
  else if(f.tech && q.technician_id !== f.tech) return false;
  if(f.search){
    var hay = ((q.title || '') + '\n' + (q.details || '') + '\n' + custName(q.customer_id)).toLowerCase();
    if(hay.indexOf(f.search) < 0) return false;
  }
  return true;
}
function currentQuoteFilters(){
  return {
    search: ($('quotes-search').value || '').trim().toLowerCase(),
    status: $('quotes-status-filter').value,
    tech: $('quotes-tech-filter').value
  };
}
// The technician filter offers every team member who has at
// least one quote (plus the static All / Unassigned options);
// the current selection survives the rebuild when it still fits.
function buildQuoteTechFilter(){
  var sel = $('quotes-tech-filter');
  var cur = sel.value;
  var seen = {}, opts = '<option value="">All technicians</option><option value="none">Unassigned</option>';
  quotesListCache.forEach(function(q){
    if(q.technician_id && !seen[q.technician_id]){
      seen[q.technician_id] = true;
      opts += '<option value="' + q.technician_id + '">' + esc(techNameOf(q.technician_id)) + '</option>';
    }
  });
  sel.innerHTML = opts;
  var has = Array.prototype.some.call(sel.options, function(o){ return o.value === cur; });
  sel.value = has ? cur : '';
}
function drawQuotesList(){
  var listEl = $('quotes-list');
  var head = brandHeaderHtml();
  if(!quotesListCache.length){ listEl.innerHTML = head + '<div class="card"><p class="muted">' + esc(officeEmptyText('quotes', me.role)) + '</p></div>'; return; }
  var f = currentQuoteFilters();
  var list = quotesListCache.filter(function(q){ return quoteMatchesFilters(q, f); });
  if(!list.length){ listEl.innerHTML = head + '<div class="card"><p class="muted">No quotes match.</p></div>'; return; }
  listEl.innerHTML = head + list.map(function(q){
    var acts = '';
    if(me.role === 'owner'){
      if(q.status === 'draft') acts += '<button class="ghost small" data-qact="send" data-q="' + q.id + '">Mark sent</button>';
      if(q.status === 'draft' || q.status === 'sent') acts += '<button class="ghost small" data-qact="approve" data-q="' + q.id + '">Approve → create job</button><button class="ghost small" data-qact="decline" data-q="' + q.id + '">Decline</button>';
      if(q.status === 'approved') acts += '<button class="ghost small" data-qact="unapprove" data-q="' + q.id + '">Un-approve</button><button class="ghost small" data-qact="decline" data-q="' + q.id + '">Decline</button>';
      acts += '<button class="ghost small" data-qact="edit" data-q="' + q.id + '">Edit</button>';
      var fl = quoteForwardLinks(q);
      acts += '<a class="btnlink" href="' + esc(fl.sms) + '">Text quote</a><a class="btnlink" href="' + esc(fl.mail) + '">Email quote</a>';
      acts += '<button class="ghost small" data-qact="del" data-q="' + q.id + '">Delete</button>';
    }
    return '<div class="card"><h3>' + esc(q.title) + ' · ' + money(q.amount) + '</h3>' +
      '<div class="muted">' + esc(custName(q.customer_id)) + ' · ' + esc(q.status) + ' · ' + new Date(q.created_at).toLocaleDateString('en-US') + '</div>' +
      (q.details ? '<div class="muted">' + esc(q.details) + '</div>' : '') +
      (isPlanQuote(q) ? '<div class="muted">' + esc(quotePlanLine(q)) + '</div>' : '') +
      (acts ? '<div class="rowbtns">' + acts + '</div>' : '') + '</div>';
  }).join('');
  Array.prototype.forEach.call(listEl.querySelectorAll('[data-qact]'), function(btn){
    btn.addEventListener('click', function(){
      var q = list.filter(function(x){ return x.id === btn.getAttribute('data-q'); })[0];
      if(q) quoteAction(q, btn.getAttribute('data-qact'), btn);
    });
  });
}
function renderQuotes(){
  sb.from('quotes').select('*').eq('business_id', me.business_id).order('created_at', { ascending: false }).then(function(r){
    if(r.error){ $('quotes-list').innerHTML = '<div class="card"><p class="muted">Could not load quotes (offline?).</p></div>'; return; }
    quotesListCache = r.data || [];
    buildQuoteTechFilter();
    drawQuotesList();
  });
}
$('quotes-search').addEventListener('input', drawQuotesList);
$('quotes-status-filter').addEventListener('change', drawQuotesList);
$('quotes-tech-filter').addEventListener('change', drawQuotesList);
function quoteAction(q, act, btn){
  showOk('quotes-ok', ''); showErr('quotes-err', '');
  if(act === 'edit'){ fillQuoteForm(q); return; }
  // Phase 21: surface failures instead of silently re-rendering.
  var done = function(r){
    if(r && r.error){ showErr('quotes-err', 'That did not save: ' + r.error.message); return; }
    renderQuotes();
  };
  if(act === 'send'){ sb.from('quotes').update({ status: 'sent' }).eq('id', q.id).then(done); return; }
  if(act === 'decline'){
    sb.from('quotes').update({ status: 'declined' }).eq('id', q.id).then(function(r){
      if(r.error){ done(r); return; }
      if(q.status === 'approved' && isPlanQuote(q)) clearQuotePlan(q).then(renderQuotes);
      else renderQuotes();
    });
    return;
  }
  if(act === 'unapprove'){
    sb.from('quotes').update({ status: 'draft' }).eq('id', q.id).then(function(r){
      if(r.error){ done(r); return; }
      if(isPlanQuote(q)) clearQuotePlan(q).then(renderQuotes);
      else renderQuotes();
    });
    return;
  }
  if(act === 'del'){
    if(!window.confirm('Delete this quote? This cannot be undone.')) return;
    if(q.status === 'approved' && isPlanQuote(q)){
      clearQuotePlan(q).then(function(){ sb.from('quotes').delete().eq('id', q.id).then(done); });
    } else {
      sb.from('quotes').delete().eq('id', q.id).then(done);
    }
    return;
  }
  if(act === 'approve'){
    var restore = btn ? guardBtn(btn) : null;
    var cust = customersCache.filter(function(x){ return x.id === q.customer_id; })[0];
    // Phase 21: the created job gets a real date — the plan's start
    // date when there is one, otherwise today — so it shows in Jobs
    // today / Routes instead of sitting dateless.
    var jobDate = (isPlanQuote(q) && q.service_start) ? q.service_start : dateKey();
    sb.from('jobs').insert({
      business_id: me.business_id, customer_id: q.customer_id, quote_id: q.id,
      title: q.title, details: q.details, amount: q.amount,
      technician_id: q.technician_id || (cust ? (cust.technician_id || null) : null), status: 'scheduled',
      scheduled_date: jobDate
    }).then(function(r){
      if(r.error){ if(restore) restore(); showErr('quotes-err', 'The job could not be created: ' + r.error.message); return; }
      sb.from('quotes').update({ status: 'approved' }).eq('id', q.id).then(function(r2){
        if(restore) restore();
        if(r2.error){ showErr('quotes-err', 'The job was created, but the quote could not be marked approved: ' + r2.error.message); renderQuotes(); return; }
        // Phase 17/18: approval activates the quote's service
        // plan when it has one (technician + service day).
        if(isPlanQuote(q)) applyQuotePlan(q).then(renderQuotes);
        else renderQuotes();
      });
    });
  }
}
$('btn-quote-save').addEventListener('click', function(){
  var quoteSaveBtn = $('btn-quote-save');
  showErr('qf-err',''); showOk('quotes-ok',''); showErr('quotes-err','');
  var title = $('qf-title').value.trim();
  if(!$('qf-customer').value){ showErr('qf-err','Add a customer first.'); return; }
  if(!title){ showErr('qf-err','Title is required.'); return; }
  // Phase 18: no switch — the plan columns derive from the
  // technician + service day actually chosen (quotePlanFields).
  var plan = quotePlanFields($('qf-tech').value || null, $('qf-day').value || null,
    $('qf-freq').value, $('qf-start').value, $('qf-end').value);
  var row = Object.assign({
    business_id: me.business_id, customer_id: $('qf-customer').value, title: title,
    details: $('qf-details').value.trim() || null, amount: numOr('qf-amount', 0)
  }, plan);
  if(isPlanQuote(row) && row.service_start && row.service_end && row.service_end < row.service_start){
    showErr('qf-err','The end date is before the start date.'); return;
  }
  var restoreQuote = guardBtn(quoteSaveBtn);
  if(!restoreQuote) return;
  if(editingQuoteId){
    var prev = editingQuote;
    sb.from('quotes').update(row).eq('id', editingQuoteId).select().single().then(function(r){
      if(r.error){ restoreQuote(); showErr('qf-err', r.error.message); return; }
      var saved = r.data;
      var finish = function(){ restoreQuote(); resetQuoteForm(); renderQuotes(); };
      // A quote moved to a different customer while approved
      // leaves its plan behind on the old pool — clear that
      // first, then apply (or clear) on the new one.
      var pre = (prev && prev.status === 'approved' && isPlanQuote(prev) && prev.customer_id !== saved.customer_id)
        ? clearQuotePlan(prev) : Promise.resolve();
      pre.then(function(){
        if(saved.status === 'approved' && isPlanQuote(saved)) applyQuotePlan(saved).then(finish);
        else if(saved.status === 'approved') clearQuotePlan(saved).then(finish);
        else finish();
      });
    });
    return;
  }
  sb.from('quotes').insert(Object.assign({ status: 'draft' }, row)).then(function(r){
    restoreQuote();
    if(r.error){ showErr('qf-err', r.error.message); return; }
    resetQuoteForm();
    renderQuotes();
  });
});

/* ----- jobs ----- */
function jobButtons(j, invoiceJobIds){
  var mine = me.role === 'owner' || j.technician_id === me.id;
  var acts = '';
  if(j.status === 'scheduled' && mine) acts += '<button class="ghost small" data-jact="start" data-j="' + j.id + '">Start</button>';
  if(j.status === 'in_progress' && mine) acts += '<button class="ghost small" data-jact="complete" data-j="' + j.id + '">Complete</button>';
  if(j.status === 'completed' && me.role === 'owner' && parseFloat(j.amount) > 0 && invoiceJobIds && !invoiceJobIds[j.id]) acts += '<button class="ghost small" data-jact="invoice" data-j="' + j.id + '">Create invoice</button>';
  if((j.status === 'scheduled' || j.status === 'in_progress') && me.role === 'owner') acts += '<button class="ghost small" data-jact="cancel" data-j="' + j.id + '">Cancel</button>';
  if(me.role === 'owner') acts += '<button class="ghost small" data-jact="edit" data-j="' + j.id + '">Edit</button>';
  if(me.role === 'owner') acts += '<button class="ghost small" data-jact="del" data-j="' + j.id + '">Delete</button>';
  return acts;
}
function jobCard(j, invoiceJobIds){
  var when = j.scheduled_date ? fmtDateOnly(j.scheduled_date) : 'No date set';
  return '<div class="card"><h3>' + esc(j.title) + (parseFloat(j.amount) > 0 ? ' · ' + money(j.amount) : '') + '</h3>' +
    '<div class="muted">' + esc(custName(j.customer_id)) + ' · ' + when + ' · Tech: ' + esc(techNameOf(j.technician_id)) + (j.service_type ? ' · ' + esc(j.service_type) : '') + '</div>' +
    '<span class="chip">' + esc(j.status.replace('_', ' ')) + '</span>' +
    (j.details ? '<div class="muted">' + esc(j.details) + '</div>' : '') +
    (jobButtons(j, invoiceJobIds) ? '<div class="rowbtns">' + jobButtons(j, invoiceJobIds) + '</div>' : '') + '</div>';
}
function wireJobButtons(scopeEl, list, invoiceJobIds, after){
  Array.prototype.forEach.call(scopeEl.querySelectorAll('[data-jact]'), function(btn){
    btn.addEventListener('click', function(){
      var j = list.filter(function(x){ return x.id === btn.getAttribute('data-j'); })[0];
      if(j) jobAction(j, btn.getAttribute('data-jact')).then(after);
    });
  });
}
function fillJobForm(j){
  editingJobId = j.id;
  $('job-form-title').textContent = 'Edit job';
  $('jf-customer').value = j.customer_id;
  $('jf-title').value = j.title || '';
  $('jf-type').value = j.service_type || '';
  $('jf-amount').value = j.amount != null ? j.amount : '';
  $('jf-date').value = j.scheduled_date || '';
  $('jf-tech').value = j.technician_id || '';
  $('jf-details').value = j.details || '';
  $('btn-job-cancel').classList.remove('hidden');
  showErr('jf-err', '');
  $('job-form-card').scrollIntoView({ behavior: 'smooth', block: 'center' });
}
function resetJobForm(){
  editingJobId = null;
  $('job-form-title').textContent = 'New job';
  $('jf-title').value = ''; $('jf-details').value = ''; $('jf-amount').value = ''; $('jf-type').value = '';
  $('jf-date').value = ''; $('jf-tech').value = '';
  $('btn-job-cancel').classList.add('hidden');
  showErr('jf-err', '');
}
$('btn-job-cancel').addEventListener('click', function(){ resetJobForm(); });
function jobAction(j, act){
  if(act === 'edit'){ fillJobForm(j); return Promise.resolve(); }
  var p;
  if(act === 'start') p = sb.from('jobs').update({ status: 'in_progress' }).eq('id', j.id);
  else if(act === 'cancel') p = sb.from('jobs').update({ status: 'cancelled' }).eq('id', j.id);
  else if(act === 'del'){
    if(!window.confirm('Delete this job? This cannot be undone.')) return Promise.resolve();
    p = sb.from('jobs').delete().eq('id', j.id);
  }
  else if(act === 'invoice'){
    p = sb.from('invoices').insert({ business_id: me.business_id, customer_id: j.customer_id, job_id: j.id, title: j.title, amount: j.amount, status: 'unpaid' });
  }
  else if(act === 'complete') p = completeJob(j.id);
  else return Promise.resolve();
  // Phase 21: a failed job action says so instead of silently
  // re-rendering as if it worked.
  return Promise.resolve(p).then(function(r){
    if(r && r.error) showErr('jf-err', 'That did not save: ' + r.error.message);
    return r;
  });
}
function completeJob(id){
  return sb.from('jobs').update({ status: 'completed', completed_at: new Date().toISOString() }).eq('id', id).select().single().then(function(r){
    if(r.error || !r.data) return;
    var j = r.data;
    if(parseFloat(j.amount) > 0){
      return sb.from('invoices').select('id').eq('job_id', id).limit(1).then(function(inv){
        if(inv.data && inv.data.length) return;
        // Only owners can insert invoices (RLS); for a tech's completion this
        // quietly no-ops and the owner gets a "Create invoice" button instead.
        return sb.from('invoices').insert({ business_id: me.business_id, customer_id: j.customer_id, job_id: id, title: j.title, amount: j.amount, status: 'unpaid' });
      });
    }
  });
}
/* Phase 26: the Office Jobs list is the TECH's work list too.
   A tech sees ALL of their own assigned jobs — every status,
   every date (past due, today, future, dateless) — and nothing
   assigned to anyone else; the owner still sees every job in
   the business. This is display scoping over the already-fetched
   list only: RLS is unchanged and this is not a security
   boundary. The list is also searchable (Phase 18 quotes
   pattern): the full fetch is cached (jobsListCache) and the
   search box + the owner's technician filter re-render it
   client-side with no refetch per keystroke. A tech's search
   runs over their scoped list only, so it can never surface
   another tech's job. */
var jobsListCache = [];
var jobsInvoiceJobIds = {};
// The viewer's membership ids IN this business (jobs'
// technician_id points at a membership/profile id). Normally
// exactly one — the active membership.
function myJobMembershipIds(){
  var ids = memberships.filter(function(m){ return m.business_id === (me && me.business_id); }).map(function(m){ return m.id; });
  return ids.length ? ids : (me ? [me.id] : []);
}
// Pure (harness-exercised): owner → every job; anyone else →
// only jobs assigned to one of the viewer's membership ids,
// across all dates and statuses.
function scopeJobsForViewer(jobs, viewer){
  if(!viewer || viewer.role === 'owner') return jobs.slice();
  var ids = viewer.ids || [];
  return jobs.filter(function(j){ return ids.indexOf(j.technician_id) >= 0; });
}
// Pure (harness-exercised): search haystack for one job —
// title, details, service type, customer name, and status
// (raw and spaced, so "in progress" matches in_progress).
function jobSearchHay(j){
  return ((j.title || '') + '\n' + (j.details || '') + '\n' + (j.service_type || '') + '\n' +
    custName(j.customer_id) + '\n' + (j.status || '') + '\n' + String(j.status || '').replace('_', ' ')).toLowerCase();
}
function jobMatchesSearch(j, query){
  return !query || jobSearchHay(j).indexOf(query) >= 0;
}
// Pure (harness-exercised): f = { query, techId ('' = all,
// 'none' = unassigned) }. The query is normalized here
// (trimmed + lowercased) so callers can't get it wrong.
function filterJobs(jobs, f){
  var q = String((f && f.query) || '').trim().toLowerCase();
  return jobs.filter(function(j){
    if(f.techId === 'none'){ if(j.technician_id) return false; }
    else if(f.techId && j.technician_id !== f.techId) return false;
    return jobMatchesSearch(j, q);
  });
}
function currentJobFilters(){
  return {
    query: ($('jobs-search').value || '').trim().toLowerCase(),
    // The technician filter is owner-only UI; a tech's list is
    // already scoped to their own jobs.
    techId: (me && me.role === 'owner') ? $('jobs-tech-filter').value : ''
  };
}
// Mirror of buildQuoteTechFilter: options from the jobs
// actually present; the selection survives the rebuild.
function buildJobTechFilter(){
  var sel = $('jobs-tech-filter');
  var cur = sel.value;
  var seen = {}, opts = '<option value="">All technicians</option><option value="none">Unassigned</option>';
  jobsListCache.forEach(function(j){
    if(j.technician_id && !seen[j.technician_id]){
      seen[j.technician_id] = true;
      opts += '<option value="' + j.technician_id + '">' + esc(techNameOf(j.technician_id)) + '</option>';
    }
  });
  sel.innerHTML = opts;
  var has = Array.prototype.some.call(sel.options, function(o){ return o.value === cur; });
  sel.value = has ? cur : '';
}
function drawJobsList(){
  $('jobs-tech-filter-wrap').classList.toggle('hidden', !(me && me.role === 'owner'));
  var listEl = $('jobs-list');
  var scoped = scopeJobsForViewer(jobsListCache, { role: me.role, ids: myJobMembershipIds() });
  if(!scoped.length){ listEl.innerHTML = '<div class="card"><p class="muted">' + esc(officeEmptyText('jobs', me.role)) + '</p></div>'; return; }
  var f = currentJobFilters();
  var list = filterJobs(scoped, f);
  if(!list.length){
    var rawQ = ($('jobs-search').value || '').trim();
    var msg = rawQ ? "No jobs match '" + rawQ + "'" : 'No jobs match';
    if(me.role === 'owner' && f.techId) msg += ' for ' + (f.techId === 'none' ? 'Unassigned' : techNameOf(f.techId));
    listEl.innerHTML = '<div class="card"><p class="muted">' + esc(msg + '.') + '</p></div>';
    return;
  }
  var rank = { in_progress: 0, scheduled: 1, completed: 2, cancelled: 3 };
  list.sort(function(a, b){ return ((rank[a.status] != null ? rank[a.status] : 4) - (rank[b.status] != null ? rank[b.status] : 4)) || String(a.scheduled_date || '9999').localeCompare(String(b.scheduled_date || '9999')); });
  listEl.innerHTML = list.map(function(j){ return jobCard(j, jobsInvoiceJobIds); }).join('');
  wireJobButtons(listEl, list, jobsInvoiceJobIds, renderJobs);
}
function renderJobs(){
  Promise.all([
    sb.from('jobs').select('*').eq('business_id', me.business_id).order('created_at', { ascending: false }),
    sb.from('invoices').select('job_id').eq('business_id', me.business_id).not('job_id', 'is', null)
  ]).then(function(res){
    var r = res[0];
    if(r.error){ $('jobs-list').innerHTML = '<div class="card"><p class="muted">Could not load jobs (offline?).</p></div>'; return; }
    jobsListCache = r.data || [];
    jobsInvoiceJobIds = {};
    ((res[1] && res[1].data) || []).forEach(function(i){ jobsInvoiceJobIds[i.job_id] = true; });
    buildJobTechFilter();
    drawJobsList();
  });
}
$('jobs-search').addEventListener('input', drawJobsList);
$('jobs-tech-filter').addEventListener('change', drawJobsList);
$('btn-job-save').addEventListener('click', function(){
  showErr('jf-err','');
  var title = $('jf-title').value.trim();
  if(!$('jf-customer').value){ showErr('jf-err','Add a customer first.'); return; }
  if(!title){ showErr('jf-err','Title is required.'); return; }
  var restoreJob = guardBtn($('btn-job-save'));
  if(!restoreJob) return;
  // Phase 21: editing updates the same job row — its quote link
  // (quote_id) is not in the payload, so it is preserved.
  var payload = {
    customer_id: $('jf-customer').value, title: title,
    details: $('jf-details').value.trim() || null, service_type: $('jf-type').value.trim() || null,
    amount: numOr('jf-amount', 0), scheduled_date: $('jf-date').value || null,
    technician_id: $('jf-tech').value || null
  };
  var req = editingJobId
    ? sb.from('jobs').update(payload).eq('id', editingJobId)
    : sb.from('jobs').insert(Object.assign({ business_id: me.business_id, status: 'scheduled' }, payload));
  req.then(function(r){
    restoreJob();
    if(r.error){ showErr('jf-err', r.error.message); return; }
    resetJobForm();
    renderJobs();
  });
});
function renderRouteJobs(){
  var draw = function(){
    var q = sb.from('jobs').select('*').eq('business_id', me.business_id).eq('scheduled_date', dateKey()).in('status', ['scheduled','in_progress']).order('created_at');
    if(me.role === 'tech') q = q.eq('technician_id', me.id);
    q.then(function(r){
      var list = (r && r.data) || [];
      if(!list.length){ $('route-jobs').innerHTML = ''; return; }
      $('route-jobs').innerHTML = '<h2 class="viewtitle" style="margin-top:18px">Jobs today</h2>' + list.map(function(j){ return jobCard(j, null); }).join('');
      wireJobButtons($('route-jobs'), list, null, renderRoute);
    });
  };
  if(customersCache.length) draw(); else loadCustomersCache().then(draw);
}

/* ----- invoices ----- */
function renderInvoices(){
  sb.from('invoices').select('*').eq('business_id', me.business_id).order('issued_at', { ascending: false }).then(function(r){
    var list = r.data || [];
    if(r.error){ $('invoices-list').innerHTML = '<div class="card"><p class="muted">Could not load invoices (offline?).</p></div>'; return; }
    var unpaid = list.filter(function(i){ return i.status === 'unpaid'; });
    var total = unpaid.reduce(function(s, i){ return s + parseFloat(i.amount || 0); }, 0);
    var html = brandHeaderHtml() + '<div class="card"><h3>Unpaid: ' + money(total) + '</h3><div class="muted">' + unpaid.length + ' unpaid invoice(s)</div></div>';
    if(!list.length) html += '<div class="card"><p class="muted">' + esc(officeEmptyText('invoices', me.role)) + '</p></div>';
    html += list.map(function(i){
      var acts = '';
      if(me.role === 'owner'){
        if(i.status === 'unpaid') acts += '<button class="ghost small" data-iact="paid" data-i="' + i.id + '">Mark paid</button><button class="ghost small" data-iact="void" data-i="' + i.id + '">Void</button>';
        acts += '<button class="ghost small" data-iact="del" data-i="' + i.id + '">Delete</button>';
      }
      return '<div class="card"><h3>' + esc(i.title) + ' · ' + money(i.amount) + '</h3>' +
        '<div class="muted">' + esc(custName(i.customer_id)) + ' · ' + new Date(i.issued_at).toLocaleDateString('en-US') + '</div>' +
        '<span class="chip' + (i.status === 'paid' ? ' done' : (i.status === 'unpaid' ? ' warn' : '')) + '">' + esc(i.status) + '</span>' +
        (acts ? '<div class="rowbtns">' + acts + '</div>' : '') + '</div>';
    }).join('');
    $('invoices-list').innerHTML = html;
    Array.prototype.forEach.call(document.querySelectorAll('[data-iact]'), function(btn){
      btn.addEventListener('click', function(){
        var inv = list.filter(function(x){ return x.id === btn.getAttribute('data-i'); })[0];
        if(!inv) return;
        var act = btn.getAttribute('data-iact');
        var invDone = function(r){
          if(r && r.error){ showErr('inf-err', 'That did not save: ' + r.error.message); return; }
          renderInvoices();
        };
        if(act === 'paid') sb.from('invoices').update({ status: 'paid', paid_at: new Date().toISOString() }).eq('id', inv.id).then(invDone);
        if(act === 'void'){ if(window.confirm('Void this invoice? This cannot be undone.')) sb.from('invoices').update({ status: 'void' }).eq('id', inv.id).then(invDone); }
        if(act === 'del'){ if(window.confirm('Delete this invoice? This cannot be undone.')) sb.from('invoices').delete().eq('id', inv.id).then(invDone); }
      });
    });
  });
}
$('btn-invoice-save').addEventListener('click', function(){
  showErr('inf-err','');
  var title = $('inf-title').value.trim();
  if(!$('inf-customer').value){ showErr('inf-err','Add a customer first.'); return; }
  if(!title){ showErr('inf-err','Title is required.'); return; }
  var restoreInv = guardBtn($('btn-invoice-save'));
  if(!restoreInv) return;
  sb.from('invoices').insert({
    business_id: me.business_id, customer_id: $('inf-customer').value, title: title,
    amount: numOr('inf-amount', 0), status: 'unpaid'
  }).then(function(r){
    restoreInv();
    if(r.error){ showErr('inf-err', r.error.message); return; }
    $('inf-title').value = ''; $('inf-amount').value = '';
    renderInvoices();
  });
});

/* ----- equipment ----- */
$('ef-photo').addEventListener('change', function(){
  var f = ($('ef-photo').files || [])[0];
  equipPhotoBlob = null;
  $('ef-photoprev').innerHTML = '';
  if(!f) return;
  compressImage(f).then(function(blob){
    equipPhotoBlob = blob;
    var img = document.createElement('img');
    img.src = URL.createObjectURL(blob);
    $('ef-photoprev').appendChild(img);
  });
});
$('btn-equip-save').addEventListener('click', function(){
  showErr('ef-err','');
  var name = $('ef-name').value.trim();
  if(!$('ef-customer').value){ showErr('ef-err','Add a customer first.'); return; }
  if(!name){ showErr('ef-err','Name is required.'); return; }
  var restoreEquip = guardBtn($('btn-equip-save'));
  if(!restoreEquip) return;
  var row = {
    business_id: me.business_id, customer_id: $('ef-customer').value, name: name,
    kind: $('ef-kind').value.trim() || null,
    installed_on: $('ef-installed').value || null,
    last_serviced_on: $('ef-last').value || null,
    service_interval_days: parseInt($('ef-interval').value, 10) || 90,
    notes: $('ef-notes').value.trim() || null
  };
  sb.from('equipment').insert(row).select().single().then(function(r){
    if(r.error){ restoreEquip(); showErr('ef-err', r.error.message); return; }
    var saved = r.data;
    var finish = function(photoFailed){
      restoreEquip();
      $('ef-name').value = ''; $('ef-kind').value = ''; $('ef-notes').value = ''; $('ef-photo').value = '';
      $('ef-photoprev').innerHTML = ''; equipPhotoBlob = null;
      renderEquipment();
      // Phase 21: never let a failed photo upload look like a clean save.
      if(photoFailed) showErr('ef-err', 'Saved, but the photo didn\'t upload — edit the equipment to try the photo again.');
    };
    if(equipPhotoBlob){
      var path = me.business_id + '/equipment/' + saved.id + '.jpg';
      sb.storage.from('visit-photos').upload(path, equipPhotoBlob, { contentType: 'image/jpeg' }).then(function(up){
        if(up.error){ finish(true); return; }
        sb.from('equipment').update({ photo_path: path }).eq('id', saved.id).then(function(ur){
          finish(!!(ur && ur.error));
        });
      });
    } else finish(false);
  });
});
function renderEquipment(){
  sb.from('equipment').select('*').eq('business_id', me.business_id).then(function(r){
    var list = r.data || [];
    if(r.error){ $('equip-list').innerHTML = '<div class="card"><p class="muted">Could not load equipment (offline?).</p></div>'; return; }
    if(!list.length){ $('equip-list').innerHTML = '<div class="card"><p class="muted">' + esc(officeEmptyText('equipment', me.role)) + '</p></div>'; return; }
    list.sort(function(a, b){
      var da = dueInfo(a).days, db = dueInfo(b).days;
      return (da == null ? 9999 : da) - (db == null ? 9999 : db);
    });
    $('equip-list').innerHTML = list.map(function(eq){
      var d = dueInfo(eq);
      var acts = '';
      if(me.role === 'owner'){
        acts = '<div class="rowbtns"><button class="ghost small" data-eact="serviced" data-e="' + eq.id + '">Serviced today</button>' +
          '<button class="ghost small" data-eact="cleanjob" data-e="' + eq.id + '">Create clean job</button>' +
          '<button class="ghost small" data-eact="del" data-e="' + eq.id + '">Delete</button></div>';
      }
      return '<div class="card"><h3>' + esc(eq.name) + '</h3>' +
        '<div class="muted">' + esc(custName(eq.customer_id)) + (eq.kind ? ' · ' + esc(eq.kind) : '') + '</div>' +
        '<span class="chip ' + d.cls + '">' + esc(d.label) + '</span>' +
        (eq.last_serviced_on ? '<div class="muted">Last serviced ' + fmtDateOnly(eq.last_serviced_on) + ' · every ' + esc(eq.service_interval_days) + ' days</div>' : '') +
        (eq.photo_path ? '<div class="photoprev"><img data-eqimg="' + eq.id + '" alt="Equipment photo"></div>' : '') +
        (eq.notes ? '<div class="muted">' + esc(eq.notes) + '</div>' : '') + acts + '</div>';
    }).join('');
    list.forEach(function(eq){
      if(!eq.photo_path) return;
      sb.storage.from('visit-photos').createSignedUrl(eq.photo_path, 3600).then(function(s){
        var img = document.querySelector('img[data-eqimg="' + eq.id + '"]');
        if(img && s.data) img.src = s.data.signedUrl;
      });
    });
    Array.prototype.forEach.call(document.querySelectorAll('[data-eact]'), function(btn){
      btn.addEventListener('click', function(){
        var eq = list.filter(function(x){ return x.id === btn.getAttribute('data-e'); })[0];
        if(!eq) return;
        var act = btn.getAttribute('data-eact');
        if(act === 'serviced') sb.from('equipment').update({ last_serviced_on: dateKey() }).eq('id', eq.id).then(renderEquipment);
        if(act === 'del'){ if(window.confirm('Delete this equipment? This cannot be undone.')) sb.from('equipment').delete().eq('id', eq.id).then(renderEquipment); }
        if(act === 'cleanjob'){
          sb.from('jobs').insert({
            business_id: me.business_id, customer_id: eq.customer_id, title: 'Clean ' + eq.name,
            service_type: 'Equipment service', amount: 0, status: 'scheduled', scheduled_date: dateKey(),
            technician_id: (customersCache.filter(function(c){ return c.id === eq.customer_id; })[0] || {}).technician_id || null
          }).then(function(){ setOfficeSection('jobs'); });
        }
      });
    });
  });
}

/* ----- reports ----- */
function renderReports(){
  var weekStart = new Date(); weekStart.setDate(weekStart.getDate() - ((weekStart.getDay() + 6) % 7)); weekStart.setHours(0, 0, 0, 0);
  var bounds = dayBoundsISO();
  Promise.all([
    sb.from('visits').select('id, tech_id').eq('business_id', me.business_id).gte('started_at', weekStart.toISOString()).not('finished_at', 'is', null),
    sb.from('visits').select('id').eq('business_id', me.business_id).gte('started_at', bounds.start).lt('started_at', bounds.end).not('finished_at', 'is', null),
    sb.from('customers').select('id').eq('business_id', me.business_id).eq('active', true),
    sb.from('equipment').select('*').eq('business_id', me.business_id),
    sb.from('invoices').select('amount, status').eq('business_id', me.business_id),
    sb.from('quotes').select('id').eq('business_id', me.business_id).eq('status', 'sent'),
    sb.from('jobs').select('id').eq('business_id', me.business_id).eq('scheduled_date', dateKey()).in('status', ['scheduled','in_progress'])
  ]).then(function(res){
    // Phase 21: any failed query means the tiles would be made-up
    // zeros — say so instead of rendering them.
    if(res.some(function(r){ return !r || r.error; })){
      $('reports-wrap').innerHTML = '<div class="card"><p class="muted">Couldn\'t load reports — check your connection and try again.</p></div>';
      return;
    }
    var weekVisits = (res[0] && res[0].data) || [];
    var todayVisits = (res[1] && res[1].data) || [];
    var custCount = ((res[2] && res[2].data) || []).length;
    var equip = (res[3] && res[3].data) || [];
    var invs = (res[4] && res[4].data) || [];
    var sentQuotes = ((res[5] && res[5].data) || []).length;
    var jobsToday = ((res[6] && res[6].data) || []).length;
    var unpaid = invs.filter(function(i){ return i.status === 'unpaid'; });
    var unpaidTotal = unpaid.reduce(function(s, i){ return s + parseFloat(i.amount || 0); }, 0);
    var overdue = equip.filter(function(e){ var d = dueInfo(e); return d.days != null && d.days < 0; });
    var dueSoon = equip.filter(function(e){ var d = dueInfo(e); return d.days != null && d.days >= 0 && d.days <= 7; });
    var perTech = {};
    weekVisits.forEach(function(v){ perTech[v.tech_id] = (perTech[v.tech_id] || 0) + 1; });
    var techRows = Object.keys(perTech).map(function(id){
      return '<div class="muted">' + esc(techNameOf(id)) + ': ' + perTech[id] + ' visit(s) this week</div>';
    }).join('');
    var overdueRows = overdue.map(function(e){
      return '<div class="muted">• ' + esc(e.name) + ' — ' + esc(custName(e.customer_id)) + ' (' + esc(dueInfo(e).label) + ')</div>';
    }).join('');
    $('reports-wrap').innerHTML =
      '<div class="stats">' +
      '<div class="stat"><div class="n">' + todayVisits.length + '</div><div class="l">Visits today</div></div>' +
      '<div class="stat"><div class="n">' + weekVisits.length + '</div><div class="l">Visits this week</div></div>' +
      '<div class="stat"><div class="n">' + custCount + '</div><div class="l">Active customers</div></div>' +
      '<div class="stat"><div class="n">' + jobsToday + '</div><div class="l">Jobs scheduled today</div></div>' +
      '<div class="stat"><div class="n">' + money(unpaidTotal) + '</div><div class="l">Unpaid invoices (' + unpaid.length + ')</div></div>' +
      '<div class="stat"><div class="n">' + sentQuotes + '</div><div class="l">Quotes sent, awaiting approval</div></div>' +
      '<div class="stat"><div class="n">' + overdue.length + '</div><div class="l">Equipment overdue</div></div>' +
      '<div class="stat"><div class="n">' + dueSoon.length + '</div><div class="l">Equipment due within 7 days</div></div>' +
      '</div>' +
      (techRows ? '<div class="card" style="margin-top:12px"><h3>This week by technician</h3>' + techRows + '</div>' : '') +
      (overdueRows ? '<div class="card"><h3>Overdue equipment</h3>' + overdueRows + '</div>' : '');
  });
}

/* ----- Phase 40: tech scorecards -----
   Automatically derived from data ChemFlow already captures —
   NO new data entry, no new fields or forms, and no changes to
   the check-in/visit flow. Every definition is the app's own:
   - A visit is COMPLETED when finished_at is set (the rule
     loadCompletedVisitKeys, customerStatus and Reports all use),
     bucketed by the local date of started_at.
   - A stop is DUE on each of the customer's service occurrences
     in the period (serviceOccurrences — the plan-aware stepping
     the route's isServiceOccurrence test uses, clipped to the
     plan's start/end window the way serviceDueInfo clips it),
     and a due stop counts as completed when a completed visit by
     the assigned tech lands inside the app's cover window
     [due, due+6] — the window serviceItemFor uses to decide a
     pool is covered.
   - Attribution is visits.tech_id (the membership that checked
     in; doCheckin stamps me.id). Due stops follow the customer's
     CURRENT assignment (customers.technician_id) — ChemFlow
     keeps no assignment history, so past stops follow it too.
   The math is pure (exercised in Node); the loader is one
   bounded query (the period window, max 30 days). */
var scorecardPeriod = '30d'; // '30d' (default) | 'week'
// Pure: the period window. 'week' starts on Monday (the
// renderReports week convention); '30d' is today plus the 29
// days before it. Both end TODAY — a stop due later this week
// is not yet due and never counts against a tech.
function scorecardPeriodBounds(period, now){
  var end = dayStartOf(now || new Date());
  var start = new Date(end);
  if(period === 'week') start.setDate(start.getDate() - ((start.getDay() + 6) % 7));
  else start.setDate(start.getDate() - 29);
  return { start: start, end: end, period: period === 'week' ? 'week' : '30d' };
}
// Pure: this customer's due dates inside the period — the
// serviceOccurrences stepping, clipped to the plan's own
// start/end window. A customer with no usable service_day has
// no due stops (serviceOccurrences returns []), never a guess.
function scorecardDueDates(c, bounds){
  if(!c) return [];
  var startD = c.service_start ? parseDateOnly(c.service_start) : null;
  var endD = c.service_end ? parseDateOnly(c.service_end) : null;
  return serviceOccurrences(c, bounds.start, bounds.end).filter(function(o){
    if(startD && o < startD) return false;
    if(endD && o > endD) return false;
    return true;
  });
}
// Pure: minutes since local midnight for an ISO timestamp, or
// null when it doesn't parse.
function minutesOfDay(iso){
  if(!iso) return null;
  var d = new Date(iso);
  if(isNaN(d.getTime())) return null;
  return d.getHours() * 60 + d.getMinutes() + d.getSeconds() / 60;
}
// Pure: a mean time-of-day as a clock time ("9:42 AM"); "—" when
// there is nothing to average — an honest blank, not midnight.
function fmtClockMinutes(mins){
  if(mins == null || !isFinite(mins)) return '—';
  var total = Math.round(mins);
  var h24 = Math.floor(total / 60) % 24, m = total % 60;
  var suffix = h24 < 12 ? 'AM' : 'PM';
  var h = h24 % 12; if(h === 0) h = 12;
  return h + ':' + (m < 10 ? '0' : '') + m + ' ' + suffix;
}
// Pure: a mean duration as "24 min" / "1 h 5 min"; "—" when no
// visit in the period had both a check-in and a check-out.
function fmtDurationMinutes(mins){
  if(mins == null || !isFinite(mins)) return '—';
  var total = Math.round(mins);
  if(total < 60) return total + ' min';
  var h = Math.floor(total / 60), m = total % 60;
  return m ? h + ' h ' + m + ' min' : h + ' h';
}
// Pure: one tech's scorecard over the period. visits = the
// business's visits in the period window (the loader bounds
// them); customers = the active customers (assignment +
// schedules). Returns counts and means; every mean is null
// (rendered "—") when its sample is empty.
function computeScorecard(techId, visits, customers, bounds){
  var startKey = dateKeyOf(bounds.start), endKey = dateKeyOf(bounds.end);
  function inPeriod(v){
    if(!v || !v.started_at) return false;
    var t = Date.parse(v.started_at);
    if(isNaN(t)) return false;
    var k = dateKeyOf(new Date(t));
    return k >= startKey && k <= endKey;
  }
  var mine = (visits || []).filter(function(v){ return v && v.tech_id === techId && inPeriod(v); });
  var completed = mine.filter(function(v){ return !!v.finished_at; });
  // Due stops + coverage, per assigned customer. Coverage uses
  // the app's own rule: a completed visit by this tech whose
  // started_at date lands in [due, due+6] covers the stop.
  var due = 0, covered = 0;
  (customers || []).forEach(function(c){
    if(!c || c.technician_id !== techId) return;
    var keys = [];
    completed.forEach(function(v){ if(v.customer_id === c.id) keys.push(dateKeyOf(new Date(v.started_at))); });
    scorecardDueDates(c, bounds).forEach(function(o){
      due++;
      var dk = dateKeyOf(o), ek = dateKeyOf(addDaysTo(o, 6));
      var hit = keys.some(function(k){ return k >= dk && k <= ek; });
      if(hit) covered++;
    });
  });
  // Average arrival: mean check-in time-of-day over the period's
  // completed (serviced) visits.
  var arrivals = [];
  completed.forEach(function(v){
    var m = minutesOfDay(v.started_at);
    if(m != null) arrivals.push(m);
  });
  // Average duration: check-out minus check-in, only where both
  // exist and the pair is sane. Visits with no check-out (still
  // open) are excluded from the mean and COUNTED, never faked.
  var durs = [], noCheckout = 0;
  mine.forEach(function(v){
    if(!v.finished_at){ noCheckout++; return; }
    var s = Date.parse(v.started_at), f = Date.parse(v.finished_at);
    if(isNaN(s) || isNaN(f) || f < s){ noCheckout++; return; }
    durs.push((f - s) / 60000);
  });
  function mean(xs){ return xs.length ? xs.reduce(function(a, b){ return a + b; }, 0) / xs.length : null; }
  return {
    techId: techId,
    visitsCompleted: completed.length,
    dueCount: due,
    coveredCount: covered,
    completionRate: due ? Math.round(covered / due * 100) : null,
    avgArrivalMin: mean(arrivals),
    avgDurationMin: mean(durs),
    durationVisits: durs.length,
    noCheckoutCount: noCheckout
  };
}
// Pure: whose scorecards the viewer sees — the owner gets one
// card per technician on the team; a tech gets ONLY their own
// (the Phase 26 jobs scoping rule, applied to scorecards).
// Display scoping over data already loaded; RLS is unchanged.
function scorecardProfilesForViewer(profiles, viewer){
  if(!viewer) return [];
  var techs = (profiles || []).filter(function(p){ return p && p.role === 'tech'; });
  techs.sort(function(a, b){
    return String(a.name || a.email || '').localeCompare(String(b.name || b.email || ''));
  });
  if(viewer.role === 'owner') return techs;
  return techs.filter(function(p){ return p.id === viewer.id; });
}
// Pure: one scorecard's HTML (name resolved by the caller).
function scorecardCardHtml(card, techName){
  var rate = card.completionRate == null ? '—' : card.completionRate + '%';
  var html = '<div class="card"><h3>' + esc(techName) + '</h3>' +
    '<div class="stats">' +
    '<div class="stat"><div class="n">' + card.visitsCompleted + '</div><div class="l">Visits completed</div></div>' +
    '<div class="stat"><div class="n">' + card.dueCount + '</div><div class="l">Stops due</div></div>' +
    '<div class="stat"><div class="n">' + rate + '</div><div class="l">Completion rate</div></div>' +
    '<div class="stat"><div class="n">' + esc(fmtClockMinutes(card.avgArrivalMin)) + '</div><div class="l">Avg arrival</div></div>' +
    '<div class="stat"><div class="n">' + esc(fmtDurationMinutes(card.avgDurationMin)) + '</div><div class="l">Avg visit length</div></div>' +
    '</div>';
  if(card.dueCount) html += '<div class="muted" style="margin-top:8px">' + card.coveredCount + ' of ' + card.dueCount + ' due stop(s) completed.</div>';
  if(card.noCheckoutCount) html += '<div class="muted">' + card.noCheckoutCount + ' visit(s) had no check-out recorded — left out of the average visit length.</div>';
  return html + '</div>';
}
function scorecardToggleHtml(){
  return '<div class="pills">' +
    '<button data-scperiod="week"' + (scorecardPeriod === 'week' ? ' class="active"' : '') + '>This week</button>' +
    '<button data-scperiod="30d"' + (scorecardPeriod === '30d' ? ' class="active"' : '') + '>Last 30 days</button></div>';
}
function wireScorecardToggle(){
  Array.prototype.forEach.call(document.querySelectorAll('[data-scperiod]'), function(b){
    b.addEventListener('click', function(){
      scorecardPeriod = b.getAttribute('data-scperiod');
      renderScorecards();
    });
  });
}
function renderScorecards(){
  var wrap = $('scorecards-wrap');
  if(!wrap || !me) return;
  var bounds = scorecardPeriodBounds(scorecardPeriod, new Date());
  wrap.innerHTML = scorecardToggleHtml() + '<div class="card"><p class="muted">Loading scorecards…</p></div>';
  wireScorecardToggle();
  // ONE bounded query: this period's visits for the business
  // (30 days max). Customers come from the Office cache
  // (loadCustomersCache runs in renderOffice before any section
  // renders); profiles from profilesMap.
  sb.from('visits').select('id, tech_id, customer_id, started_at, finished_at')
    .eq('business_id', me.business_id)
    .gte('started_at', bounds.start.toISOString()).lt('started_at', addDaysTo(bounds.end, 1).toISOString())
    .then(function(r){
      // Phase 21 rule (as in Reports): a failed query means the
      // numbers would be made-up zeros — say so instead.
      if(!r || r.error){
        wrap.innerHTML = scorecardToggleHtml() + '<div class="card"><p class="muted">Couldn\'t load scorecards — check your connection and try again.</p></div>';
        wireScorecardToggle();
        return;
      }
      var techs = scorecardProfilesForViewer(Object.keys(profilesMap).map(function(id){ return profilesMap[id]; }), me);
      if(!techs.length){
        wrap.innerHTML = scorecardToggleHtml() + '<div class="card"><p class="muted">' +
          (me.role === 'owner' ? 'No technicians on the team yet.' : 'No scorecard to show yet.') + '</p></div>';
        wireScorecardToggle();
        return;
      }
      var visits = r.data || [];
      wrap.innerHTML = scorecardToggleHtml() + techs.map(function(p){
        return scorecardCardHtml(computeScorecard(p.id, visits, customersCache, bounds), techNameOf(p.id));
      }).join('');
      wireScorecardToggle();
    });
}

/* ----- Phase 42: inventory + chemical cost tracking -----
   Office → Inventory, near the bottom of the Office tab
   (Carter, 2026-12-08; Pool Brain parity item 3). Two halves:
   (1) a CATALOG of the chemicals the business stocks — name,
   the unit it is priced per, cost per unit, quantity on hand —
   kept in public.inventory_items (phase42.sql) and edited by
   the OWNER by hand; (2) a COST REPORT that prices what techs
   already log on visits against that catalog.
   The visit data consumed is the REAL Phase 5 shape:
   public.visit_chemicals rows { visit_id, chemical, amount,
   unit }, written replace-on-save by the visit details flow
   (the check-in form's three known chemicals — 'Acid',
   'Chlorine', 'Alkalinity increaser' — plus free-text custom
   names; units come from the form's selects: 'fl oz', 'oz',
   'lbs', 'gal'). The dosing calculator feeds the same rows via
   applyDoseCalc → collectChemicals, so calculator-dosed visits
   price here too with no extra work.
   MATCHING (honest, never guessed): an entry prices when a
   catalog item has the same name (trimmed, case-insensitive)
   AND the entry's unit equals the item's unit (trimmed,
   case-insensitive). Cost = amount × cost_per_unit. Anything
   else — unknown name, or a unit that differs with no honest
   conversion — lands in the report's "Not counted yet" list
   with its amounts, never silently dropped.
   PERIOD: the Phase 40 toggle and bounds ('week' = Monday
   start, '30d' = today + the 29 days before), visits bucketed
   by the local date of started_at. A visit's chemical entries
   count whether or not the visit was checked out: a saved
   entry is a deliberate record of chemicals used.
   STOCK: owner-manual ONLY. Visit saves never decrement
   quantity_on_hand — the details save replaces a visit's
   chemical rows wholesale, so auto-decrement would
   double-count on every re-save, and the store has no
   idempotency key to make it safe.
   OWNER / TECH: costs are employer financial data. Owners
   query inventory_items directly (owner-only RLS). Techs
   never touch that table — their stock view comes from the
   inventory_stock_list() RPC, whose output has no cost column
   at all — and they never see the report, the form, or any
   price. Every write function below refuses for techs before
   any database call (the saveBodyDetails pattern).
   AMENDMENT (Carter, 2026-12-08, later the same day) — the
   tension, resolved: Carter moved the customer RANKING out of
   this section (the Office report keeps the catalog, the
   business total, and the unmatched list) and granted techs
   two SPECIFIC per-customer figures for their OWN assigned
   customers: (1) the Routes directory can sort by chemical
   cost (Last 30 days), showing each customer's period total;
   (2) the customer page's bottom card, "Average monthly
   chemical cost" (last 90 days). The amendment wins for those
   two figures ONLY — catalog prices and the business-wide
   total stay owner-only. Both figures come from the
   customer_chem_costs() RPC (phase42.sql): a security-definer
   aggregate that returns per-customer totals (never a price)
   and scopes a tech caller to their assigned customers
   server-side, so the grant cannot widen. The pure ordering
   and averaging live below (sortDirRowsByChemCost,
   avgMonthlyChemCost) and are exercised in Node. */
var inventoryPeriod = '30d'; // '30d' (default) | 'week'
var inventoryEditId = null;  // catalog item loaded in the form, or null when adding
var inventoryItems = [];     // the owner's catalog (never loaded for a tech)

// Pure: catalog matching keys — names and units compare
// trimmed and case-insensitive, so ' chlorine ' logged on a
// visit still finds the 'Chlorine' the owner priced.
function chemNameKey(name){ return String(name == null ? '' : name).trim().toLowerCase(); }
function chemUnitKey(unit){ return String(unit == null ? '' : unit).trim().toLowerCase(); }
// Pure: cents rounding, so ranked rows always add up to the
// business total shown above them.
function roundCents(n){ return Math.round((parseFloat(n) || 0) * 100) / 100; }
// Pure: a quantity for display — 2.50 shows as 2.5, 120 as 120.
function fmtQty(n){
  var v = parseFloat(n);
  if(isNaN(v)) return '0';
  return String(parseFloat(v.toFixed(2)));
}
// Pure: the chemical cost report. items = catalog rows
// { name, unit, cost_per_unit }; visits = the period query's
// rows { id, customer_id, started_at }; chemRows =
// visit_chemicals rows { visit_id, chemical, amount, unit }
// for those visits; customers = the active customers
// { id, name } (the Office cache). Per-customer costs are
// aggregated for EVERY customer (zero-cost included) and for
// visits whose customer is no longer active ('Inactive
// customer'), so the business total is the whole business's
// matched spend — nothing priced is left out of it. (The
// per-customer rows were the Office ranking until the
// amendment moved ranking to the Routes sort, which runs on
// the customer_chem_costs RPC; the rows remain the total's
// audit trail and are still exercised in Node.)
function computeChemCostReport(items, visits, chemRows, customers, bounds){
  var startKey = dateKeyOf(bounds.start), endKey = dateKeyOf(bounds.end);
  var visitCust = {}, entries = 0;
  (visits || []).forEach(function(v){
    if(!v || !v.started_at) return;
    var t = Date.parse(v.started_at);
    if(isNaN(t)) return;
    var k = dateKeyOf(new Date(t));
    if(k >= startKey && k <= endKey) visitCust[v.id] = v.customer_id;
  });
  var byName = {};
  (items || []).forEach(function(it){
    var k = chemNameKey(it && it.name);
    if(k && !byName[k]) byName[k] = it; // first item wins; the form refuses duplicate names
  });
  var perCust = {}, unmatched = {};
  (chemRows || []).forEach(function(row){
    if(!row || !(row.visit_id in visitCust)) return;
    entries++;
    var custId = visitCust[row.visit_id];
    var rec = perCust[custId] || (perCust[custId] = { cost: 0, visits: {} });
    rec.visits[row.visit_id] = true;
    var amt = parseFloat(row.amount); if(isNaN(amt)) amt = 0;
    var item = byName[chemNameKey(row.chemical)];
    if(item && chemUnitKey(row.unit) === chemUnitKey(item.unit)){
      rec.cost += amt * (parseFloat(item.cost_per_unit) || 0);
    } else {
      var uk = chemNameKey(row.chemical) + '|' + chemUnitKey(row.unit);
      var u = unmatched[uk];
      if(!u){
        u = unmatched[uk] = {
          name: String(row.chemical == null ? '' : row.chemical).trim(),
          unit: String(row.unit == null ? '' : row.unit).trim(),
          amount: 0, rows: 0,
          reason: item ? 'unit' : 'name',
          catalogUnit: item ? item.unit : null
        };
      }
      u.amount += amt; u.rows++;
    }
  });
  var seen = {}, rows = [];
  (customers || []).forEach(function(c){
    if(!c) return;
    seen[c.id] = true;
    var rec = perCust[c.id];
    rows.push({ customerId: c.id, name: c.name, cost: rec ? roundCents(rec.cost) : 0, visits: rec ? Object.keys(rec.visits).length : 0 });
  });
  Object.keys(perCust).forEach(function(id){
    if(seen[id]) return;
    var rec = perCust[id];
    rows.push({ customerId: id, name: 'Inactive customer', cost: roundCents(rec.cost), visits: Object.keys(rec.visits).length });
  });
  rows.sort(function(a, b){
    if(b.cost !== a.cost) return b.cost - a.cost;
    return String(a.name).localeCompare(String(b.name));
  });
  var total = 0;
  rows.forEach(function(r){ total += r.cost; });
  var un = Object.keys(unmatched).map(function(k){
    var u = unmatched[k];
    return { name: u.name, unit: u.unit, amount: roundCents(u.amount), rows: u.rows, reason: u.reason, catalogUnit: u.catalogUnit };
  });
  un.sort(function(a, b){ return String(a.name).localeCompare(String(b.name)); });
  return { rows: rows, total: roundCents(total), unmatched: un, entries: entries };
}
// Pure: the period toggle (Phase 40's control, same labels).
function inventoryToggleHtml(){
  return '<div class="pills">' +
    '<button data-invperiod="week"' + (inventoryPeriod === 'week' ? ' class="active"' : '') + '>This week</button>' +
    '<button data-invperiod="30d"' + (inventoryPeriod === '30d' ? ' class="active"' : '') + '>Last 30 days</button></div>';
}
// Pure: the cost report's HTML. money() formats; every name is
// escaped. AMENDMENT: no customer ranking here — the ranking
// moved to the Routes directory sort; this card carries the
// business total, and the unmatched list below does the rest.
function chemCostReportHtml(report, period){
  var h = '<div class="card"><h3>Chemical costs — ' + (period === 'week' ? 'This week' : 'Last 30 days') + '</h3>' +
    '<div class="stats"><div class="stat"><div class="n">' + money(report.total) + '</div><div class="l">Total chemical cost</div></div></div>';
  if(report.entries === 0){
    h += '<p class="muted">No chemicals were logged on visits in this period, so there is nothing to price yet.</p>';
  } else {
    h += '<p class="muted">To see which customers cost the most, open the Routes list and sort it by chemical cost.</p>';
  }
  h += '</div>';
  if(report.unmatched.length){
    h += '<div class="card"><h3>Not counted yet</h3>' +
      '<p class="muted">These were logged on visits but are not priced. Add the chemical to your stock list below with the same name and unit — or fix the unit there — and it will count here.</p>' +
      report.unmatched.map(function(u){
        var why = u.reason === 'unit' ? ' <span class="muted">(your stock list prices ' + esc(u.name) + ' per ' + esc(u.catalogUnit) + ')</span>' : '';
        return '<div class="muted">• ' + esc(u.name) + ' — ' + esc(fmtQty(u.amount)) + ' ' + esc(u.unit) +
          ' across ' + u.rows + ' log entr' + (u.rows === 1 ? 'y' : 'ies') + why + '</div>';
      }).join('') + '</div>';
  }
  return h;
}
// Pure: one catalog item's card (owner view — price shown).
function inventoryItemCardHtml(item){
  return '<div class="card"><h3>' + esc(item.name) + '</h3>' +
    '<div class="muted">' + esc(fmtQty(item.quantity_on_hand)) + ' ' + esc(item.unit) + ' on hand · ' + money(item.cost_per_unit) + ' per ' + esc(item.unit) + '</div>' +
    '<div class="rowbtns">' +
    '<button class="ghost small" data-invact="minus" data-inv="' + item.id + '">- 1</button>' +
    '<button class="ghost small" data-invact="plus" data-inv="' + item.id + '">+ 1</button>' +
    '<button class="ghost small" data-invact="edit" data-inv="' + item.id + '">Edit</button>' +
    '<button class="ghost small" data-invact="del" data-inv="' + item.id + '">Delete</button></div></div>';
}
// Pure: the add/edit form card. In edit mode the fields come
// prefilled from the item inventoryEditId names.
function inventoryFormHtml(){
  var item = null;
  if(inventoryEditId) item = inventoryItems.filter(function(x){ return x.id === inventoryEditId; })[0] || null;
  var v = function(x){ return item ? esc(x == null ? '' : x) : ''; };
  return '<div class="card" id="inv-form-card"><h3>' + (item ? 'Edit chemical' : 'Add a chemical you stock') + '</h3>' +
    '<div class="err" id="inv-err"></div>' +
    '<label>Name</label><input id="inv-name" type="text" placeholder="e.g. Chlorine" value="' + v(item && item.name) + '">' +
    '<div class="grid2"><div><label>Unit it is priced per</label><input id="inv-unit" type="text" list="inv-units" placeholder="e.g. lbs" value="' + v(item && item.unit) + '">' +
    '<datalist id="inv-units"><option value="fl oz"></option><option value="oz"></option><option value="lbs"></option><option value="gal"></option><option value="tablet"></option><option value="each"></option></datalist></div>' +
    '<div><label>Cost per unit ($)</label><input id="inv-cost" type="number" step="0.01" min="0" inputmode="decimal" value="' + v(item && item.cost_per_unit) + '"></div></div>' +
    '<label>Quantity on hand</label><input id="inv-qty" type="number" step="any" min="0" inputmode="decimal" value="' + v(item && item.quantity_on_hand) + '">' +
    '<div class="rowbtns"><button class="primary" id="btn-inv-save">' + (item ? 'Save changes' : 'Add to stock') + '</button>' +
    (item ? '<button class="ghost" id="btn-inv-cancel">Cancel edit</button>' : '') + '</div>' +
    '<p class="muted">Use the same name and unit your technicians pick on a visit (Acid, Chlorine, Alkalinity increaser, or a custom name) so logged chemicals price automatically.</p></div>';
}
// Pure: form + item list (owner catalog half of the section).
function inventoryCatalogHtml(){
  var h = inventoryFormHtml();
  if(!inventoryItems.length){
    return h + '<div class="card"><p class="muted">Nothing stocked yet. Add the chemicals you use, with what each one costs, and ChemFlow will price what your technicians log on visits.</p></div>';
  }
  return h + inventoryItems.map(inventoryItemCardHtml).join('');
}
// Pure: the TECHNICIAN stock view — names and quantities only.
// Its rows come from inventory_stock_list(), which returns no
// cost column, so there is no price in this data to hide.
function techStockHtml(rows){
  var h = '<div class="card"><h3>Chemicals in stock</h3>';
  if(!rows.length) h += '<p class="muted">Nothing stocked yet — your employer keeps the stock list.</p>';
  else h += rows.map(function(r){
    return '<div class="stepitem"><span style="flex:1"><strong>' + esc(r.name) + '</strong></span>' +
      '<span>' + esc(fmtQty(r.quantity_on_hand)) + ' ' + esc(r.unit) + ' on hand</span></div>';
  }).join('');
  return h + '<p class="muted">Your employer manages the stock list and the costs.</p></div>';
}
/* Owner-only writes — enforced here AND by the owner-only RLS
   policies in phase42.sql. A tech never reaches a write: the
   form never renders for them and these refuse up front. */
function saveInventoryItem(id, row){
  if(!me || me.role !== 'owner') return Promise.resolve({ error: { message: 'Only the business owner can change the stock list.' }, refused: true });
  if(id){
    var upd = { name: row.name, unit: row.unit, cost_per_unit: row.cost_per_unit, quantity_on_hand: row.quantity_on_hand, updated_at: new Date().toISOString() };
    return sb.from('inventory_items').update(upd).eq('id', id);
  }
  return sb.from('inventory_items').insert(row);
}
function deleteInventoryItem(id){
  if(!me || me.role !== 'owner') return Promise.resolve({ error: { message: 'Only the business owner can change the stock list.' }, refused: true });
  return sb.from('inventory_items').delete().eq('id', id);
}
function adjustInventoryItem(item, delta){
  if(!me || me.role !== 'owner' || !item) return;
  var cur = parseFloat(item.quantity_on_hand) || 0;
  var next = Math.max(0, cur + delta); // on hand never goes below zero
  if(next === cur) return;
  sb.from('inventory_items').update({ quantity_on_hand: next, updated_at: new Date().toISOString() }).eq('id', item.id).then(function(r){
    if(r && r.error) return;
    loadInventoryItems().then(function(){ renderInventoryCatalog(); });
  });
}
function loadInventoryItems(){
  return sb.from('inventory_items').select('*').eq('business_id', me.business_id).order('name').then(function(r){
    if(!r || r.error) return false;
    inventoryItems = r.data || [];
    return true;
  });
}
function renderInventory(){
  var wrap = $('inventory-wrap');
  if(!wrap || !me) return;
  if(me.role !== 'owner'){
    // Technician path: stock levels only, via the RPC whose
    // output has no cost column. No form, no report, no prices.
    wrap.innerHTML = '<div class="card"><p class="muted">Loading stock…</p></div>';
    sb.rpc('inventory_stock_list').then(function(r){
      if(!r || r.error){
        wrap.innerHTML = '<div class="card"><p class="muted">Couldn\'t load stock — check your connection and try again.</p></div>';
        return;
      }
      wrap.innerHTML = techStockHtml(r.data || []);
    });
    return;
  }
  wrap.innerHTML = '<div id="inv-toggle">' + inventoryToggleHtml() + '</div><div id="inv-report"></div><div id="inv-catalog"></div>';
  wireInventoryToggle();
  loadInventoryItems().then(function(ok){
    if(!ok){
      // Phase 21 rule: a failed load is said out loud, never
      // rendered as an empty catalog with made-up zeros.
      var cat = $('inv-catalog');
      if(cat) cat.innerHTML = '<div class="card"><p class="muted">Couldn\'t load your stock list — check your connection and try again.</p></div>';
      return;
    }
    renderInventoryCatalog();
    renderInventoryReport();
  });
}
function wireInventoryToggle(){
  Array.prototype.forEach.call(document.querySelectorAll('[data-invperiod]'), function(b){
    b.addEventListener('click', function(){
      inventoryPeriod = b.getAttribute('data-invperiod');
      var t = $('inv-toggle');
      if(t){ t.innerHTML = inventoryToggleHtml(); wireInventoryToggle(); }
      renderInventoryReport(); // the catalog + form are left exactly as they are
    });
  });
}
function renderInventoryReport(){
  var box = $('inv-report');
  if(!box || !me || me.role !== 'owner') return; // the report is owner-only; techs never query for it
  var bounds = scorecardPeriodBounds(inventoryPeriod, new Date());
  box.innerHTML = '<div class="card"><p class="muted">Loading chemical costs…</p></div>';
  // Bounded like scorecards: this period's visits, then the
  // chemical rows logged on exactly those visits.
  sb.from('visits').select('id, customer_id, started_at, finished_at')
    .eq('business_id', me.business_id)
    .gte('started_at', bounds.start.toISOString()).lt('started_at', addDaysTo(bounds.end, 1).toISOString())
    .then(function(r){
      if(!r || r.error){
        box.innerHTML = '<div class="card"><p class="muted">Couldn\'t load chemical costs — check your connection and try again.</p></div>';
        return;
      }
      var visits = r.data || [];
      if(!visits.length){
        box.innerHTML = chemCostReportHtml(computeChemCostReport(inventoryItems, [], [], customersCache, bounds), bounds.period);
        return;
      }
      var ids = visits.map(function(v){ return v.id; });
      sb.from('visit_chemicals').select('visit_id, chemical, amount, unit')
        .eq('business_id', me.business_id).in('visit_id', ids)
        .then(function(cr){
          if(!cr || cr.error){
            box.innerHTML = '<div class="card"><p class="muted">Couldn\'t load chemical costs — check your connection and try again.</p></div>';
            return;
          }
          box.innerHTML = chemCostReportHtml(computeChemCostReport(inventoryItems, visits, cr.data || [], customersCache, bounds), bounds.period);
        });
    });
}
function renderInventoryCatalog(){
  var box = $('inv-catalog');
  if(!box || !me || me.role !== 'owner') return;
  box.innerHTML = inventoryCatalogHtml();
  $('btn-inv-save').addEventListener('click', saveInventoryFromForm);
  var cancel = $('btn-inv-cancel');
  if(cancel) cancel.addEventListener('click', function(){ inventoryEditId = null; renderInventoryCatalog(); });
  Array.prototype.forEach.call(box.querySelectorAll('[data-invact]'), function(btn){
    btn.addEventListener('click', function(){
      var item = inventoryItems.filter(function(x){ return x.id === btn.getAttribute('data-inv'); })[0];
      if(!item) return;
      var act = btn.getAttribute('data-invact');
      if(act === 'edit'){ inventoryEditId = item.id; renderInventoryCatalog(); var fc = $('inv-form-card'); if(fc) fc.scrollIntoView(); }
      if(act === 'del'){
        if(window.confirm('Remove ' + item.name + ' from your stock list? Chemicals already logged on visits stay logged — they just stop pricing.')){
          deleteInventoryItem(item.id).then(function(r){
            if(r && r.error) return;
            if(inventoryEditId === item.id) inventoryEditId = null;
            loadInventoryItems().then(function(){ renderInventoryCatalog(); renderInventoryReport(); });
          });
        }
      }
      if(act === 'plus') adjustInventoryItem(item, 1);
      if(act === 'minus') adjustInventoryItem(item, -1);
    });
  });
}
function saveInventoryFromForm(){
  showErr('inv-err', '');
  var name = $('inv-name').value.trim();
  var unit = $('inv-unit').value.trim();
  if(!name){ showErr('inv-err', 'Give the chemical a name.'); return; }
  if(!unit){ showErr('inv-err', 'Enter the unit it is priced per (like lbs or fl oz).'); return; }
  var cost = parseFloat($('inv-cost').value);
  if(isNaN(cost) || cost < 0){ showErr('inv-err', 'Enter what it costs per ' + unit + ' (0 if it is free).'); return; }
  var qty = parseFloat($('inv-qty').value);
  if(isNaN(qty)) qty = 0;
  if(qty < 0){ showErr('inv-err', 'Quantity on hand can\'t be negative.'); return; }
  // One catalog row per name: matching prices visit logs by
  // name, so a duplicate name would make the price ambiguous.
  var dupe = inventoryItems.filter(function(x){ return x.id !== inventoryEditId && chemNameKey(x.name) === chemNameKey(name); })[0];
  if(dupe){ showErr('inv-err', 'You already stock "' + dupe.name + '" — edit that one instead, so visit logs price against one item.'); return; }
  var restore = guardBtn($('btn-inv-save'));
  if(!restore) return;
  var row = { business_id: me.business_id, name: name, unit: unit, cost_per_unit: cost, quantity_on_hand: qty };
  saveInventoryItem(inventoryEditId, row).then(function(r){
    restore();
    if(r && r.error){ showErr('inv-err', r.error.message || 'Could not save — try again.'); return; }
    inventoryEditId = null;
    loadInventoryItems().then(function(){ renderInventoryCatalog(); renderInventoryReport(); });
  });
}

/* ----- Phase 42 amendment: Routes cost sort + customer-page
   average (Carter, 2026-12-08) -----
   The two tech-granted figures. Both read from the
   customer_chem_costs() RPC (phase42.sql), which prices with
   the same matching rule as the Office report and scopes a
   tech caller to their assigned customers server-side. The
   app never prices these client-side: the catalog is
   owner-only, so a tech's browser could not compute them even
   if it wanted to — it can only display the aggregates the
   RPC hands back. */
var dirSortMode = 'service'; // 'service' (the Phase 24 tiers) | 'chemcost'
var dirChemCosts = null;     // customer_id -> Last-30-days matched total; null = not loaded
var dirChemCostFailed = false;
var dirChemCostSeq = 0;      // load generation; stale RPC returns are dropped

// Pure: directory rows ordered by chemical cost, most
// expensive first. costs maps customer_id -> matched total
// for the period; a customer absent from the map (no priced
// usage) sorts at $0. Name breaks ties, as in sortServiceRows.
function sortDirRowsByChemCost(rows, costs){
  return (rows || []).slice().sort(function(a, b){
    var ca = (costs && costs[a.c.id]) || 0;
    var cb = (costs && costs[b.c.id]) || 0;
    if(cb !== ca) return cb - ca;
    return String(a.name || '').localeCompare(String(b.name || ''));
  });
}
// Pure: the customer page's rolling monthly average.
// totalCost / firstUsageAt are the RPC's aggregate for ONE
// customer over the last 90 days (null row = no priced usage
// in the window). The divisor is honest about short history:
// months covered = the calendar days from the first priced
// usage through today, inclusive, divided by 30 — capped at
// 90 days (the window itself) and never less than 1 month
// once any usage exists, so a pool first serviced yesterday
// averages at its full total rather than a 30x inflation.
// Returns null when there is no priced usage — the caller
// renders the app's honest blank ("—"), never a fake $0.
function avgMonthlyChemCost(totalCost, firstUsageAt, now){
  if(totalCost == null || !firstUsageAt) return null;
  var first = new Date(firstUsageAt);
  if(isNaN(first.getTime())) return null;
  var covered = Math.round((dayStartOf(now || new Date()).getTime() - dayStartOf(first).getTime()) / 86400000) + 1;
  if(covered < 1) covered = 1;
  if(covered > 90) covered = 90;
  var months = Math.max(1, covered / 30);
  return roundCents((parseFloat(totalCost) || 0) / months);
}
// Pure: the average card's line — a money figure with its
// basis stated, or the honest blank when nothing priced yet.
function chemCostAvgHtml(avg){
  if(avg == null) return '<p class="muted">— · No priced chemical usage logged for this pool yet.</p>';
  return '<p><strong>' + money(avg) + '</strong> <span class="muted">per month, averaged from the chemical usage logged on this pool\'s visits over the last 90 days.</span></p>';
}
// Loads the Last-30-days per-customer totals for the Routes
// sort (owner: every customer; tech: their assigned only —
// the RPC scopes it). A failed load is flagged, never faked
// as zeros (the Phase 21 rule).
function loadDirChemCosts(){
  var seq = ++dirChemCostSeq;
  var bounds = scorecardPeriodBounds('30d', new Date());
  sb.rpc('customer_chem_costs', { p_start: bounds.start.toISOString(), p_end: addDaysTo(bounds.end, 1).toISOString() }).then(function(r){
    if(seq !== dirChemCostSeq) return;
    if(!r || r.error){ dirChemCosts = null; dirChemCostFailed = true; drawDirectoryList(); return; }
    var map = {};
    (r.data || []).forEach(function(row){ map[row.customer_id] = roundCents(row.total_cost); });
    dirChemCosts = map;
    dirChemCostFailed = false;
    drawDirectoryList();
  });
}
// The customer page's bottom card. Visibility is
// canUseDashboard — the dashboard card's own gate (owner: any
// customer; tech: only customers assigned to them) — and the
// RPC enforces the same scoping server-side, so the figure
// cannot be pulled for someone else's customer either.
function renderDetailChemCost(c){
  var card = $('cd-chemcost-card');
  if(!card || !me || !c) return;
  var usable = canUseDashboard(c);
  card.classList.toggle('hidden', !usable);
  if(!usable) return;
  var box = $('cd-chemcost');
  box.innerHTML = '<p class="muted">Loading…</p>';
  var end = dayStartOf(new Date());
  var start = addDaysTo(end, -89); // last 90 days, the app's inclusive-window convention
  sb.rpc('customer_chem_costs', { p_start: start.toISOString(), p_end: addDaysTo(end, 1).toISOString() }).then(function(r){
    if(!detailCustomer || detailCustomer.id !== c.id) return; // detail moved on while loading
    if(!r || r.error){
      box.innerHTML = '<p class="muted">Couldn\'t load — check your connection and try again.</p>';
      return;
    }
    var row = (r.data || []).filter(function(x){ return x.customer_id === c.id; })[0];
    box.innerHTML = chemCostAvgHtml(row ? avgMonthlyChemCost(row.total_cost, row.first_usage_at, new Date()) : null);
  });
}

/* ---------------- customer detail ---------------- */
// Phase 36: the ONE edit path for the customer detail. The
// header-row Edit button (btn-cd-edit-top, static markup in
// index.html) funnels through here — the exact behavior the old
// in-card "Edit customer" button had. Owner-only in effect: the
// header button is only unhidden for owners (openCustomerDetail).
function openCustomerEdit(c){
  if(!c) return;
  fillCustomerForm(c);
  showTab('route');
  $('cust-form-card').scrollIntoView();
}
function openCustomerDetail(c){
  detailCustomer = c;
  stopMapWatch();
  ['route','notifications','office','coverage','team','settings'].forEach(function(t){ $('tab-' + t).classList.add('hidden'); });
  $('tab-checkin').classList.add('hidden');
  $('tab-customer').classList.remove('hidden');
  document.querySelectorAll('nav.tabs button').forEach(function(b){ b.classList.remove('active'); });
  $('cd-name').textContent = c.name;
  // Phase 36: the header Edit button is owner-only, gated exactly
  // like the mark-as-serviced card (and the button it replaced).
  $('btn-cd-edit-top').classList.toggle('hidden', me.role !== 'owner');
  // Phase 14: contact actions live here (the fields are the
  // customers.phone / customers.email columns the form writes).
  // Each button renders only when its data exists; Directions
  // needs an address to send to Google Maps.
  var contactBtns = '';
  if(c.phone){
    contactBtns += '<a class="btnlink" href="tel:' + esc(c.phone) + '">Call</a>' +
      '<a class="btnlink" href="sms:' + esc(c.phone) + '">Text</a>';
  }
  if(c.email) contactBtns += '<a class="btnlink" href="mailto:' + esc(c.email) + '">Email</a>';
  if(c.address) contactBtns += '<a class="btnlink" href="https://www.google.com/maps/search/?api=1&query=' + encodeURIComponent(c.address) + '" target="_blank" rel="noopener">Directions</a>';
  $('cd-info').innerHTML =
    '<div class="muted">' + esc(c.address || '') + '</div>' +
    '<div class="muted">' + esc(c.service_day || '') + ' · Tech: ' + esc(techNameOf(c.technician_id)) + '</div>' +
    '<div class="muted">pH ' + esc(c.ph_min) + '–' + esc(c.ph_max) + ' · ORP ' + esc(c.orp_min) + '–' + esc(c.orp_max) + '</div>' +
    (c.phone ? '<div class="muted">' + esc(c.phone) + '</div>' : '') +
    (c.email ? '<div class="muted">' + esc(c.email) + '</div>' : '') +
    '<div id="cd-duejobs"></div>' +
    (contactBtns ? '<div class="rowbtns">' + contactBtns + '</div>' : '') +
    // Phase 37: the contact card's big owner button starts the
    // standard check-in flow (Carter's correction, 2026-12-06 —
    // it supersedes Phase 36's mark-as-serviced shortcut; the
    // Phase 13 mark card further down keeps mark-as-serviced as
    // a tool, it just isn't the big button anymore).
    (me.role === 'owner' ? '<div class="rowbtns"><button class="ghost" id="btn-cd-checkin-big">Check in</button></div>' : '');
  // Phase 37: wire the big Check in button and reflect a visit
  // already open for today on its label (see wireDetailCheckinButton).
  wireDetailCheckinButton(c);
  renderDetailDueItems(c);
  renderDetailBodies();
  renderDetailCalc(c);
  renderDetailEquipment();
  renderDetailHistory();
  renderDetailDashboard(c);
  renderDetailDevices(c);
  renderDetailMarkServiced(c);
  renderDetailLive(c);
  // Phase 42 amendment: the bottom card — average monthly
  // chemical cost. Guarded with typeof (the same pattern the
  // app uses for cross-view calls, e.g. renderDirectory) so
  // partial-scope test sandboxes that extract this function
  // without the Phase 42 block don't fault; in the shipped
  // app the function is always defined.
  if(typeof renderDetailChemCost === 'function') renderDetailChemCost(c);
  window.scrollTo(0, 0);
}
$('btn-back-routes').addEventListener('click', function(){ detailCustomer = null; showTab('route'); });
// Phase 36: the header Edit button shares the one edit path.
$('btn-cd-edit-top').addEventListener('click', function(){ openCustomerEdit(detailCustomer); });

/* ---------------- Phase 37: detail big Check in button ---------------- */
// The contact card's big owner button (btn-cd-checkin-big) starts
// the STANDARD check-in flow for the open customer — the exact
// openCheckin() a route-stop tap uses (and the detail's own
// calculator shortcut already calls). openCheckin resumes a visit
// that is already open (the server row handed in via the payload,
// or the local open-visit record it checks itself) and otherwise
// opens the check-in view, whose own Check In button creates the
// visit via doCheckin: one tap records the time (+ GPS if the
// phone offers it), nothing else is required, and the visit is
// credited to the signed-in membership (me.id) — for the employer
// tapping here, their own membership, exactly like any check-in.
// Pure label decision (exercised in Node): an open visit for
// today turns the label into "Continue visit", mirroring how a
// route stop reflects its open visit ("Checked in · <time>" +
// Add details) instead of offering a fresh Check In.
function detailCheckinLabel(hasOpenVisit){
  return hasOpenVisit ? 'Continue visit' : 'Check in';
}
// Pure payload builder (exercised in Node): the route-payload
// shape openCheckin reads — the server's open visit for this
// customer (when the lookup below found one) keyed by customer
// id; openCheckin still falls back to the local open-visit
// record on its own, so an empty map is the pre-lookup state,
// never a wrong one.
function detailCheckinPayload(customer, openRow){
  var payload = { openVisits: {}, lastByCust: {}, templateSteps: (template && template.steps) || DEFAULT_STEPS };
  if(openRow) payload.openVisits[customer.id] = openRow;
  return payload;
}
var cdCheckinOpenRow = null; // server open visit found for detailCustomer
function wireDetailCheckinButton(c){
  var btn = $('btn-cd-checkin-big');
  if(!btn) return; // techs never render the button (owner gate above)
  cdCheckinOpenRow = null;
  btn.textContent = detailCheckinLabel(!!localOpenMap()[c.id]);
  btn.addEventListener('click', function(){
    openCheckin(c, detailCheckinPayload(c, cdCheckinOpenRow));
  });
  if(!navigator.onLine) return;
  // The same day-bounded open-visit lookup markServiced uses:
  // today's visits for this customer; an unfinished one is the
  // open visit the route would resume.
  var dayStart = new Date(); dayStart.setHours(0, 0, 0, 0);
  var dayEnd = new Date(dayStart); dayEnd.setDate(dayEnd.getDate() + 1);
  sb.from('visits').select('*')
    .eq('customer_id', c.id)
    .gte('started_at', dayStart.toISOString()).lt('started_at', dayEnd.toISOString())
    .order('started_at', { ascending: false })
    .then(function(r){
      if(detailCustomer !== c) return; // detail moved on while loading
      var open = null;
      ((r && r.data) || []).forEach(function(v){ if(!open && !v.finished_at) open = v; });
      if(!open) return;
      cdCheckinOpenRow = open;
      var b = $('btn-cd-checkin-big');
      if(b) b.textContent = detailCheckinLabel(true);
    }).catch(function(){ /* label stays "Check in"; openCheckin still checks the local record */ });
}
// Phase 25: the same by-name due list as the route stop cards
// (due jobs + due equipment cleaning), at the top of the customer
// detail. Job scope mirrors the route: a tech sees jobs assigned
// to them or unassigned; the owner sees jobs for the customer's
// assigned tech or unassigned (unassigned customer -> no tech
// filter, the owner sees all of that customer's due jobs).
// Equipment rides the customer's own scoping, as on the route.
function renderDetailDueItems(c){
  var el = $('cd-duejobs');
  if(!el) return;
  var viewer = me.role === 'tech' ? me.id : (c.technician_id || null);
  Promise.all([
    sb.from('jobs').select('id, customer_id, title, status, scheduled_date, technician_id, created_at')
      .eq('business_id', me.business_id).eq('customer_id', c.id).in('status', OPEN_JOB_STATUSES)
      .not('scheduled_date', 'is', null).lte('scheduled_date', dateKey())
      .then(function(r){ return (r && !r.error && r.data) || []; }),
    sb.from('equipment').select('id, customer_id, name, kind, last_serviced_on, installed_on, service_interval_days')
      .eq('customer_id', c.id)
      .then(function(r){ return (r && !r.error && r.data) || []; })
  ]).then(function(res){
    if(!detailCustomer || detailCustomer.id !== c.id) return;
    var target = $('cd-duejobs');
    // Phase 27: the highlighted banner form (dueBannerHtml) — the
    // exact treatment the check-in view uses (renderCiDueItems).
    if(target) target.innerHTML = dueBannerHtml(dueItemsForCustomer(res[0], res[1], c.id, dateKey(), viewer));
  }).catch(function(){ /* display-only: a failed load leaves no banner */ });
}
// Phase 27: the highlighted due-work banner at the TOP of the
// check-in view, above the chemistry fields — so a due job can't
// be missed when the tech comes to service the pool. Data: the
// route render's maps (dueJobsMap/dueEquipMap) when this customer
// is in them (opened from a route stop); otherwise a small
// targeted jobs+equipment query for this customer (opened from
// the directory / customer detail), mirroring
// renderDetailDueItems' queries and tech scoping. Display-only
// and failure-proof: any error leaves the banner empty and the
// visit view opens normally.
function renderCiDueItems(customer){
  var el = $('ci-duejobs');
  if(!el) return;
  el.innerHTML = '';
  if(!customer || !me) return;
  var viewer = me.role === 'tech' ? me.id : (customer.technician_id || null);
  var paint = function(jobs, equip){
    if(!ci || ci.customer !== customer) return;
    var target = $('ci-duejobs');
    if(target) target.innerHTML = dueBannerHtml(dueItemsForCustomer(jobs, equip, customer.id, dateKey(), viewer));
  };
  var mapJobs = dueJobsMap[customer.id], mapEquip = dueEquipMap[customer.id];
  if(mapJobs || mapEquip){ paint(mapJobs || [], mapEquip || []); return; }
  Promise.all([
    sb.from('jobs').select('id, customer_id, title, status, scheduled_date, technician_id, created_at')
      .eq('business_id', me.business_id).eq('customer_id', customer.id).in('status', OPEN_JOB_STATUSES)
      .not('scheduled_date', 'is', null).lte('scheduled_date', dateKey())
      .then(function(r){ return (r && !r.error && r.data) || []; }, function(){ return []; }),
    sb.from('equipment').select('id, customer_id, name, kind, last_serviced_on, installed_on, service_interval_days')
      .eq('customer_id', customer.id)
      .then(function(r){ return (r && !r.error && r.data) || []; }, function(){ return []; })
  ]).then(function(res){ paint(res[0], res[1]); }).catch(function(){ /* no banner on failure */ });
}
function renderDetailBodies(){
  if(!detailCustomer) return;
  sb.from('bodies_of_water').select('*').eq('customer_id', detailCustomer.id).order('name').then(function(r){
    if(!detailCustomer) return;
    var list = r.data || [];
    var isOwner = me.role === 'owner';
    $('cd-bodies').innerHTML = list.map(function(b){
      var head = '<div class="stepitem"><span style="flex:1">' + esc(b.name) + '<br><span class="muted">' + esc(bodyFactsText(b)) + '</span></span>' +
        (isOwner ? '<button class="ghost small" data-bodyedit="' + b.id + '">Edit</button>' +
                   '<button class="ghost small" data-bodydel="' + b.id + '">Remove</button>' : '') + '</div>';
      if(!isOwner || bodyEditId !== b.id) return head;
      // Owner edit form: volume (with estimator), surface, sanitizer.
      // These are permanent pool facts — employer-only (saveBodyDetails
      // + bow_write RLS both enforce it).
      return head +
      '<div class="card" style="margin:8px 0;">' +
        '<label>Volume (gallons)</label>' +
        '<input id="bd-vol" type="number" inputmode="numeric" placeholder="e.g. 15000" value="' + (b.volume_gallons != null ? esc(b.volume_gallons) : '') + '">' +
        '<label>Estimate from size</label>' +
        '<div class="grid3">' +
          '<div><label>Shape</label><select id="bd-shape"><option value="rectangle">Rectangle</option><option value="round">Round</option><option value="oval">Oval</option><option value="kidney">Kidney</option></select></div>' +
          '<div><label>Length / diameter (ft)</label><input id="bd-a" type="number" step="0.1" inputmode="decimal"></div>' +
          '<div><label>Width (ft)</label><input id="bd-b" type="number" step="0.1" inputmode="decimal"></div>' +
          '<div><label>Avg depth (ft)</label><input id="bd-d" type="number" step="0.1" inputmode="decimal"></div>' +
        '</div>' +
        '<div class="rowbtns"><button class="ghost small" id="btn-bd-est">Estimate volume</button></div>' +
        '<p class="muted">An estimate — a water meter fill or the builder\u2019s spec beats it when you have one.</p>' +
        '<div class="grid2">' +
          '<div><label>Surface</label><select id="bd-surface">' + bodySelectOptions(BODY_SURFACES, b.surface_type) + '</select></div>' +
          '<div><label>Sanitizer</label><select id="bd-sanitizer">' + bodySelectOptions(BODY_SANITIZERS, b.sanitizer_type) + '</select></div>' +
        '</div>' +
        '<div class="err" id="bd-err"></div>' +
        '<div class="rowbtns"><button class="primary" data-bodysave="' + b.id + '">Save pool details</button>' +
        '<button class="ghost" id="btn-bd-cancel">Cancel</button></div>' +
      '</div>';
    }).join('') || '<p class="muted">None yet.</p>';
    $('btn-body-add').classList.toggle('hidden', !isOwner);
    $('cd-body-new').classList.toggle('hidden', !isOwner);
    Array.prototype.forEach.call(document.querySelectorAll('[data-bodydel]'), function(btn){
      btn.addEventListener('click', function(){
        sb.from('bodies_of_water').delete().eq('id', btn.getAttribute('data-bodydel')).then(renderDetailBodies);
      });
    });
    Array.prototype.forEach.call(document.querySelectorAll('[data-bodyedit]'), function(btn){
      btn.addEventListener('click', function(){ bodyEditId = btn.getAttribute('data-bodyedit'); renderDetailBodies(); });
    });
    var cancel = $('btn-bd-cancel');
    if(cancel) cancel.addEventListener('click', function(){ bodyEditId = null; renderDetailBodies(); });
    var est = $('btn-bd-est');
    if(est) est.addEventListener('click', function(){
      var g = estimateGallons($('bd-shape').value, parseFloat($('bd-a').value), parseFloat($('bd-b').value), parseFloat($('bd-d').value));
      if(g) $('bd-vol').value = g;
      else showErr('bd-err', 'Enter the size and average depth to estimate the volume.');
    });
    Array.prototype.forEach.call(document.querySelectorAll('[data-bodysave]'), function(btn){
      btn.addEventListener('click', function(){
        var vRaw = $('bd-vol').value.trim();
        var patch = {
          volume_gallons: vRaw === '' ? null : Math.round(parseFloat(vRaw)),
          surface_type: $('bd-surface').value || null,
          sanitizer_type: $('bd-sanitizer').value || null
        };
        if(patch.volume_gallons != null && !(patch.volume_gallons > 0)){ showErr('bd-err', 'Volume must be a positive number of gallons.'); return; }
        saveBodyDetails(btn.getAttribute('data-bodysave'), patch).then(function(r){
          if(r && r.error){ showErr('bd-err', 'Could not save: ' + (r.error.message || 'try again.')); return; }
          bodyEditId = null;
          renderDetailBodies();
        });
      });
    });
  });
}
$('btn-body-add').addEventListener('click', function(){
  var v = $('cd-body-new').value.trim();
  if(!v || !detailCustomer) return;
  sb.from('bodies_of_water').insert({ business_id: me.business_id, customer_id: detailCustomer.id, name: v }).then(function(){
    $('cd-body-new').value = '';
    renderDetailBodies();
  });
});
// Phase 29: customer-detail dosing summary — the latest recorded
// readings with their LSI, and a door into the full calculator in
// the visit view (which opens on this customer).
function renderDetailCalc(c){
  var el = $('cd-calc-latest');
  if(!el) return;
  el.innerHTML = '<p class="muted">Loading the latest readings…</p>';
  Promise.all([
    sb.from('visits').select('ph, fc, ta, th, stabilizer, temp, tds, started_at').eq('customer_id', c.id)
      .not('ph', 'is', null).order('started_at', { ascending: false }).limit(1)
      .then(function(r){ return (r && r.data && r.data[0]) || null; }, function(){ return null; }),
    sb.from('bodies_of_water').select('sanitizer_type, volume_gallons').eq('customer_id', c.id).order('name').limit(1)
      .then(function(r){ return (r && r.data && r.data[0]) || null; }, function(){ return null; })
  ]).then(function(res){
    if(!detailCustomer || detailCustomer.id !== c.id) return;
    var v = res[0], body = res[1];
    if(!v){ el.innerHTML = '<p class="muted">No readings recorded yet — the calculator works from the readings entered on a visit.</p>'; return; }
    var lsi = computeLSI({ ph: v.ph, ta: v.ta, ch: v.th, cya: v.stabilizer, tempF: v.temp, tds: v.tds, sanitizer: body ? body.sanitizer_type : null });
    var bits = [];
    if(v.fc != null) bits.push('Chlorine ' + esc(v.fc));
    if(v.ph != null) bits.push('pH ' + esc(v.ph));
    if(v.ta != null) bits.push('Alkalinity ' + esc(v.ta));
    if(v.th != null) bits.push('Hardness ' + esc(v.th));
    if(v.stabilizer != null) bits.push('Stabilizer ' + esc(v.stabilizer));
    el.innerHTML = '<p class="muted">Latest readings (' + esc(new Date(v.started_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })) + '): ' + bits.join(' · ') + '</p>' +
      (lsi ? '<p>' + lsiChipHtml(lsi) + '</p>' : '<p class="muted">Not enough readings for a balance (LSI) yet — it needs pH, alkalinity and hardness.</p>') +
      (body && body.volume_gallons == null ? '<p class="muted">No volume set for this pool yet — the calculator needs it before it can work out doses.</p>' : '');
  }).catch(function(){ if(el) el.innerHTML = '<p class="muted">Could not load the latest readings.</p>'; });
}
$('btn-cd-calc').addEventListener('click', function(){ if(detailCustomer) openCheckin(detailCustomer); });
function renderDetailEquipment(){
  if(!detailCustomer) return;
  sb.from('equipment').select('*').eq('customer_id', detailCustomer.id).then(function(r){
    var list = r.data || [];
    $('cd-equipment').innerHTML = list.map(function(eq){
      var d = dueInfo(eq);
      return '<div class="stepitem"><span style="flex:1">' + esc(eq.name) + (eq.kind ? ' · ' + esc(eq.kind) : '') + '</span><span class="chip ' + d.cls + '">' + esc(d.label) + '</span></div>';
    }).join('') || '<p class="muted">' + esc(officeEmptyText('detailEquipment', me.role)) + '</p>';
  });
}
function renderDetailHistory(){
  if(!detailCustomer) return;
  sb.from('visits').select('*').eq('customer_id', detailCustomer.id).order('started_at', { ascending: false }).limit(20).then(function(r){
    var list = r.data || [];
    if(!list.length){ $('cd-history').innerHTML = '<p class="muted">No visits yet.</p>'; return; }
    var ids = list.map(function(v){ return v.id; });
    Promise.all([
      sb.from('visit_checklist').select('visit_id, done').in('visit_id', ids),
      sb.from('visit_photos').select('visit_id').in('visit_id', ids)
    ]).then(function(res){
      var checks = {}, photos = {};
      ((res[0] && res[0].data) || []).forEach(function(row){
        checks[row.visit_id] = checks[row.visit_id] || { done: 0, total: 0 };
        checks[row.visit_id].total++; if(row.done) checks[row.visit_id].done++;
      });
      ((res[1] && res[1].data) || []).forEach(function(row){ photos[row.visit_id] = (photos[row.visit_id] || 0) + 1; });
      $('cd-history').innerHTML = list.map(function(v){
        var d = new Date(v.started_at);
        var dur = v.duration_sec != null ? ' · ' + Math.round(v.duration_sec / 60) + ' min' : (v.finished_at ? '' : ' · still open');
        var chem = v.ph != null ? ' · pH ' + esc(v.ph) + ' · ORP ' + esc(v.orp == null ? '—' : v.orp) : '';
        var ck = checks[v.id] ? ' · Checklist ' + checks[v.id].done + '/' + checks[v.id].total : '';
        var ph = photos[v.id] ? ' · ' + photos[v.id] + ' photo(s)' : '';
        return '<div class="stepitem"><span style="flex:1">' + d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) + ' ' + fmtTime(v.started_at) + ' — ' + esc(techNameOf(v.tech_id)) + dur + chem + ck + ph + '</span></div>';
      }).join('');
    });
  });
}

/* ---------------- Phase 13: employer marks a pool serviced ---------------- */
// In case a technician forgets: the owner can mark any pool as
// serviced for any selected day, right from the customer detail.
//   - A visit the tech left open that day (checked in, never
//     checked out) is FINISHED in place.
//   - A day with no visit gets one inserted, credited to the
//     customer's assigned tech (or the owner when unassigned),
//     stamped "Marked completed by employer" in its notes.
// Either way the day then counts as a completed visit everywhere
// the Phase 10 rule looks (finished_at set, bucketed by the local
// date of started_at). Owner-only: the card never renders for
// techs, markServiced() re-checks the role, and Phase 13's
// vis_insert_owner policy is what lets the insert credit a tech
// (vis_update already allows the owner, so finishing needs none).
var markServicedBusy = false;
// Pure decision (exercised in Node): rows = this customer's visits
// whose started_at falls on the selected local date.
function markServicedPlan(rows){
  var open = null, done = false;
  (rows || []).forEach(function(v){
    if(v.finished_at) done = true;
    else if(!open) open = v;
  });
  if(open) return { action: 'finish', visitId: open.id, startedAt: open.started_at };
  if(done) return { action: 'already' };
  return { action: 'insert' };
}
// When a forgotten open visit gets finished: today closes at the
// current time; a past day closes an hour after it started (the
// completed-visit bucket only reads started_at's date either way).
function markServicedFinishTime(startedIso, isToday, now){
  var started = new Date(startedIso);
  var fin = isToday ? new Date(now) : new Date(started.getTime() + 3600000);
  if(fin < started) fin = new Date(started.getTime() + 3600000);
  return fin;
}
// Insert times for a back-filled visit: today starts now; any
// other day starts at local noon. It finishes an hour later.
function markServicedTimes(key, now){
  var startedAt;
  if(key === dateKeyOf(now)) startedAt = new Date(now);
  else {
    var p = key.split('-');
    startedAt = new Date(+p[0], +p[1] - 1, +p[2], 12, 0, 0, 0);
  }
  return { startedAt: startedAt, finishedAt: new Date(startedAt.getTime() + 3600000) };
}
function renderDetailMarkServiced(c){
  var isOwner = !!(me && me.role === 'owner');
  $('cd-mark-card').classList.toggle('hidden', !isOwner);
  if(!isOwner || !c) return;
  showErr('cd-mark-err',''); showOk('cd-mark-ok','');
  $('cd-mark-date').value = dateKey();
}
function markServiced(){
  var c = detailCustomer;
  if(!c || !me || me.role !== 'owner' || markServicedBusy) return Promise.resolve();
  var key = ($('cd-mark-date').value || '').trim();
  showErr('cd-mark-err',''); showOk('cd-mark-ok','');
  if(!key){ showErr('cd-mark-err','Pick a day first.'); return Promise.resolve(); }
  var p = key.split('-');
  var dayStart = new Date(+p[0], +p[1] - 1, +p[2], 0, 0, 0, 0);
  var dayEnd = new Date(dayStart); dayEnd.setDate(dayEnd.getDate() + 1);
  var isToday = key === dateKey();
  markServicedBusy = true;
  var finish = function(msg){
    markServicedBusy = false;
    // No completed-keys snapshot to drop: the directory, the
    // Notifications feed, and route/map status all re-query visits
    // on their own renders, so their chips pick the new visit up.
    showOk('cd-mark-ok', msg);
    renderDetailHistory();
  };
  var fail = function(err){
    markServicedBusy = false;
    showErr('cd-mark-err', (err && err.message) || 'Could not mark serviced — try again.');
  };
  return sb.from('visits').select('id, started_at, finished_at')
    .eq('customer_id', c.id)
    .gte('started_at', dayStart.toISOString()).lt('started_at', dayEnd.toISOString())
    .then(function(r){
      if(r.error) throw r.error;
      var plan = markServicedPlan(r.data || []);
      if(plan.action === 'already'){
        markServicedBusy = false;
        showOk('cd-mark-ok','Already marked serviced that day.');
        return;
      }
      if(plan.action === 'finish'){
        var started = new Date(plan.startedAt);
        var fin = markServicedFinishTime(plan.startedAt, isToday, new Date());
        var patch = {
          finished_at: fin.toISOString(),
          duration_sec: Math.max(0, Math.round((fin - started) / 1000))
        };
        return sb.from('visits').update(patch).eq('id', plan.visitId).then(function(u){
          if(u.error) throw u.error;
          finish('Marked serviced — the open visit from that day was finished.');
        });
      }
      // Insert: same payload shape as doCheckin's own insert,
      // plus finished_at / duration (what its checkout would set)
      // and the employer note in the visits notes column.
      var times = markServicedTimes(key, new Date());
      var visit = {
        id: newUuid(),
        business_id: me.business_id,
        customer_id: c.id,
        body_id: c._bodyId || null,
        tech_id: c.technician_id || me.id,
        started_at: times.startedAt.toISOString(),
        finished_at: times.finishedAt.toISOString(),
        duration_sec: 3600,
        label: 'Web Check-In',
        checkin_lat: null,
        checkin_lng: null,
        notes: 'Marked completed by employer'
      };
      return sb.from('visits').insert(visit).then(function(u){
        if(u.error) throw u.error;
        finish('Marked serviced for ' + times.startedAt.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) + '.');
      });
    }).catch(fail);
}
$('btn-cd-mark').addEventListener('click', function(){ markServiced(); });

/* ---------------- Phase 3: dashboard sharing, live data, pairing ---------------- */
var detailDevices = { probe: null, dispenser: null };
// Phase 35: set by finishPairDevice on a successful pairing;
// drawPairState consumes it (once the fresh pairing state is on
// screen) to run the automatic live check for that customer.
var pairCheckAfterDraw = null;
function canUseDashboard(c){
  // Owner: every customer. Tech: only customers assigned to them.
  return me.role === 'owner' || !!(c && c.technician_id === me.id);
}
function renderDetailDashboard(c){
  var usable = canUseDashboard(c);
  $('cd-dash-card').classList.toggle('hidden', !usable);
  if(!usable) return;
  var link = shareUrl(c);
  $('cd-dash-addr').textContent = c.slug
    ? 'Dashboard: ' + link
    : 'The dashboard address is created automatically — it will appear here once this customer has one.';
  showOk('cd-share-ok','');
  var first = (c.name || '').split(' ')[0] || 'there';
  var msg = 'Hi ' + first + ', here is your pool dashboard from ' + (business ? brandNameOf(business) : 'ChemFlow') + ': ' + link + ' — live readings and visit updates, no login needed.';
  $('cd-share-sms').href = 'sms:?&body=' + encodeURIComponent(msg);
  $('cd-share-mail').href = 'mailto:' + encodeURIComponent(c.email || '') +
    '?subject=' + encodeURIComponent('Your pool dashboard') + '&body=' + encodeURIComponent(msg);
  $('btn-cd-live').onclick = function(){ if(link) window.open(link, '_blank'); };
  $('btn-cd-copy').onclick = function(){
    if(!link) return;
    var doneIt = function(){ showOk('cd-share-ok','Link copied — send it to ' + c.name + '.'); };
    if(navigator.clipboard && navigator.clipboard.writeText){
      navigator.clipboard.writeText(link).then(doneIt, function(){ window.prompt('Copy the dashboard link:', link); });
    } else window.prompt('Copy the dashboard link:', link);
  };
}
function renderDetailDevices(c){
  var isOwner = me.role === 'owner';
  $('cd-devices-card').classList.toggle('hidden', !isOwner);
  if(!isOwner || !c) return;
  showErr('cd-pair-err',''); showOk('cd-pair-ok','');
  // Phase 52: the dose-length field shows this customer's own
  // setting (or the pre-filled default) whenever the card draws.
  showErr('cd-dose-err',''); showOk('cd-dose-ok','');
  $('cd-dose-secs').value = doseSecondsFieldValue(c);
  sb.from('devices').select('*').eq('customer_id', c.id).then(function(r){
    if(detailCustomer !== c) return; // page moved on; never draw one pool's devices on another pool's page
    if(r.error){ showOk('cd-pair-ok',''); showErr('cd-pair-err', pairVerdictText({ kind: 'save-failed' })); return; }
    detailDevices = { probe: null, dispenser: null };
    (r.data || []).forEach(function(d){ detailDevices[d.device_type] = d; });
    drawPairState();
  });
}
function drawPairState(){
  var p = detailDevices.probe, d = detailDevices.dispenser;
  $('cd-probe-state').textContent = p ? 'Paired: ' + p.device_id : 'No probe paired.';
  $('cd-disp-state').textContent = d ? 'Paired: ' + d.device_id : 'No dispenser paired.';
  $('cd-probe-id').value = p ? p.device_id : '';
  $('cd-disp-id').value = d ? d.device_id : '';
  $('btn-unpair-probe').classList.toggle('hidden', !p);
  $('btn-unpair-disp').classList.toggle('hidden', !d);
  drawPairRefresh();
  // Phase 35: a pairing that just succeeded asked for an automatic
  // live check once the fresh pairing state is on screen — run it
  // now (and clear the flag on any draw, so it can never fire late
  // against a page the employer has since moved to).
  var pendingCheck = (pairCheckAfterDraw && pairCheckAfterDraw === detailCustomer) ? detailCustomer : null;
  pairCheckAfterDraw = null;
  if(pendingCheck) startPairAutoCheck(pendingCheck);
}
/* ---------------- Phase 28: device codes (Genesis sale codes) -------
   Carter sells a device kit and hands the buyer a code (the code that
   comes with the device). The code is pre-registered on the platform
   side to the BUYER's business (phase28.sql: public.device_codes —
   one SQL insert per sale, no app change). The buyer — the business
   OWNER, never a tech: adding a device is a permanent account change —
   types the code on a customer's page and the app redeems it: the
   code must exist, must belong to THEIR business, and must match the
   device type; redemption creates the business's devices row, which
   the existing pairing step then attaches to the customer. Unknown
   codes and codes sold to a different business get the same plain
   refusal (the app never confirms a code exists for someone else).
   Devices registered before Phase 28 (already in the devices table)
   keep working through the devices-row path in pairDevice. */
// Pure verdict (exercised in Node): row is the device_codes row for
// the typed code, or null when there is none the caller may see.
function deviceCodeVerdict(row, businessId, type){
  if(!row) return { ok: false, reason: 'unknown' };
  if(row.business_id !== businessId) return { ok: false, reason: 'other' };
  if(row.device_type !== type) return { ok: false, reason: 'type', actualType: row.device_type };
  return { ok: true };
}
/* ---------------- Phase 35: one plain verdict for pairing ----------
   pairVerdictText is the ONLY place pairing feedback wording
   lives: the customer-page Devices card and the Settings →
   My devices card both render through it, so the words can
   never drift apart. 'unknown' (no such code) and 'other'
   (sold to a different business) deliberately collapse into
   the single 'not-registered' message — the app never confirms
   a code exists for someone else (the Phase 28 property). Raw
   database error text is never shown on these paths: every
   failure lands on 'save-failed' (or a specific verdict). */
function pairVerdictText(v){
  switch(v && v.kind){
    case 'empty': return 'Enter the code that came with the device.';
    case 'not-owner': return 'Only the business owner can add devices.';
    case 'not-registered': return 'That code isn\u2019t registered to your business. Check the code, or contact Genesis if you bought a device and the code was supposed to be added for you.';
    case 'wrong-type': return 'That code is for a ' + v.actualType + ', not a ' + v.requestedType + '.';
    case 'paired-elsewhere': return 'That device is already paired to another customer. Unpair it there first.';
    case 'already-added': return 'That device is already added to your business. Pair it from the customer\u2019s page.';
    case 'added': return 'Device added. Pair it from the customer\u2019s page.';
    case 'paired': return 'Paired \u2014 ' + v.type + ' added to ' + v.customerName + '.';
    case 'unpair-failed': return 'Couldn\u2019t unpair that device \u2014 check your connection and try again.';
    default: return 'Couldn\u2019t add that device \u2014 check your connection and try again.';
  }
}
// Map a deviceCodeVerdict result onto a pairVerdictText outcome:
// unknown and other-business are the same message by design.
function codeVerdictOutcome(v, type){
  if(v && v.reason === 'type') return { kind: 'wrong-type', actualType: v.actualType, requestedType: type };
  return { kind: 'not-registered' };
}
// Redeem a sale code: validate it against device_codes, then create
// the business's devices row from it. Resolves { device } or
// { error: <plain message from pairVerdictText> } — it never
// rejects and never surfaces raw database error text (Phase 35).
function claimDeviceCode(code, type){
  return sb.from('device_codes').select('*').eq('code', code).maybeSingle().then(function(cr){
    if(cr.error) return { error: pairVerdictText({ kind: 'save-failed' }) };
    var v = deviceCodeVerdict(cr.data, me.business_id, type);
    if(!v.ok) return { error: pairVerdictText(codeVerdictOutcome(v, type)) };
    return sb.from('devices').insert({ business_id: me.business_id, device_id: code, device_type: type })
      .select().single().then(function(ir){
        if(ir.error) return { error: pairVerdictText({ kind: 'save-failed' }) };
        return { device: ir.data };
      });
  });
}
function pairDevice(type){
  if(!detailCustomer) return;
  var targetCustomer = detailCustomer;
  if(me.role !== 'owner'){ showErr('cd-pair-err', pairVerdictText({ kind: 'not-owner' })); return; }
  showErr('cd-pair-err',''); showOk('cd-pair-ok','');
  var deviceId = ($(type === 'probe' ? 'cd-probe-id' : 'cd-disp-id').value || '').trim();
  if(!deviceId){ showErr('cd-pair-err', pairVerdictText({ kind: 'empty' })); return; }
  // Step 1: a device already in this business's registry (registered
  // in Settings, or paired before Phase 28) pairs directly.
  sb.from('devices').select('*').eq('business_id', me.business_id).eq('device_id', deviceId).maybeSingle().then(function(r){
    if(detailCustomer !== targetCustomer) return; // the code was typed for the page that was open at tap time
    if(r.error){ showErr('cd-pair-err', pairVerdictText({ kind: 'save-failed' })); return; }
    if(r.data){
      if(r.data.device_type !== type){ showErr('cd-pair-err', pairVerdictText({ kind: 'wrong-type', actualType: r.data.device_type, requestedType: type })); return; }
      finishPairDevice(type, r.data, targetCustomer);
      return;
    }
    // Step 2: redeem the Genesis sale code — this is what adds a
    // newly bought device to the business, right here on the
    // customer's page, with no other step anywhere else.
    claimDeviceCode(deviceId, type).then(function(res){
      if(detailCustomer !== targetCustomer) return;
      if(res.error){ showErr('cd-pair-err', res.error); return; }
      finishPairDevice(type, res.device, targetCustomer);
    }).catch(function(){
      if(detailCustomer === targetCustomer) showErr('cd-pair-err', pairVerdictText({ kind: 'save-failed' }));
    });
  });
}
function finishPairDevice(type, dev, targetCustomer){
  var c = targetCustomer || detailCustomer;
  if(!c || detailCustomer !== c) return;
  if(dev.customer_id && dev.customer_id !== c.id){ showErr('cd-pair-err', pairVerdictText({ kind: 'paired-elsewhere' })); return; }
  // One device of each type per customer: free the current one first.
  var clearOld = (detailDevices[type] && detailDevices[type].id !== dev.id)
    ? sb.from('devices').update({ customer_id: null }).eq('id', detailDevices[type].id)
    : Promise.resolve();
  Promise.resolve(clearOld).then(function(clearRes){
    if(detailCustomer !== c) return;
    // If freeing the old device failed, do not attach the new one:
    // that would leave two devices of one type on the pool and the
    // backend sync would pick between them unpredictably.
    if(clearRes && clearRes.error){ showErr('cd-pair-err', pairVerdictText({ kind: 'save-failed' })); return; }
    sb.from('devices').update({ customer_id: c.id }).eq('id', dev.id).then(function(u){
      if(detailCustomer !== c) return;
      if(u.error){ showErr('cd-pair-err', pairVerdictText({ kind: 'save-failed' })); return; }
      // Phase 35: flag the automatic live check BEFORE the redraw
      // (drawPairState runs it once the fresh state is on screen),
      // and write the verdict AFTER renderDetailDevices — it
      // clears the ok/err lines on entry, so writing first would
      // wipe the verdict before the employer ever sees it.
      pairCheckAfterDraw = c;
      renderDetailDevices(c);
      showOk('cd-pair-ok', pairVerdictText({ kind: 'paired', type: type, customerName: c.name }));
      notifyPairing(c);
    });
  });
}
function unpairDevice(type){
  if(!detailCustomer) return;
  var c = detailCustomer;
  var dev = detailDevices[type];
  if(!dev) return;
  showErr('cd-pair-err',''); showOk('cd-pair-ok','');
  sb.from('devices').update({ customer_id: null }).eq('id', dev.id).then(function(r){
    if(r.error){
      if(detailCustomer === c) showErr('cd-pair-err', pairVerdictText({ kind: 'unpair-failed' }));
      return;
    }
    // Sync the pool that actually lost the device, even if the
    // owner has already opened another customer.
    notifyPairing(c);
    if(detailCustomer !== c) return;
    renderDetailDevices(c);
    showOk('cd-pair-ok','Unpaired.');
  });
}
$('btn-pair-probe').addEventListener('click', function(){ pairDevice('probe'); });
$('btn-pair-disp').addEventListener('click', function(){ pairDevice('dispenser'); });
$('btn-unpair-probe').addEventListener('click', function(){ unpairDevice('probe'); });
$('btn-unpair-disp').addEventListener('click', function(){ unpairDevice('dispenser'); });
// Phase 52: the detail page's own dose-length save — the third
// editable home of customers.dose_seconds, next to the pairing
// controls it belongs with. Writes the same column the create /
// edit forms write, then pushes the new value to the device
// backend through the pairing write-through (notifyPairing
// carries doseSecs when set), so the pool's backend row and
// the app never disagree for long.
$('btn-cd-dose-secs').addEventListener('click', function(){
  var c = detailCustomer;
  if(!c) return;
  showErr('cd-dose-err',''); showOk('cd-dose-ok','');
  var parsed = doseSecondsFromField($('cd-dose-secs').value);
  if(parsed.error){ showErr('cd-dose-err', parsed.error); return; }
  var restore = guardBtn($('btn-cd-dose-secs'));
  if(!restore) return;
  sb.from('customers').update({ dose_seconds: parsed.value }).eq('id', c.id).then(function(r){
    restore();
    if(r.error){ showErr('cd-dose-err', r.error.message); return; }
    c.dose_seconds = parsed.value;
    var cached = customersCache.filter(function(x){ return x.id === c.id; })[0];
    if(cached && cached !== c) cached.dose_seconds = parsed.value;
    $('cd-dose-secs').value = doseSecondsFieldValue(c);
    showOk('cd-dose-ok', parsed.value == null
      ? 'Dose length saved — this pool uses the default (2 minutes).'
      : 'Dose length saved — ' + parsed.value + ' seconds for this pool.');
    notifyPairing(c);
  });
});
function notifyPairing(c){
  // Write-through to the business's device backend so its sync, dosing
  // guards and alerts pick the pool up (Phase 3 Apps Script addition:
  // action=pairingSync — see phase3-apps-script.gs). Best effort by design:
  // until that addition is deployed on a business's endpoint this quietly
  // does nothing, and pairing still works inside ChemFlow.
  // Returns a promise for the backend's confirmation (true only when
  // the endpoint answers with an ok body) so the dose path can tell
  // a real repair from a sync that never landed; the pairing paths
  // keep ignoring the result, exactly as before.
  if(!business || !business.device_endpoint || !c || !c.slug || !c.dashboard_token) return Promise.resolve(false);
  return sb.from('devices').select('device_id, device_type').eq('customer_id', c.id).then(function(r){
    // A failed registry read must NOT be sent on as "no devices":
    // blank probe/dispenser params would erase the backend's row.
    if(r.error) return false;
    var probe = '', disp = '';
    (r.data || []).forEach(function(d){
      if(d.device_type === 'probe') probe = d.device_id;
      else if(d.device_type === 'dispenser') disp = d.device_id;
    });
    // Phase 52: the customer's own dose length rides along when
    // set, so the backend stores it on the pool's row (its Dose
    // Minutes source). Unset = the param is absent entirely and
    // the backend keeps its default — never send a placeholder.
    // Out-of-range values are dropped the same way: the column's
    // CHECK keeps the app's own rows inside 5..3600, and a stray
    // value must never reach the dispenser.
    var doseSecs = null;
    if(c.dose_seconds != null){
      var dsn = Number(c.dose_seconds);
      if(isFinite(dsn) && dsn >= 5 && dsn <= 3600) doseSecs = Math.floor(dsn);
    }
    var url = business.device_endpoint + (business.device_endpoint.indexOf('?') >= 0 ? '&' : '?') +
      'action=pairingSync&slug=' + encodeURIComponent(c.slug) +
      '&token=' + encodeURIComponent(c.dashboard_token) +
      '&probe=' + encodeURIComponent(probe) + '&dispenser=' + encodeURIComponent(disp) +
      '&name=' + encodeURIComponent(c.name || '') + '&address=' + encodeURIComponent(c.address || '') +
      (doseSecs ? '&doseSecs=' + doseSecs : '');
    return fetch(url, { credentials: 'omit', redirect: 'follow' }).then(function(resp){
      if(!resp || resp.ok === false) return false;
      if(typeof resp.json === 'function'){
        return resp.json().then(function(body){ return !!(body && body.ok); }, function(){ return false; });
      }
      return true;
    }).catch(function(){ return false; });
  });
}

/* ---------------- Phase 55: pairing-sync self-healing -------------- */
// Dec 22, 2026 (Jdog): a pairing whose write-through was skipped —
// the business had no device_endpoint when the plug was paired —
// left the device backend with NO row for the pool, and every dose
// failed with the generic 'try again' because the backend rejected
// the pool's link as invalid. Two app-side safety nets (the primary
// fix is the database-driven pairing-sync Edge Function, which
// fires server-to-server on every devices change):
// 1. Once per session, an owner's app re-sends pairingSync for
//    every customer that has any device paired. The sync is
//    idempotent (the backend matches by slug/token), so this
//    quietly heals any pairing whose original sync was skipped.
// 2. A dose whose response is the backend's invalid-link error
//    re-sends that pool's pairingSync on the spot and reports
//    'Setup repaired — dose again' (doseReasonText 'invalid_link')
//    instead of the generic failure.
var pairingResyncDone = false;
function resyncAllPairings(){
  if(pairingResyncDone) return;
  if(!me || me.role !== 'owner' || !business || !business.device_endpoint) return;
  pairingResyncDone = true;
  sb.from('devices').select('customer_id').eq('business_id', me.business_id).not('customer_id', 'is', null).then(function(r){
    if(r.error){ pairingResyncDone = false; return; } // transient failure: a later cache load may retry
    var seen = {};
    (r.data || []).forEach(function(d){
      if(!d.customer_id || seen[d.customer_id]) return;
      seen[d.customer_id] = true;
      var c = customersCache.filter(function(x){ return x.id === d.customer_id; })[0];
      if(c) notifyPairing(c);
    });
  });
}
// Pure (exercised in Node): the device backend answers a pool it
// has never heard of with { error: 'This dashboard link is
// invalid or has been turned off. ...' } — the shape both the
// live-data and dose calls return in that case.
function isInvalidLinkRes(res){
  return !!(res && typeof res.error === 'string' && /invalid/i.test(res.error));
}
// Run the pairing write-through and report whether the device
// backend actually confirmed it. notifyPairing resolves false for
// every silent-skip case (no endpoint, no slug/token, registry
// read failure, endpoint error), so callers must not claim a
// repair from the attempt alone. A non-promise result (older
// stubs) counts as an attempt, never as a failure.
function repairPairingSync(c, done){
  var out;
  try { out = notifyPairing(c); } catch(e){ done(false); return; }
  if(out && typeof out.then === 'function'){
    out.then(function(ok){ done(ok !== false); }, function(){ done(false); });
  } else done(out !== false);
}

/* ---------------- Phase 8: in-app live probe view + manual refresh ---------------- */
// The Customer dashboard card in the customer detail carries a live
// probe section — tiles plus a "Live probe · <time>" source line —
// fed by the business's device endpoint, the same JSON the public
// dashboard renders (dashboard.html is the reference for the shape:
// latest {time, ph, orp, temp, tds, battery} + limits). The Refresh
// button re-fetches with refresh=1, which makes the backend sync
// this pool from the probe cloud before answering.
var detailLiveFor = null; // customer id the live section is armed for
function liveWhen(ms){
  if(!ms) return '';
  var d = new Date(ms);
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'America/Los_Angeles' }) + ' ' +
    d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: 'America/Los_Angeles' });
}
function liveFmt(v, dec){ return (v === null || v === undefined || isNaN(Number(v))) ? '—' : Number(v).toFixed(dec); }
function liveRate(v, min, max){
  // Same rating rule as dashboard.html: in range / slightly off
  // (within 15% of the span past a limit) / needs attention.
  if(v === null || v === undefined) return 'No data';
  if((min !== null && min !== undefined && v < min) || (max !== null && max !== undefined && v > max)){
    var span = (max || v) - (min || 0);
    var off = v < min ? (min - v) : (v - max);
    return off > Math.abs(span) * 0.15 ? 'Needs attention' : 'Slightly off';
  }
  return 'In range';
}
function renderLiveTiles(live){
  var x = (live && live.latest) || {};
  var L = (live && live.limits) || {};
  var tiles = [
    { lbl: 'pH', v: x.ph, d: 2, min: L.phMin, max: L.phMax, rng: (L.phMin != null && L.phMax != null) ? L.phMin + '–' + L.phMax : '' },
    { lbl: 'Sanitizer (ORP, mV)', v: x.orp, d: 0, min: L.orpMin, max: L.orpMax, rng: (L.orpMin != null && L.orpMax != null) ? L.orpMin + '–' + L.orpMax : '' },
    { lbl: 'Water temp', v: x.temp, d: 1, min: L.tempMin, max: L.tempMax, rng: (L.tempMin || L.tempMax) ? ((L.tempMin || '') + '–' + (L.tempMax || '')) : '' },
    { lbl: 'TDS (ppm)', v: x.tds, d: 0, min: null, max: L.tdsMax, rng: L.tdsMax ? 'under ' + L.tdsMax : '' },
    { lbl: 'Sensor battery', v: x.battery, d: 0, min: L.batteryMin, max: null, rng: L.batteryMin ? 'above ' + L.batteryMin + '%' : '', suf: '%' }
  ];
  $('cd-live-src').textContent = x.time ? 'Live probe · ' + liveWhen(x.time) : 'Live probe · waiting for first reading';
  $('cd-live-tiles').innerHTML = tiles.map(function(t){
    var val = (t.v === null || t.v === undefined) ? '—' : liveFmt(t.v, t.d) + (t.suf || '');
    var sub = [];
    if(t.rng) sub.push('Target ' + t.rng);
    sub.push(liveRate(t.v, t.min, t.max));
    return '<div class="stat"><div class="n">' + esc(val) + '</div>' +
      '<div class="l">' + esc(t.lbl) + '</div>' +
      '<div class="muted" style="font-size:12px;">' + esc(sub.join(' · ')) + '</div></div>';
  }).join('');
}
function fetchLive(c, refresh, done){
  var url = business.device_endpoint + (business.device_endpoint.indexOf('?') >= 0 ? '&' : '?') +
    'api=1&pool=' + encodeURIComponent(c.dashboard_token || '') + '&days=2' + (refresh ? '&refresh=1' : '');
  fetchWithTimeout(url, { credentials: 'omit', redirect: 'follow' }, 45000).then(function(r){
    if(!r.ok) throw new Error('HTTP ' + r.status);
    return r.json();
  }).then(function(live){ done(null, live); }, function(e){ done(e); });
}
function renderDetailLive(c){
  // Shown only when this customer has a probe paired (live tiles +
  // Refresh) and/or a dispenser paired (Phase 8b dose button), and
  // the business has a device endpoint configured; otherwise the
  // section stays hidden and the detail view is exactly as before.
  detailLiveFor = null;
  detailDoseFor = null;
  detailDoseSeconds = null;
  stopDoseCountdown();
  $('cd-live-wrap').classList.add('hidden');
  $('cd-dose-row').classList.add('hidden');
  $('btn-cd-dose').disabled = false;
  disarmDoseBtn();
  if(!c || !canUseDashboard(c)) return;
  if(!business || !business.device_endpoint || !c.dashboard_token) return;
  sb.from('devices').select('device_type').eq('customer_id', c.id).then(function(r){
    if(detailCustomer !== c) return; // detail moved on while loading
    if(r.error) return;
    var hasProbe = false, hasDisp = false;
    (r.data || []).forEach(function(d){
      if(d.device_type === 'probe') hasProbe = true;
      if(d.device_type === 'dispenser') hasDisp = true;
    });
    if(!hasProbe && !hasDisp) return;
    detailLiveFor = c.id;
    if(hasDisp) detailDoseFor = c.id;
    $('cd-dose-row').classList.toggle('hidden', !hasDisp);
    $('btn-cd-refresh').classList.toggle('hidden', !hasProbe);
    $('cd-live-status').textContent = '';
    $('cd-live-wrap').classList.remove('hidden');
    if(!hasProbe){
      $('cd-live-src').textContent = '';
      $('cd-live-tiles').innerHTML = '';
      // Phase 34: a dispenser-only pool has no tiles to draw, but
      // the live response also carries doseSeconds — fetch it (the
      // endpoint resolves the pool by token either way) so the
      // dose button can show the dose length before a dose starts.
      // A failed fetch just leaves the button working as before,
      // without the number; it never blocks dosing.
      fetchLive(c, false, function(err, live){
        if(detailCustomer !== c) return;
        if(err || !live || live.error) return;
        noteDoseSeconds(live);
      });
      return;
    }
    fetchLive(c, false, function(err, live){
      if(detailCustomer !== c) return;
      if(err || !live || live.error){
        $('cd-live-src').textContent = 'Live probe · couldn\u2019t load right now';
        $('cd-live-tiles').innerHTML = '';
        return;
      }
      noteDoseSeconds(live);
      renderLiveTiles(live);
    });
  });
}
$('btn-cd-refresh').addEventListener('click', function(){
  var c = detailCustomer;
  if(!c || detailLiveFor !== c.id) return;
  var btn = $('btn-cd-refresh');
  btn.disabled = true;
  $('cd-live-status').textContent = 'Refreshing\u2026';
  fetchLive(c, true, function(err, live){
    btn.disabled = false;
    if(detailCustomer !== c) return;
    if(err || !live || live.error){ $('cd-live-status').textContent = fetchTimedOut(err) ? 'Refresh timed out — try again in a couple of minutes.' : 'Refresh failed — try again in a couple of minutes.'; return; }
    if(!live.latest){ $('cd-live-status').textContent = 'No new reading — the probe hasn\u2019t reported yet.'; return; }
    noteDoseSeconds(live);
    renderLiveTiles(live);
    $('cd-live-status').textContent = 'Updated ' + liveWhen(live.latest.time);
  });
});

/* ---------------- Phase 8c: refresh at the device pairing point ---------------- */
// A second Refresh button lives in the customer detail's Devices
// card, right next to the Probe ID field, so right after pairing or
// REASSIGNING a probe the employer can verify on the spot that the
// probe is reporting for this customer. It reuses fetchLive with
// refresh=1 — the exact endpoint call the live section's Refresh
// makes. The Devices card is owner-only and only exists on an
// existing customer's page, so the button never appears during
// customer creation. The endpoint resolves the probe from the SAVED
// pairing, so if the ID typed in the form differs from the saved
// probe ID the refresh is refused with a "save first" note instead
// of silently testing the old probe.
var pairRefreshFlight = 0; // bumped to invalidate in-flight refreshes
function drawPairRefresh(){
  // Called at the end of drawPairState(), which runs every time the
  // pairing state is redrawn (customer opened, paired, unpaired):
  // any earlier refresh result is stale by then, so clear it,
  // invalidate an in-flight call, and re-arm the button.
  pairRefreshFlight++;
  // Phase 35: a redraw likewise retires the post-pair auto check —
  // its line belongs to the pairing state that was on screen, and
  // a check still in flight must not write into the new page.
  // (drawPairState starts a fresh check AFTER this runs when a
  // pairing just succeeded, so this never eats a live one.)
  pairAutoCheckFlight++;
  var checkStatus = $('cd-pair-check-status');
  if(checkStatus){ checkStatus.textContent = ''; checkStatus.classList.add('hidden'); }
  var btn = $('btn-cd-pair-refresh');
  btn.disabled = false;
  var status = $('cd-pair-refresh-status');
  status.textContent = '';
  var c = detailCustomer;
  var show = !!(c && detailDevices.probe && business && business.device_endpoint && c.dashboard_token);
  btn.classList.toggle('hidden', !show);
  status.classList.toggle('hidden', !show);
}
$('btn-cd-pair-refresh').addEventListener('click', function(){
  var c = detailCustomer;
  if(!c || !detailDevices.probe) return;
  var saved = String(detailDevices.probe.device_id || '').trim();
  var typed = ($('cd-probe-id').value || '').trim();
  var status = $('cd-pair-refresh-status');
  if(typed !== saved){
    status.textContent = 'Save the new device ID first, then refresh.';
    return;
  }
  if(!business || !business.device_endpoint || !c.dashboard_token) return;
  var btn = $('btn-cd-pair-refresh');
  var flight = ++pairRefreshFlight;
  btn.disabled = true;
  status.textContent = 'Refreshing\u2026';
  fetchLive(c, true, function(err, live){
    if(flight !== pairRefreshFlight || detailCustomer !== c) return;
    btn.disabled = false;
    if(err || !live || live.error){ status.textContent = fetchTimedOut(err) ? 'Refresh timed out — try again in a couple of minutes.' : 'Refresh failed — try again in a couple of minutes.'; return; }
    if(!live.latest){ status.textContent = 'No reading yet — the probe hasn\u2019t reported.'; return; }
    status.textContent = 'Live probe · ' + liveWhen(live.latest.time) + ' — pH ' + liveFmt(live.latest.ph, 2) + ', ORP ' + liveFmt(live.latest.orp, 0);
  });
});

/* ---------------- Phase 35: automatic live check after pairing ------
   A successful pairing used to end there: to learn whether the
   device was actually reporting, the employer had to notice the
   Refresh probe data button and tap it as a separate step. Now
   finishPairDevice flags the customer (pairCheckAfterDraw) and
   drawPairState, which runs once the fresh pairing state is on
   screen, starts this check automatically: the same
   fetchLive(refresh=1) call the Phase 8c Refresh button makes,
   reported on its own line in the Devices card. The pairing
   verdict renders first and stands whatever the check finds; a
   failed or empty check only fills the check line, it never
   makes a good pairing look failed. pairAutoCheckFlight (bumped
   by every redraw in drawPairRefresh) plus the detailCustomer
   identity check keep a stale check from writing into another
   customer's page. Without a device endpoint/token there is
   nothing to check against, so the line simply stays hidden. */
var pairAutoCheckFlight = 0; // bumped to invalidate in-flight auto checks
function startPairAutoCheck(c){
  var status = $('cd-pair-check-status');
  if(!status) return;
  if(!c || !business || !business.device_endpoint || !c.dashboard_token){ status.classList.add('hidden'); return; }
  var flight = ++pairAutoCheckFlight;
  status.classList.remove('hidden');
  status.textContent = 'Checking\u2026';
  fetchLive(c, true, function(err, live){
    if(flight !== pairAutoCheckFlight || detailCustomer !== c) return;
    if(live && isInvalidLinkRes(live)){
      // The backend has no row for this pool: that is a setup-sync
      // state, not a probe state — never report it as "no reading".
      status.textContent = 'Paired in ChemFlow, but the device system doesn\u2019t know this pool yet \u2014 the setup sync may still be landing. Reopen the app, or dose once to send it again.';
      return;
    }
    if(live && live.error){
      status.textContent = 'Paired in ChemFlow, but the device-system check failed. Try Refresh in a minute.';
      return;
    }
    if(!err && live && detailDevices.dispenser && !detailDevices.probe && live.pool && live.pool.dispenser){
      status.textContent = 'Dispenser confirmed \u2014 the device system knows this pool.';
      return;
    }
    if(err || !live || !live.latest){
      status.textContent = 'No reading yet \u2014 the probe hasn\u2019t reported. Make sure it\u2019s powered on and connected, then tap Refresh.';
      return;
    }
    status.textContent = 'Live \u00b7 ' + liveWhen(live.latest.time) + ' \u2014 pH ' + liveFmt(live.latest.ph, 2) + ', ORP ' + liveFmt(live.latest.orp, 0);
  });
}

/* ---------------- Phase 8b: manual chlorine dosing ---------------- */
// Dosing is physical, so the single-dose button needs a confirm
// tap (arm for 5 seconds) before anything is sent. The backend
// endpoint (deployed separately) does the real work: GET
// <device_endpoint>?api=1&pool=<dashboard_token>&dose=1 runs the
// pool's dispenser for that pool's own standard dose duration,
// enforces the probe guards server-side, and notifies the customer
// through the existing dose-notification path. It answers
// {dosed:true} or {dosed:false, reason:<code>}. Both the customer
// detail button and the Customers-view multi-dose panel go through
// the one shared doseCustomer() helper.
var detailDoseFor = null; // customer id the detail dose button is armed for
var doseArmTimer = null;

/* ---------------- Phase 52: per-customer dose length --------------- */
// customers.dose_seconds (phase52.sql): the owner's dose length
// for THIS pool, in seconds. NULL = no override — the device
// backend's default applies (2 minutes, DOSE_SECONDS_DEFAULT).
// The field lives in three editable places, all writing the
// same column: the customer create form, the customer edit
// form, and the detail page's Devices card. Every form PRE-
// FILLS the current default (120) rather than showing a blank,
// per Carter: "use default but also the option to edit".
var DOSE_SECONDS_DEFAULT = 120;
// Pure (exercised in Node): the save value for a dose-length
// field's raw text. Blank → null (follow the backend default).
// The default itself → null too: 120 stored would pin today's
// default onto the customer, while NULL already means exactly
// 120 — so an untouched pre-filled field leaves the customer
// following the default, and clearing the field stores null
// the same way. Any other whole number in [5, 3600] is stored
// as-is. Anything else is an error the form shows verbatim.
function doseSecondsFromField(raw){
  var s = raw == null ? '' : String(raw).trim();
  if(s === '') return { value: null };
  var n = Number(s);
  if(!isFinite(n) || Math.floor(n) !== n) return { error: 'Dose length must be a whole number of seconds.' };
  if(n < 5 || n > 3600) return { error: 'Dose length must be between 5 and 3600 seconds.' };
  if(n === DOSE_SECONDS_DEFAULT) return { value: null };
  return { value: n };
}
// Pure (exercised in Node): what a dose-length field SHOWS for
// a customer — their stored seconds when set (and sane), else
// the current default, pre-filled and editable.
function doseSecondsFieldValue(c){
  var v = c ? c.dose_seconds : null;
  if(typeof v === 'string') v = parseInt(v, 10);
  return (typeof v === 'number' && isFinite(v) && v >= 5 && v <= 3600) ? Math.floor(v) : DOSE_SECONDS_DEFAULT;
}

/* ---------------- Phase 34: dose seconds + countdown + cancel ----- */
// The endpoint now also reports doseSeconds — the pool's standard
// dose length in seconds — on BOTH the live-data response and the
// dose-start response (server patch: phase34-apps-script-patch.md).
// The detail dose button shows that number before the dose starts
// (idle suffix + armed label) and counts it down live once a dose
// started from THIS page is running. Phase 51: while the dose
// runs, the SAME button is the stop control — its label becomes
// "Stop dose" and a tap cancels via the dose=cancel endpoint
// action (there is no separate Cancel button). All of it is
// best-effort: when doseSeconds never arrives, the button
// behaves exactly as it did before Phase 34 — no number, no
// countdown, no cancel. Cancellation is scoped to a dose started
// from this page session; the Office bulk-dose panel is untouched.
var detailDoseSeconds = null; // doseSeconds known for the open customer, or null
var doseRunTimer = null;      // 1s interval while a dose started here counts down
var doseRunFor = null;        // customer object the countdown belongs to
var doseRunTotal = 0;         // total seconds of the running dose
var doseRunEndsAt = 0;        // Date.now() timestamp the running dose ends at
var doseCancelFlight = 0;     // bumped to invalidate an in-flight cancel call
function validDoseSeconds(v){
  var n = (typeof v === 'string') ? parseInt(v, 10) : v;
  if(typeof n !== 'number' || !isFinite(n)) return null;
  n = Math.floor(n);
  return n > 0 ? n : null;
}
function doseSecsText(n){
  return n + (n === 1 ? ' second' : ' seconds');
}
function doseIdleLabel(){
  return 'Dose chlorine now' + (detailDoseSeconds ? ' \u00b7 runs ' + doseSecsText(detailDoseSeconds) : '');
}
// A live-data response for the open customer may carry
// doseSeconds: remember it and refresh the idle button label (an
// armed button keeps its confirm label; a running dose keeps its
// countdown).
function noteDoseSeconds(live){
  var secs = validDoseSeconds(live && live.doseSeconds);
  if(!secs) return;
  detailDoseSeconds = secs;
  var btn = $('btn-cd-dose');
  if(btn && !doseRunFor && btn.dataset.armed !== '1' && !btn.disabled) btn.textContent = doseIdleLabel();
}
function doseSecondsLeft(){
  return Math.max(0, Math.round((doseRunEndsAt - Date.now()) / 1000));
}
function drawDoseCountdown(){
  $('cd-live-status').textContent = 'Dosing\u2026 ' + doseSecsText(doseSecondsLeft());
}
// Ends the countdown UI state: clears the timer, forgets the run,
// and invalidates any in-flight cancel call. Phase 51: the stop
// control is the dose button itself, so an ENABLED dose button
// gets its idle label back here. A DISABLED one (a cancel call is
// in flight on it) is left alone — that caller re-enables it and
// writes the outcome. The status line is never touched here:
// each caller writes the outcome that ended the run.
function stopDoseCountdown(){
  if(doseRunTimer){ clearInterval(doseRunTimer); doseRunTimer = null; }
  doseRunFor = null;
  doseRunTotal = 0;
  doseRunEndsAt = 0;
  doseCancelFlight++;
  var btn = $('btn-cd-dose');
  if(btn && !btn.disabled) btn.textContent = doseIdleLabel();
}
function startDoseCountdown(c, total){
  stopDoseCountdown();
  doseRunFor = c;
  doseRunTotal = total;
  doseRunEndsAt = Date.now() + total * 1000;
  // Phase 51: the dose button stays live during the run as the
  // stop control — enabled, unarmed, labelled "Stop dose" — while
  // the status line carries the live countdown.
  var btn = $('btn-cd-dose');
  btn.disabled = false;
  btn.dataset.armed = '';
  btn.textContent = 'Stop dose';
  drawDoseCountdown();
  doseRunTimer = setInterval(function(){
    if(detailCustomer !== c || doseRunFor !== c){ stopDoseCountdown(); return; }
    if(doseSecondsLeft() <= 0){
      stopDoseCountdown(); // restores the idle label (button is enabled)
      $('cd-live-status').textContent = 'Dose finished.';
      return;
    }
    drawDoseCountdown();
  }, 1000);
}
function cancelDoseCustomer(c, done){
  var url = business.device_endpoint + (business.device_endpoint.indexOf('?') >= 0 ? '&' : '?') +
    'api=1&pool=' + encodeURIComponent(c.dashboard_token || '') + '&dose=cancel';
  fetchWithTimeout(url, { credentials: 'omit', redirect: 'follow' }, 45000).then(function(r){
    if(!r.ok) throw new Error('HTTP ' + r.status);
    return r.json();
  }).then(function(res){
    if(isInvalidLinkRes(res)){
      // The backend has no row for this pool, so nothing it knows
      // about is running: repair the setup sync and report that,
      // not a generic dosing failure.
      repairPairingSync(c, function(ok){
        done({ cancelled: false, reason: ok ? 'invalid_link' : 'sync_failed' });
      });
      return;
    }
    var ran = (res && res.ranSeconds != null) ? parseInt(res.ranSeconds, 10) : NaN;
    if(res && res.cancelled) done({ cancelled: true, ranSeconds: (isNaN(ran) || ran < 0) ? null : ran });
    else done({ cancelled: false, reason: (res && res.reason) || 'error' });
  }, function(e){ done({ cancelled: false, reason: fetchTimedOut(e) ? 'timeout' : 'error' }); });
}
function doseReasonText(reason){
  switch(reason){
    case 'probe_offline': return 'The probe isn\u2019t connected, so dosing is blocked.';
    case 'stale_reading': return 'The last probe reading is too old, so dosing is blocked. Try Refresh first.';
    case 'probe_stuck': return 'The probe looks stuck, so dosing is blocked.';
    case 'no_dispenser': return 'No dispenser is paired to this pool.';
    case 'locked': return 'A dose was just started for this pool — wait a few minutes.';
    case 'not_running': return 'No dose is running for this pool right now.';
    case 'invalid_link': return 'Setup repaired — dose again.';
    case 'sync_failed': return 'Setup sync failed — check your connection, then dose again.';
    case 'timeout': return 'Dosing timed out — it may or may not have started. Check this pool before re-dosing.';
    default: return 'Dosing didn\u2019t start — try again.';
  }
}
function doseCustomer(c, done){
  var url = business.device_endpoint + (business.device_endpoint.indexOf('?') >= 0 ? '&' : '?') +
    'api=1&pool=' + encodeURIComponent(c.dashboard_token || '') + '&dose=1';
  fetchWithTimeout(url, { credentials: 'omit', redirect: 'follow' }, 45000).then(function(r){
    if(!r.ok) throw new Error('HTTP ' + r.status);
    return r.json();
  }).then(function(res){
    // Phase 55: the backend has never heard of this pool (its
    // pairing sync was skipped) — repair the setup on the spot by
    // re-sending the pairing sync, and say so, instead of leaving
    // the generic failure. The next dose should go through. The
    // repair is only claimed when the backend confirms it; a
    // failed sync reports 'sync_failed' instead.
    if(isInvalidLinkRes(res)){
      repairPairingSync(c, function(ok){
        done({ dosed: false, reason: ok ? 'invalid_link' : 'sync_failed' });
      });
      return;
    }
    // Phase 34: doseSeconds rides along on a successful start so
    // the detail button can count the dose down. The bulk-dose
    // panel reads only dosed/reason, so it is unaffected.
    if(res && res.dosed) done({ dosed: true, doseSeconds: validDoseSeconds(res.doseSeconds) });
    else done({ dosed: false, reason: (res && res.reason) || 'error' });
  }, function(e){ done({ dosed: false, reason: fetchTimedOut(e) ? 'timeout' : 'error' }); });
}
function disarmDoseBtn(){
  var btn = $('btn-cd-dose');
  if(doseArmTimer){ clearTimeout(doseArmTimer); doseArmTimer = null; }
  if(btn){ btn.dataset.armed = ''; if(!btn.disabled) btn.textContent = doseIdleLabel(); }
}
function doseBtnTapped(){
  var c = detailCustomer;
  if(!c || detailDoseFor !== c.id) return;
  // Phase 51: while a dose started from this page is running, the
  // button IS the stop control — route the tap to the cancel.
  if(doseRunFor){ doseCancelTapped(); return; }
  var btn = $('btn-cd-dose');
  if(btn.dataset.armed !== '1'){
    // First tap only arms the button — dosing is physical. Phase
    // 34: when the dose length is known, the confirm tap says so.
    btn.dataset.armed = '1';
    btn.textContent = detailDoseSeconds
      ? 'Tap again to dose for ' + doseSecsText(detailDoseSeconds)
      : 'Tap again to confirm dosing';
    doseArmTimer = setTimeout(disarmDoseBtn, 5000);
    return;
  }
  disarmDoseBtn();
  btn.disabled = true;
  $('cd-live-status').textContent = 'Starting dose\u2026';
  doseCustomer(c, function(res){
    if(res.dosed){
      // Phase 34: prefer the start response's own doseSeconds,
      // fall back to the live-data value; with neither, the dose
      // runs with no countdown/cancel, exactly as before.
      var secs = res.doseSeconds || detailDoseSeconds;
      if(secs && detailCustomer === c){
        detailDoseSeconds = secs;
        startDoseCountdown(c, secs);
        return;
      }
      btn.disabled = false;
      btn.textContent = doseIdleLabel();
      if(detailCustomer !== c) return;
      $('cd-live-status').textContent = 'Dose started — running for this pool\u2019s standard time.';
      return;
    }
    btn.disabled = false;
    btn.textContent = doseIdleLabel();
    if(detailCustomer !== c) return;
    $('cd-live-status').textContent = doseReasonText(res.reason);
  });
}
$('btn-cd-dose').addEventListener('click', doseBtnTapped);
// Phase 34/51: cancelling is the safe direction, so stopping is a
// single immediate tap (no arm step) — doseBtnTapped routes here
// while a dose started from this page is running and the button
// reads "Stop dose". It stops the dispenser via the endpoint's
// dose=cancel action. Scoped to a dose started from this page
// session (the countdown is what makes it available).
function doseCancelTapped(){
  var c = detailCustomer;
  if(!c || !doseRunFor || doseRunFor !== c) return;
  var flight = ++doseCancelFlight;
  var btn = $('btn-cd-dose');
  btn.disabled = true;
  $('cd-live-status').textContent = 'Cancelling dose\u2026';
  cancelDoseCustomer(c, function(res){
    if(flight !== doseCancelFlight) return;
    if(detailCustomer !== c || doseRunFor !== c) return; // page moved on; the countdown guard cleans up
    if(res.cancelled){
      var ran = (res.ranSeconds != null) ? res.ranSeconds : (doseRunTotal - doseSecondsLeft());
      btn.disabled = false;
      stopDoseCountdown();
      btn.textContent = doseIdleLabel();
      $('cd-live-status').textContent = 'Dose cancelled after ' + doseSecsText(ran) + '.';
      return;
    }
    if(res.reason === 'not_running'){
      // The server says nothing is running — believe it and reset
      // rather than keep counting down a dose that is not on.
      btn.disabled = false;
      stopDoseCountdown();
      btn.textContent = doseIdleLabel();
      $('cd-live-status').textContent = doseReasonText('not_running');
      return;
    }
    if(res.reason === 'invalid_link' || res.reason === 'sync_failed'){
      // The backend has no row for this pool, so no dose it knows
      // about can be running: reset the local countdown instead of
      // leaving a phantom run on screen.
      btn.disabled = false;
      stopDoseCountdown();
      btn.textContent = doseIdleLabel();
      $('cd-live-status').textContent = doseReasonText(res.reason);
      return;
    }
    if(res.reason === 'timeout'){
      // A stop that timed out is not a start that timed out: the
      // dose may still be running, so the countdown keeps going
      // and the button becomes the stop control again — with
      // wording about stopping, not starting.
      btn.disabled = false;
      $('cd-live-status').textContent = 'Stopping timed out \u2014 the dose may still be running. Check the pool before doing anything else.';
      return;
    }
    // Any other failure: the dose may still be running, so the
    // countdown keeps going and the button becomes the stop
    // control again.
    btn.disabled = false;
    $('cd-live-status').textContent = doseReasonText(res.reason);
  });
}

/* ----- multi-select dosing panel (Office view, Phase 14) ----- */
// Lists every customer with a dispenser paired that this viewer
// may dose: owners see all of them, techs only their assigned
// customers. Doses run strictly one at a time (serial) so the
// backend and the physical dispensers never get parallel hits.
var dosePanelCustomers = [];
var doseRunActive = false;
function renderDosePanel(){
  var card = $('dose-card');
  dosePanelCustomers = [];
  card.classList.add('hidden');
  if(!business || !business.device_endpoint) return;
  var isOwner = me.role === 'owner';
  var visible = customersCache.filter(function(c){
    return c.dashboard_token && (isOwner || c.technician_id === me.id);
  });
  if(!visible.length) return;
  var ids = {};
  visible.forEach(function(c){ ids[c.id] = c; });
  sb.from('devices').select('customer_id').eq('business_id', me.business_id).eq('device_type', 'dispenser').then(function(r){
    if(r.error) return;
    var withDisp = {};
    (r.data || []).forEach(function(d){ if(d.customer_id) withDisp[d.customer_id] = true; });
    dosePanelCustomers = visible.filter(function(c){ return withDisp[c.id]; });
    if(!dosePanelCustomers.length) return;
    $('dose-list').innerHTML = dosePanelCustomers.map(function(c){
      return '<label class="checkrow"><input type="checkbox" class="dose-check" value="' + c.id + '"><span>' + esc(c.name) + '</span></label>';
    }).join('');
    $('dose-all').checked = false;
    $('dose-progress').textContent = '';
    $('dose-results').innerHTML = '';
    card.classList.remove('hidden');
    Array.prototype.forEach.call(document.querySelectorAll('.dose-check'), function(box){
      box.addEventListener('change', updateDoseCount);
    });
    updateDoseCount();
  });
}
function doseSelectedCustomers(){
  var picked = {};
  Array.prototype.forEach.call(document.querySelectorAll('.dose-check'), function(box){
    if(box.checked) picked[box.value] = true;
  });
  return dosePanelCustomers.filter(function(c){ return picked[c.id]; });
}
var bulkDoseArmTimer = null;
var bulkDoseArmedSig = '';
function bulkDoseSig(list){ return list.map(function(c){ return c.id; }).join(','); }
function disarmBulkDose(){
  bulkDoseArmedSig = '';
  if(bulkDoseArmTimer){ clearTimeout(bulkDoseArmTimer); bulkDoseArmTimer = null; }
}
function updateDoseCount(){
  var n = doseSelectedCustomers().length;
  var btn = $('btn-dose-selected');
  // Phase 21: while the bulk-dose button is armed, its label is the
  // confirmation prompt; if the selection changed since arming, the
  // arm is stale and drops.
  if(bulkDoseArmedSig && bulkDoseArmedSig !== bulkDoseSig(doseSelectedCustomers())) disarmBulkDose();
  if(bulkDoseArmedSig){
    btn.textContent = 'Tap again to dose ' + n + ' pool' + (n === 1 ? '' : 's');
    btn.disabled = doseRunActive;
    return;
  }
  btn.textContent = 'Dose selected (' + n + ')';
  btn.disabled = doseRunActive || n === 0;
  var boxes = document.querySelectorAll('.dose-check');
  var all = $('dose-all');
  all.checked = boxes.length > 0 && n === boxes.length;
}
$('dose-all').addEventListener('change', function(){
  var on = $('dose-all').checked;
  Array.prototype.forEach.call(document.querySelectorAll('.dose-check'), function(box){ box.checked = on; });
  updateDoseCount();
});
function doseSerial(list, onProgress, onDone){
  // One dose at a time, in list order — never parallel.
  var results = [];
  var i = 0;
  (function next(){
    if(i >= list.length){ onDone(results); return; }
    onProgress(i + 1, list.length);
    doseCustomer(list[i], function(res){
      results.push({ customer: list[i], result: res });
      i++;
      next();
    });
  })();
}
$('btn-dose-selected').addEventListener('click', function(){
  if(doseRunActive) return;
  var list = doseSelectedCustomers();
  if(!list.length) return;
  // Phase 21: same arm-tap confirmation as the single-pool dose
  // button — the first tap arms (5s), only the second tap doses.
  if(bulkDoseArmedSig !== bulkDoseSig(list)){
    bulkDoseArmedSig = bulkDoseSig(list);
    if(bulkDoseArmTimer) clearTimeout(bulkDoseArmTimer);
    bulkDoseArmTimer = setTimeout(function(){ disarmBulkDose(); updateDoseCount(); }, 5000);
    updateDoseCount();
    return;
  }
  disarmBulkDose();
  doseRunActive = true;
  var btn = $('btn-dose-selected');
  btn.disabled = true;
  $('dose-all').disabled = true;
  Array.prototype.forEach.call(document.querySelectorAll('.dose-check'), function(box){ box.disabled = true; });
  $('dose-results').innerHTML = '';
  doseSerial(list, function(n, total){
    $('dose-progress').textContent = 'Dosing ' + n + ' of ' + total + '\u2026';
  }, function(results){
    doseRunActive = false;
    $('dose-progress').textContent = '';
    $('dose-all').disabled = false;
    Array.prototype.forEach.call(document.querySelectorAll('.dose-check'), function(box){ box.disabled = false; });
    $('dose-results').innerHTML = results.map(function(x){
      var label = x.result.dosed ? 'Dosed' : doseReasonText(x.result.reason);
      return '<div class="stepitem"><span style="flex:1">' + esc(x.customer.name) + '</span>' +
        '<span class="chip' + (x.result.dosed ? ' done' : '') + '">' + esc(label) + '</span></div>';
    }).join('');
    updateDoseCount();
  });
});

/* ---------------- Phase 9: in-app offline-probe alerts ---------------- */
// When the device backend marks a pool's probe Offline (Stage 2:
// ORP and pH frozen for 48h+), the employer and that pool's
// assigned tech are alerted in the Notifications tab (Phase 10).
// (Phase 9 originally drew an Alerts card on the Customers view;
// Phase 14 removed the card with the tab — this sweep now only
// fills the caches the Notifications feed reads.)
// Staff only — this lives
// in the app, never on the customer's public dashboard. The signal
// comes from the same endpoint JSON the live section renders
// (fetchLive): its notifications array carries a row of Type
// "Device Offline" for each day a pool stays offline (entries are
// {time, type, title, message}, the shape dashboard.html merges).
// A pool counts as offline NOW only when no newer probe reading
// has arrived since the newest such row: a differing reading both
// clears the backend's Offline state and advances latest.time past
// the notice, which is how recovery shows up here. Checks are
// bounded to probe-paired customers this viewer may see
// (canUseDashboard: owner = all, tech = assigned only), run at
// most 3 fetches at a time, and definitive results are cached for
// the session, so re-entering the Routes view re-renders from
// the cache instead of refetching (a failed check is the only
// thing retried, on the next visit to the view).
var probeAlertCache = {};   // customer_id -> { offline, since }
var deviceNotifCache = {};  // customer_id -> endpoint notifications array (Phase 10 feed source, filled by the same sweep)
var probeAlertVisible = []; // customer list from the latest directory render
function offlineSignal(live){
  if(!live || live.error) return null; // unknown — caller leaves it uncached
  var off = null;
  (live.notifications || []).forEach(function(n){
    if(n && n.type === 'Device Offline' && (!off || (n.time || 0) > (off.time || 0))) off = n;
  });
  if(!off) return { offline: false, since: null };
  var lt = live.latest && live.latest.time;
  if(lt && off.time && lt > off.time) return { offline: false, since: null };
  return { offline: true, since: off.time || null };
}
function refreshProbeAlerts(list){
  probeAlertVisible = list || [];
  drawProbeAlerts();
  if(!business || !business.device_endpoint) return;
  var visible = probeAlertVisible.filter(function(c){ return c.dashboard_token && canUseDashboard(c); });
  if(!visible.length) return;
  sb.from('devices').select('customer_id').eq('business_id', me.business_id).eq('device_type', 'probe').then(function(r){
    if(r.error) return;
    var paired = {};
    (r.data || []).forEach(function(d){ if(d.customer_id) paired[d.customer_id] = true; });
    var todo = visible.filter(function(c){ return paired[c.id] && !(c.id in probeAlertCache); });
    fetchProbeStatuses(todo, function(){ drawProbeAlerts(); refreshNotifications(); });
  });
}
function fetchProbeStatuses(targets, done){
  var i = 0, inFlight = 0, settled = 0;
  if(!targets.length){ done(); return; }
  (function pump(){
    while(inFlight < 3 && i < targets.length){
      (function(c){
        inFlight++;
        fetchLive(c, false, function(err, live){
          var sig = err ? null : offlineSignal(live);
          if(sig){ probeAlertCache[c.id] = sig; deviceNotifCache[c.id] = (live && live.notifications) || []; }
          inFlight--; settled++;
          if(settled >= targets.length) done(); else pump();
        });
      })(targets[i++]);
    }
  })();
}
function drawProbeAlerts(){
  // Phase 14: the Customers-view Alerts card no longer exists —
  // offline-probe alerts surface in the Notifications tab feed
  // (Phase 10), which reads deviceNotifCache, filled by this same
  // sweep. refreshProbeAlerts / fetchProbeStatuses are unchanged;
  // there is simply no card left to draw.
}

/* ---------------- Phase 10: Notifications tab ---------------- */
// One feed for everything the business side needs to see, behind
// its own tab with an Instagram-style unseen-count badge:
//   (a) Device notifications — every row of the endpoint JSON's
//       notifications array from the last 30 days, all types
//       (Device Offline, Low ORP Email, Chlorine Added, … — the
//       same rows behind the emailed alerts). They ride the
//       Phase 9 sweep: fetchProbeStatuses stashes each fetched
//       customer's array in deviceNotifCache and the settle hook
//       rebuilds this feed. No second fetch path.
//   (c) Coverage (Phase 23) — coverageNotifItems below turns
//       coverage_requests + coverage_candidates into feed items
//       (offered to me / needs the employer's decision / my
//       request accepted, approved, or denied), so coverage gets
//       the same unseen-count badge as everything else instead of
//       sitting silently in the Coverage tab. Tapping one opens
//       the Coverage tab.
//   (d) Jobs (Phase 27) — jobNotifItems below turns the signed-in
//       tech's own open, dated, due-or-overdue assigned jobs into
//       feed items with the same badge; tapping one opens the
//       customer, where the due-job banner sits at the top.
//       Owners get no per-job items (Office/Reports oversight).
//   (e) Tech visit notes (Phase 38) — noteNotifItems below turns
//       recent visits carrying a note written on a TECH's visit
//       into feed items for the OWNER only (the loader is gated
//       to owners, so techs never see them). Derived from the
//       visits row itself, so a note saved offline notifies as
//       soon as it syncs — no save-path hook to miss.
//   (b) Service due / overdue — computed here from customers +
//       visits. A pool's due date D is the most recent date
//       ≤ today whose weekday is the customer's service_day
//       (Phase 17: for a planned pool, D is the plan's current
//       occurrence — frequency + timeframe aware, see
//       serviceDueInfo); the
//       pool is covered when a completed visit (finished_at set —
//       the route view's rule in finishRenderRoute) started on a
//       date in [D, D+6]. Uncovered: "Due for service today" when
//       D is today, "Service overdue" when D is in the past.
// Visibility matches the rest of the app (canUseDashboard: the
// owner sees every pool, a tech only pools assigned to them);
// inactive customers never reach customersCache. Seen state is
// per user, in localStorage (cf_notif_seen_<profile id>, capped
// at 300 ids, oldest dropped): the tab badge counts feed items
// not in the seen set, and opening the tab marks everything
// currently listed as seen.
var notifFeed = [];
var notifFeedBuilt = false;
function notifSeenKey(){ return 'cf_notif_seen_' + (me ? me.id : 'anon'); }
function notifSeenList(){
  try { var a = JSON.parse(localStorage.getItem(notifSeenKey()) || '[]'); return Array.isArray(a) ? a : []; }
  catch(e){ return []; }
}
function notifSeenSet(){
  var out = {};
  notifSeenList().forEach(function(id){ out[id] = true; });
  return out;
}
function notifMarkSeen(ids){
  var arr = notifSeenList(), have = {};
  arr.forEach(function(id){ have[id] = true; });
  (ids || []).forEach(function(id){ if(id && !have[id]){ arr.push(id); have[id] = true; } });
  if(arr.length > 300) arr = arr.slice(arr.length - 300);
  try { localStorage.setItem(notifSeenKey(), JSON.stringify(arr)); } catch(e){}
}
function updateNotifBadge(){
  var badge = $('tab-notifications-badge');
  if(!badge) return;
  var seen = notifSeenSet(), n = 0;
  notifFeed.forEach(function(it){ if(!seen[it.id]) n++; });
  badge.textContent = n ? String(n) : '';
  badge.classList.toggle('hidden', !n);
}
/* ---------------- Phase 17: service plans (frequency + timeframe) ----
   A regular-service quote, once approved, writes its plan onto the
   customer: service_frequency (Phase 33: an integer DAY COUNT —
   7 = weekly, 14 = every 2 weeks, 30 = every 30 days; null = 7,
   and freqDays coerces any legacy text), service_start /
   service_end (date strings or null = unbounded),
   service_quote_id. serviceDueInfo generalizes the Phase 10
   weekly rule over those fields. A customer with NO plan fields
   reduces to the plain weekly rule everywhere below, and
   serviceItemFor keeps its original code path for them.
   All helpers are pure and work on local-midnight Dates. */
function hasServicePlan(c){
  return !!(c && (c.service_frequency || c.service_start || c.service_end || c.service_quote_id));
}
function dayStartOf(d){ var x = new Date(d); x.setHours(0, 0, 0, 0); return x; }
function addDaysTo(d, n){ var x = new Date(d); x.setDate(x.getDate() + n); return x; }
function firstWeekdayOnOrAfter(d, idx){
  var x = dayStartOf(d);
  x.setDate(x.getDate() + ((idx - x.getDay() + 7) % 7));
  return x;
}
// Whole calendar days from a to b (both local-midnight Dates).
// Rounding absorbs the DST hour, so the stepping math below
// stays in exact calendar days.
function daysBetween(a, b){
  return Math.round((dayStartOf(b).getTime() - dayStartOf(a).getTime()) / 86400000);
}
// Anchor occurrence for a stepping plan (Phase 33): the first
// occurrence every other occurrence is counted from. A plan
// with a start anchors on its own first service weekday on or
// after the start; an unanchored plan anchors on the same
// weekday in a fixed epoch week (the week of 1970-01-04, a
// Sunday) so its phase is stable across renders — the
// pre-Phase 33 unanchored-biweekly rule, now applied to every
// day-count so an existing start-less 14-day customer keeps
// exactly the phase it had.
function planAnchor(c, idx){
  if(c.service_start) return firstWeekdayOnOrAfter(parseDateOnly(c.service_start), idx);
  return firstWeekdayOnOrAfter(new Date(1970, 0, 4), idx);
}
// First occurrence on/after `date` (Phase 33): occurrences are
// anchor + k × N days for the plan's day-count N (freqDays). For
// N = 7 this is exactly the old weekly rule — every service
// weekday from the anchor on; for N = 14 with a start anchor it
// reproduces the old biweekly rule. N not a multiple of 7
// drifts across weekdays BY DESIGN ("every 10 days" means every
// 10 days), and every consumer below works off these occurrence
// dates, never a bare weekday match.
function firstOccurrenceOnOrAfter(c, date){
  var idx = WEEKDAY_NAMES.indexOf(c.service_day || '');
  if(idx < 0) return null;
  var anchor = planAnchor(c, idx);
  var d = dayStartOf(date);
  if(d <= anchor) return anchor;
  var n = freqDays(c.service_frequency);
  var steps = Math.ceil(daysBetween(anchor, d) / n);
  return addDaysTo(anchor, steps * n);
}
// All occurrences in [from, to] (local dates), ascending.
function serviceOccurrences(c, from, to){
  var idx = WEEKDAY_NAMES.indexOf(c.service_day || '');
  if(idx < 0) return [];
  var n = freqDays(c.service_frequency);
  var out = [];
  var o = firstOccurrenceOnOrAfter(c, from);
  var end = dayStartOf(to);
  while(o && o <= end){ out.push(o); o = addDaysTo(o, n); }
  return out;
}
// Phase 52: the local calendar date the customer was created.
// A customer cannot be due before it existed, so occurrences
// before this date never count (serviceDueInfo's floor, and the
// unplanned path in serviceItemFor). Null when created_at is
// missing or unparseable — those customers behave exactly as
// they did before Phase 52. Pure (exercised in Node).
function customerCreatedDate(c){
  if(!c || !c.created_at) return null;
  var t = Date.parse(c.created_at);
  if(isNaN(t)) return null;
  return dayStartOf(new Date(t));
}
// The generalized due picture for one customer at `now`:
//   state: 'unscheduled' (no usable service_day), 'before'
//     (today < service_start), 'ended' (today > service_end),
//     else 'active'. inWindow mirrors state === 'active'.
//   currentDue: the most recent occurrence ≤ today inside
//     [service_start, service_end], or null when none yet.
//   nextDue: the first occurrence ≥ today inside the window
//     (for 'before', the first occurrence on/after the start).
function serviceDueInfo(c, now){
  now = now || new Date();
  var today = dayStartOf(now);
  var idx = WEEKDAY_NAMES.indexOf((c && c.service_day) || '');
  if(idx < 0) return { inWindow: false, nextDue: null, currentDue: null, state: 'unscheduled' };
  var startD = c.service_start ? parseDateOnly(c.service_start) : null;
  var endD = c.service_end ? parseDateOnly(c.service_end) : null;
  // Phase 52: existence floor — the effective start is the
  // later of service_start and the customer's creation date,
  // so no occurrence from before the customer existed can
  // become its currentDue (a customer created today with a
  // service day earlier this week is NOT overdue).
  var createdD = customerCreatedDate(c);
  var floorD = startD;
  if(createdD && (!floorD || createdD > floorD)) floorD = createdD;
  var state = 'active';
  if(startD && today < startD) state = 'before';
  else if(endD && today > endD) state = 'ended';
  // Phase 33: the scan window scales with the day-count — a
  // long-interval plan's current occurrence can sit nearly N
  // days back (the old fixed ±70 covered every named cadence).
  var span = Math.max(70, freqDays(c.service_frequency) + 7);
  var occ = serviceOccurrences(c, addDaysTo(today, -span), addDaysTo(today, span));
  var currentDue = null;
  for(var i = 0; i < occ.length; i++){
    var o = occ[i];
    if(o > today) break;
    if(floorD && o < floorD) continue;
    if(endD && o > endD) continue;
    currentDue = o;
  }
  var nextDue = null;
  var cand = firstOccurrenceOnOrAfter(c, state === 'before' && startD ? startD : today);
  if(cand && (!floorD || cand >= floorD) && (!endD || cand <= endD)) nextDue = cand;
  return { inWindow: state === 'active', nextDue: nextDue, currentDue: currentDue, state: state };
}
// True when today is one of the customer's service occurrences
// (the route-builder's scheduled test). For an unplanned weekly
// customer this is exactly "service_day is today's weekday".
function isServiceOccurrence(c, now){
  var t = dayStartOf(now || new Date());
  var info = serviceDueInfo(c, t);
  return !!(info.currentDue && dateKeyOf(info.currentDue) === dateKeyOf(t));
}
// Pure due/overdue decision for one customer (exercised in Node):
// completedKeys = local date keys (YYYY-MM-DD) of that customer's
// completed visits. Returns the feed item, or null when the pool
// is covered or has no usable service_day. The item id carries
// the due date, so a new scheduled week produces a new id.
function serviceItemFor(c, completedKeys, now){
  var idx = WEEKDAY_NAMES.indexOf(c.service_day || '');
  if(idx < 0) return null;
  var start = new Date(now); start.setHours(0, 0, 0, 0);
  var due;
  if(hasServicePlan(c)){
    // Phase 17: frequency + timeframe aware. No item before the
    // plan starts or after it ends; the due date is the plan's
    // current occurrence, covered by the same [D, D+6] window.
    var info = serviceDueInfo(c, now);
    if(!info.currentDue || info.state !== 'active') return null;
    due = info.currentDue;
  } else {
    due = new Date(start);
    due.setDate(due.getDate() - ((due.getDay() - idx + 7) % 7));
    // Phase 52: that most-recent occurrence can predate the
    // customer itself (created this week, service day earlier
    // in the week). Occurrences are weekly here, so when it
    // does, no countable occurrence has happened yet — the
    // customer is not due, let alone overdue.
    var createdFloor = customerCreatedDate(c);
    if(createdFloor && due < createdFloor) return null;
  }
  var dueKey = dateKeyOf(due);
  var end = new Date(due); end.setDate(end.getDate() + 6);
  var endKey = dateKeyOf(end);
  var covered = (completedKeys || []).some(function(k){ return k >= dueKey && k <= endKey; });
  if(covered) return null;
  var days = Math.round((start - due) / 86400000);
  var kind = days === 0 ? 'due' : 'overdue';
  return {
    id: c.id + '|' + dueKey + '|' + kind,
    customerId: c.id, customer: c, kind: kind, time: due.getTime(),
    line1: kind === 'due' ? 'Due for service today'
      : 'Service overdue — was due ' + fmtServiceDate(dueKey) + ' · ' + days + (days === 1 ? ' day' : ' days') + ' overdue',
    line2: '',
    chip: kind === 'due' ? 'Due today' : 'Overdue', chipWarn: true
  };
}
/* ---------------- Phase 18: per-quote service reminders ----
   A technician picks, per assigned recurring service, how early
   its reminder appears in their Notifications (Settings → "My
   service reminders"). Prefs live in quote_notify_prefs, keyed
   by (quote_id, profile_id = the assigned membership); lead_days
   -1 means Off, and NO row means the default: 1 day before. */
function myMembershipIds(){ return memberships.map(function(m){ return m.id; }); }
// The caller's effective lead for a quote: the saved per-quote
// pref when one exists (Phase 18 fine-tuning wins), else the
// caller's Phase 22 global lead, else the 1-day default. Pure.
function quoteLeadFor(prefs, quoteId, globalLead){
  if(prefs && Object.prototype.hasOwnProperty.call(prefs, quoteId)) return prefs[quoteId];
  return (globalLead == null) ? 1 : globalLead;
}
/* ---------------- Phase 22: simple global reminder prefs ----
   One row per membership in reminder_prefs (Settings → "My
   service reminders", top block): how EARLY to be reminded about
   upcoming stops (lead_days, -1 = Off) and HOW OFTEN (repeat_daily:
   once on the lead day, or every day until serviced). Applies to
   techs and the employer alike — it is each person's own pref,
   scoped by RLS to their own membership. No row = defaults
   (1 day before, Once). A missing table (phase22.sql not applied
   yet) degrades silently to those defaults. */
var REMINDER_GLOBAL_DEFAULTS = { lead_days: 1, repeat_daily: false };
var reminderGlobalLoaded = { lead_days: 1, repeat_daily: false };
// Pure: should a reminder for one occurrence be in the feed, and
// under what id? Once mode fires only ON the exact lead day and
// keeps a stable per-occurrence id (seen once, stays seen);
// every-day mode is present from the lead day through the service
// day and its id carries today's key, so it re-badges each
// morning until the stop is serviced.
function reminderItemFor(opts){
  opts = opts || {};
  var lead = (opts.leadDays == null) ? 1 : opts.leadDays;
  if(lead < 0) return null;
  if(opts.serviced) return null;
  var d = opts.daysUntil;
  if(d == null || d < 0 || d > lead) return null;
  var rel = d === 0 ? 'today' : d === 1 ? 'tomorrow' : 'in ' + d + ' days';
  if(!opts.repeatDaily){
    if(d !== lead) return null;
    return { id: 'reminder|' + opts.occurrenceKey, occurrenceKey: opts.occurrenceKey, daysUntil: d, repeatDaily: false, rel: rel };
  }
  return { id: 'reminder|' + opts.occurrenceKey + '|' + opts.todayKey, occurrenceKey: opts.occurrenceKey, daysUntil: d, repeatDaily: true, rel: rel };
}
// The signed-in (active) membership's global pref row, or the
// defaults. Never rejects: a missing table / load error falls
// back silently so the feed and Settings never break pre-SQL.
function loadReminderPrefs(){
  if(!me) return Promise.resolve({ lead_days: REMINDER_GLOBAL_DEFAULTS.lead_days, repeat_daily: REMINDER_GLOBAL_DEFAULTS.repeat_daily });
  var dflt = function(){ return { lead_days: REMINDER_GLOBAL_DEFAULTS.lead_days, repeat_daily: REMINDER_GLOBAL_DEFAULTS.repeat_daily }; };
  return sb.from('reminder_prefs').select('*').eq('membership_id', me.id).then(function(r){
    if(r.error || !r.data || !r.data.length) return dflt();
    return { lead_days: r.data[0].lead_days, repeat_daily: !!r.data[0].repeat_daily };
  }, dflt);
}
// The upsert payload for a pref change. Pure.
function quotePrefRow(quoteId, profileId, leadDays){
  return { quote_id: quoteId, profile_id: profileId, lead_days: leadDays, updated_at: new Date().toISOString() };
}
var quoteReminderCache = { quotes: [], prefs: {}, globalLead: 1, repeatDaily: false };
// The caller's approved quotes (assigned to any of their
// memberships, in this business) plus their pref rows. A missing
// prefs table (the Phase 18 migration not applied yet) degrades
// to all-defaults instead of breaking the feed.
function loadQuoteReminderData(){
  if(!me || !memberships.length) return Promise.resolve({ quotes: [], prefs: {}, globalLead: 1, repeatDaily: false });
  var ids = myMembershipIds();
  return Promise.all([
    sb.from('quotes').select('*').eq('business_id', me.business_id).eq('status', 'approved').in('technician_id', ids)
      .then(function(r){ return r.data || []; }, function(){ return []; }),
    sb.from('quote_notify_prefs').select('*').in('profile_id', ids)
      .then(function(r){ return r.data || []; }, function(){ return []; }),
    loadReminderPrefs()
  ]).then(function(res){
    var prefs = {};
    res[1].forEach(function(p){ prefs[p.quote_id] = p.lead_days; });
    quoteReminderCache = { quotes: res[0], prefs: prefs, globalLead: res[2].lead_days, repeatDaily: res[2].repeat_daily };
    reminderGlobalLoaded = { lead_days: res[2].lead_days, repeat_daily: res[2].repeat_daily };
    return quoteReminderCache;
  });
}
// Pure: the 'upcoming' feed item for one assigned plan quote, or
// null. lead < 0 (Off) suppresses; the item appears once the
// next occurrence is within `lead` days and that occurrence is
// not already covered by a completed visit ([O, O+6] window —
// the serviceItemFor rule). completedKeys are the customer's
// completed-visit local date keys.
function quoteReminderItem(q, c, lead, completedKeys, now, repeatDaily){
  if(lead == null) lead = 1;
  if(lead < 0) return null;
  if(!q || !c || c.service_quote_id !== q.id) return null;
  var occ = serviceDueInfo(c, now).nextDue;
  if(!occ) return null;
  var daysUntil = Math.round((dayStartOf(occ) - dayStartOf(now || new Date())) / 86400000);
  var occKey = dateKeyOf(occ);
  var endKey = dateKeyOf(addDaysTo(occ, 6));
  var covered = (completedKeys || []).some(function(k){ return k >= occKey && k <= endKey; });
  // Phase 22: the pure gate decides presence + id. Once mode
  // fires only on the exact lead day (stable id); every-day mode
  // (the caller's global repeat choice) is present from the lead
  // day through the service day with a per-day id (re-badges).
  var gate = reminderItemFor({
    daysUntil: daysUntil, leadDays: lead, repeatDaily: !!repeatDaily,
    occurrenceKey: 'quote-notify|' + q.id + '|' + occKey,
    todayKey: dateKeyOf(now || new Date()), serviced: covered
  });
  if(!gate) return null;
  return {
    id: gate.id,
    customerId: c.id, customer: c, kind: 'upcoming', time: occ.getTime(), occKey: occKey,
    line1: 'Upcoming service',
    line2: 'Due ' + fmtServiceDate(occKey) + ' (' + gate.rel + ')',
    chip: 'Upcoming', chipWarn: false
  };
}
function planSummaryOf(c){
  return (c.service_day ? c.service_day + 's' : 'No set day') + ' · ' + freqLabel(c.service_frequency);
}
var REMINDER_LEAD_OPTIONS = [[-1, 'Off'], [0, 'Same day'], [1, '1 day before'], [2, '2 days before'], [3, '3 days before'], [7, '1 week before']];
// Phase 22: the global block at the top of the reminders card.
// Selects are set from the loaded pref; saving is instant (on
// change, no Save button — Apple-Reminders style). On error the
// selects revert to the last loaded values.
function renderReminderGlobal(data){
  var leadSel = $('rem-global-lead'), repSel = $('rem-global-repeat');
  if(!leadSel || !repSel) return;
  var g = (data && data.globalLead != null) ? { lead_days: data.globalLead, repeat_daily: !!data.repeatDaily }
    : { lead_days: reminderGlobalLoaded.lead_days, repeat_daily: reminderGlobalLoaded.repeat_daily };
  reminderGlobalLoaded = { lead_days: g.lead_days, repeat_daily: g.repeat_daily };
  leadSel.value = String(g.lead_days);
  repSel.value = g.repeat_daily ? 'daily' : 'once';
  leadSel.onchange = saveReminderGlobal;
  repSel.onchange = saveReminderGlobal;
}
function revertReminderGlobal(){
  var leadSel = $('rem-global-lead'), repSel = $('rem-global-repeat');
  if(leadSel) leadSel.value = String(reminderGlobalLoaded.lead_days);
  if(repSel) repSel.value = reminderGlobalLoaded.repeat_daily ? 'daily' : 'once';
}
function saveReminderGlobal(){
  if(!me) return;
  var leadSel = $('rem-global-lead'), repSel = $('rem-global-repeat');
  if(!leadSel || !repSel) return;
  var lead = Number(leadSel.value);
  var repeat = repSel.value === 'daily';
  var row = { membership_id: me.id, lead_days: lead, repeat_daily: repeat, updated_at: new Date().toISOString() };
  sb.from('reminder_prefs').upsert(row, { onConflict: 'membership_id' }).then(function(r){
    if(r.error){ showErr('reminders-err', r.error.message); revertReminderGlobal(); return; }
    reminderGlobalLoaded = { lead_days: lead, repeat_daily: repeat };
    quoteReminderCache.globalLead = lead;
    quoteReminderCache.repeatDaily = repeat;
    showOk('reminders-ok', 'Saved.');
    refreshNotifications();
  }, function(){
    showErr('reminders-err', 'Could not save your reminder settings. Check your connection and try again.');
    revertReminderGlobal();
  });
}
function renderQuoteReminders(){
  var listEl = $('reminders-list');
  if(!listEl || !me) return;
  showErr('reminders-err', '');
  loadCustomersCache().then(loadQuoteReminderData).then(function(data){
    renderReminderGlobal(data);
    var rows = [];
    data.quotes.forEach(function(q){
      var c = customersCache.filter(function(x){ return x.id === q.customer_id; })[0];
      if(c && c.service_quote_id === q.id) rows.push({ q: q, c: c });
    });
    if(!rows.length){
      listEl.innerHTML = '<p class="muted">No recurring services are assigned to you right now. When an approved quote puts a pool on your route, its reminder can be set here.</p>';
      return;
    }
    listEl.innerHTML = rows.map(function(rw){
      var lead = quoteLeadFor(data.prefs, rw.q.id, data.globalLead);
      var info = serviceDueInfo(rw.c, new Date());
      var nextTxt = info.nextDue ? 'Next: ' + fmtServiceDate(dateKeyOf(info.nextDue)) : 'No upcoming service in its dates';
      var opts = REMINDER_LEAD_OPTIONS.map(function(o){
        return '<option value="' + o[0] + '"' + (lead === o[0] ? ' selected' : '') + '>' + o[1] + '</option>';
      }).join('');
      return '<div class="stepitem"><span style="flex:1">' + esc(rw.c.name) +
        '<div class="muted">' + esc(planSummaryOf(rw.c)) + ' · ' + esc(nextTxt) + '</div></span>' +
        '<select data-qrem="' + rw.q.id + '" data-qrem-prof="' + rw.q.technician_id + '">' + opts + '</select></div>';
    }).join('');
    Array.prototype.forEach.call(listEl.querySelectorAll('[data-qrem]'), function(sel){
      sel.addEventListener('change', function(){
        var row = quotePrefRow(sel.getAttribute('data-qrem'), sel.getAttribute('data-qrem-prof'), Number(sel.value));
        sb.from('quote_notify_prefs').upsert(row, { onConflict: 'quote_id,profile_id' }).then(function(r){
          if(r.error){ showErr('reminders-err', r.error.message); return; }
          quoteReminderCache.prefs[row.quote_id] = row.lead_days;
          showOk('reminders-ok', 'Reminder saved.');
          refreshNotifications();
        });
      });
    });
  });
}
/* ---------------- Phase 23: coverage in the feed ----------------
   Pure item generator (harness-exercised). Inputs are plain data
   so it can be eval'd in Node: the business's coverage requests
   and candidate rows, the caller's membership ids, their role,
   the business coverage mode (business.settings.coverage_auto /
   coverage_auto_techs — the same settings covAccept reads), name
   maps, nowMs, and the feed's recency window in days.
   Item ids are stable per request + state (cov:<id>:<state>), so
   the seen-set badges each state exactly once.
   States:
     offered  — I am a candidate with status 'notified' on an
                OPEN request (declined/accepted candidates and
                non-open requests get nothing).
     pending  — I am the owner and the request sits in the
                employer section of renderCoverage: status
                'pending_approval' (Approve/Deny) or 'open'
                (direct-assign). An auto-approved request is
                already 'approved', so it never fires this — no
                decision is needed in auto modes for it.
     accepted — I am the requester and a tech has accepted
                (status 'pending_approval', accepted_by someone
                else). An auto-approved accept skips this state
                and lands on 'approved' instead.
     approved / denied — I am the requester and the employer (or
                an auto rule) decided, recently (decided_at, else
                created_at, within windowDays). Older outcomes and
                cancelled requests produce nothing. */
function coverageNotifItems(opts){
  opts = opts || {};
  var my = {};
  (opts.myIds || []).forEach(function(id){ if(id) my[id] = true; });
  var isOwner = opts.role === 'owner';
  var nowMs = opts.nowMs != null ? opts.nowMs : Date.now();
  var windowMs = (opts.windowDays || 30) * 86400000;
  var custName = function(id){ return (opts.customerNames && opts.customerNames[id]) || 'A customer'; };
  var profName = function(id){ return (opts.profileNames && opts.profileNames[id]) || 'A tech'; };
  var tms = function(v){ var t = v ? Date.parse(v) : NaN; return isNaN(t) ? 0 : t; };
  var candByReq = {};
  (opts.candidates || []).forEach(function(c){
    if(!c || !c.request_id) return;
    (candByReq[c.request_id] = candByReq[c.request_id] || []).push(c);
  });
  var items = [];
  (opts.requests || []).forEach(function(req){
    if(!req || req.status === 'cancelled') return;
    var base = {
      requestId: req.id, customerId: req.customer_id,
      customerName: custName(req.customer_id), serviceDate: req.service_date,
      requesterId: req.requester_id, requesterName: profName(req.requester_id),
      acceptedById: req.accepted_by || null,
      acceptedByName: req.accepted_by ? profName(req.accepted_by) : ''
    };
    var push = function(state, time){
      items.push(Object.assign({}, base, { id: 'cov:' + req.id + ':' + state, state: state, time: time || 0 }));
    };
    // (a) offered to me as a candidate
    var myCand = (candByReq[req.id] || []).filter(function(c){ return my[c.tech_id]; })[0];
    if(req.status === 'open' && myCand && myCand.status === 'notified'){
      push('offered', tms(req.created_at));
    }
    // (b) employer decision needed — mirrors renderCoverage's
    // employer section (pending_approval + open, all modes).
    if(isOwner && (req.status === 'pending_approval' || req.status === 'open')){
      push('pending', tms(req.created_at));
    }
    // (c) requester outcomes
    if(my[req.requester_id]){
      if(req.status === 'pending_approval' && req.accepted_by && !my[req.accepted_by]){
        push('accepted', tms(req.decided_at) || tms(req.created_at));
      }
      if(req.status === 'approved' || req.status === 'denied'){
        var decidedMs = tms(req.decided_at) || tms(req.created_at);
        if(decidedMs && (nowMs - decidedMs) <= windowMs) push(req.status, decidedMs);
      }
    }
  });
  return items;
}
// One extra query set for the feed (requests + candidates +
// customer names, the loadCoverage pattern) — never per-item,
// and any failure degrades to no coverage items so the rest of
// the feed still builds.
function loadCoverageNotifData(){
  if(!me) return Promise.resolve(null);
  return Promise.all([
    sb.from('coverage_requests').select('*').eq('business_id', me.business_id)
      .then(function(r){ return r.data || []; }, function(){ return []; }),
    sb.from('coverage_candidates').select('*')
      .then(function(r){ return r.data || []; }, function(){ return []; }),
    sb.from('customers').select('id, name').eq('business_id', me.business_id)
      .then(function(r){ return r.data || []; }, function(){ return []; })
  ]).then(function(res){
    var ids = {};
    res[0].forEach(function(r){ ids[r.id] = true; });
    var customerNames = {};
    customersCache.forEach(function(c){ customerNames[c.id] = c.name; });
    res[2].forEach(function(c){ customerNames[c.id] = c.name; });
    var profileNames = {};
    Object.keys(profilesMap).forEach(function(id){
      var p = profilesMap[id];
      profileNames[id] = p.name || p.email || 'A tech';
    });
    return {
      requests: res[0],
      candidates: res[1].filter(function(c){ return ids[c.request_id]; }),
      customerNames: customerNames, profileNames: profileNames
    };
  }).catch(function(){ return null; });
}
// Feed-item text for one coverage item (display only; the pure
// generator above decides presence and ids).
function coverageFeedItem(ci){
  var cust = customersCache.filter(function(x){ return x.id === ci.customerId; })[0]
    || { id: ci.customerId, name: ci.customerName };
  var when = fmtServiceDate(ci.serviceDate);
  var line1 = '', line2 = when, chipWarn = false;
  if(ci.state === 'offered'){
    line1 = ci.requesterName + ' needs coverage';
  } else if(ci.state === 'pending'){
    line1 = 'Coverage needs your decision';
    line2 = when + ' · Asked by ' + ci.requesterName + (ci.acceptedByName ? ' · Accepted by ' + ci.acceptedByName : ' · No taker yet');
    chipWarn = true;
  } else if(ci.state === 'accepted'){
    line1 = ci.acceptedByName + ' accepted your coverage';
  } else if(ci.state === 'approved'){
    line1 = 'Coverage approved';
    if(ci.acceptedByName) line2 = when + ' · Covered by ' + ci.acceptedByName;
  } else if(ci.state === 'denied'){
    line1 = 'Coverage denied';
    chipWarn = true;
  }
  return {
    id: ci.id, customerId: ci.customerId, customer: cust, kind: 'coverage',
    requestId: ci.requestId, covState: ci.state, gotoCoverage: true, time: ci.time,
    line1: line1, line2: line2, chip: 'Coverage', chipWarn: chipWarn
  };
}
/* ---------------- Phase 54: coverage deep links ----------------
   Coverage emails and texts link HERE — into the app, never to
   a standalone accept/decline page:
   https://app.genesischemflow.com/?cov=<request id>
   On load (after sign-in, via enterApp) the app opens the
   Notifications tab and highlights that request's coverage
   item; tapping it lands on the Coverage tab, where Accept /
   Decline live, exactly as for any in-app arrival. When the
   request has no feed item for this user (already decided, or
   another business's), the Coverage tab opens directly. The
   parameter is consumed once and stripped from the URL. */
var APP_BASE_URL = 'https://app.genesischemflow.com';
// Phase 54.1: the coverage request a ?cov= deep link is pointing
// at. drawNotifFeed renders the cov-focus class from THIS state,
// so the highlight survives the feed's re-renders (a one-off
// classList.add on the row did not — the next render wiped it).
// Cleared when the user taps any notification row or switches
// to a tab other than Notifications.
var covFocusRequestId = null;
function coverageDeepLinkFor(requestId){
  return APP_BASE_URL + '/?cov=' + encodeURIComponent(requestId || '');
}
function handleCoverageDeepLink(){
  var reqId = null;
  try { reqId = new URLSearchParams(window.location.search).get('cov'); } catch(e){ /* ignore */ }
  if(!reqId) return;
  try {
    var url = new URL(window.location.href);
    url.searchParams.delete('cov');
    window.history.replaceState(null, '', url.toString());
  } catch(e){ /* ignore */ }
  openCoverageRequest(reqId);
}
function openCoverageRequest(requestId){
  covFocusRequestId = requestId;
  showTab('notifications');
  refreshNotifications().then(function(){
    drawNotifFeed();
    var idx = -1;
    notifFeed.forEach(function(it, i){
      if(it.kind === 'coverage' && it.requestId === requestId) idx = i;
    });
    if(idx < 0){ showTab('coverage'); return; }
    var row = document.querySelector('[data-notif="' + idx + '"]');
    if(row && row.scrollIntoView) row.scrollIntoView({ behavior: 'smooth', block: 'center' });
  });
}

/* ---------------- Phase 27: jobs in the tech's Notifications ----
   Due jobs assigned to ME ride the same feed + badge as coverage
   (Phase 23 pattern): one item per open job whose scheduled_date
   is today or past, id 'job:<id>:due:<scheduled_date>' — stable,
   so it badges once per job; a reschedule to a new date is a new
   item on purpose. Owners get NO per-job items (their oversight
   lives in Office/Reports; per-job items would flood the feed) —
   loadJobNotifData returns null for them. */
// Pure (exercised in Node): my open, dated, due-or-overdue jobs.
function jobNotifItems(opts){
  opts = opts || {};
  var my = {};
  (opts.myIds || []).forEach(function(id){ if(id) my[id] = true; });
  var todayKey = opts.todayKey || '';
  var today = parseDateOnly(todayKey);
  var items = [];
  (opts.jobs || []).forEach(function(j){
    if(!j || !j.id) return;
    if(OPEN_JOB_STATUSES.indexOf(j.status) < 0) return;
    if(!j.technician_id || !my[j.technician_id]) return;
    if(!j.scheduled_date || j.scheduled_date > todayKey) return;
    var d = parseDateOnly(j.scheduled_date);
    var overdueDays = (today && d) ? Math.round((today.getTime() - d.getTime()) / 86400000) : 0;
    items.push({
      id: 'job:' + j.id + ':due:' + j.scheduled_date,
      jobId: j.id, customerId: j.customer_id,
      customerName: (opts.customerNames && opts.customerNames[j.customer_id]) || 'A customer',
      title: j.title || 'Job', scheduledDate: j.scheduled_date,
      overdueDays: overdueDays, time: d ? d.getTime() : 0
    });
  });
  return items;
}
// ONE query for the feed (my open jobs, dated, due <= today) —
// never per-item, and any failure degrades to no job items so
// the rest of the feed still builds (coverage precedent).
function loadJobNotifData(){
  if(!me || me.role === 'owner') return Promise.resolve(null);
  var ids = myMembershipIds();
  if(!ids.length) return Promise.resolve(null);
  return sb.from('jobs').select('id, customer_id, title, status, scheduled_date, technician_id')
    .eq('business_id', me.business_id).in('status', OPEN_JOB_STATUSES)
    .in('technician_id', ids)
    .not('scheduled_date', 'is', null).lte('scheduled_date', dateKey())
    .then(function(r){ return (r && !r.error && r.data) || []; }, function(){ return null; })
    .catch(function(){ return null; });
}
// Feed-item text for one job item (display only; the pure
// generator above decides presence and ids). Tapping the row
// opens the customer (the standard feed path), where the Phase 27
// banner highlights the job at the top of the detail/check-in.
function jobFeedItem(ji){
  var cust = customersCache.filter(function(x){ return x.id === ji.customerId; })[0]
    || { id: ji.customerId, name: ji.customerName };
  return {
    id: ji.id, customerId: ji.customerId, customer: cust, kind: 'job',
    time: ji.time,
    line1: 'Job due — ' + ji.title,
    line2: fmtServiceDate(ji.scheduledDate) + ' · ' + dueJobWhenText(ji.overdueDays),
    chip: 'Job', chipWarn: ji.overdueDays > 0
  };
}

/* ---------------- Phase 38: tech visit notes notify the owner ----
   Carter (2026-12-07): when a TECHNICIAN leaves a note on a
   check-in/visit, the EMPLOYER gets notified. The feed is fully
   derived (Phase 10 header), so this follows the Phase 27 jobs
   pattern — a pure generator + an owner-gated loader + a display
   mapper — rather than a stored notifications table (none exists
   for the in-app feed; visit_notifications is the service-role
   email guard, unrelated).
   Derivation source: the visits row itself. A visit's note lives
   in visits.notes and its author is visits.tech_id (set to the
   check-in profile in doCheckin). Because the item is derived
   from the persisted row at feed-build time, EVERY path that
   lands the note server-side produces it — the online Save
   Details / Check Out flush (saveDetailsOnline) and the offline
   queue replay (flushQueue → saveDetailsOnline) alike — with no
   hook in the save path to miss or double-fire.
   Dedupe on content change rides the seen set: the item id is
   'note:<visit id>:<hash of the note text>'. Re-saving an
   unchanged note reproduces the same id, which the owner has
   already seen, so it never re-badges; editing the note mints a
   new id and notifies again; clearing the note removes the item
   entirely. The owner's own notes never appear: the generator
   drops visits whose author profile is an owner, and the loader
   runs only for owners, so techs never see note items at all. */
// Pure: stable short hash of the note text (djb2, base36) — the
// content half of the feed item's id.
function noteTextHash(text){
  var h = 5381, s = String(text == null ? '' : text);
  for(var i = 0; i < s.length; i++){ h = ((h << 5) + h + s.charCodeAt(i)) | 0; }
  return (h >>> 0).toString(36);
}
// Pure: one-line preview of a note for the feed (whitespace
// collapsed, capped with an ellipsis).
function notePreviewText(note, max){
  var s = String(note == null ? '' : note).replace(/\s+/g, ' ').trim();
  var cap = max || 90;
  return s.length > cap ? s.slice(0, cap - 1) + '…' : s;
}
// Pure (exercised in Node): recent visits whose saved note was
// left on a TECH's visit become owner notifications. Skips:
// empty/whitespace notes, visits with no tech_id, visits whose
// author profile is unknown or an owner, and visits older than
// the window. Attribution is the visit's tech (visits.tech_id).
function noteNotifItems(opts){
  opts = opts || {};
  var nowMs = opts.nowMs != null ? opts.nowMs : Date.now();
  var windowMs = (opts.windowDays || 30) * 86400000;
  var profiles = opts.profilesById || {};
  var items = [];
  (opts.visits || []).forEach(function(v){
    if(!v || !v.id || !v.tech_id) return;
    var note = (v.notes == null ? '' : String(v.notes)).trim();
    if(!note) return;
    var author = profiles[v.tech_id];
    if(!author || author.role === 'owner') return;
    var t = v.started_at ? Date.parse(v.started_at) : NaN;
    var time = isNaN(t) ? 0 : t;
    if(time && (nowMs - time) > windowMs) return;
    items.push({
      id: 'note:' + v.id + ':' + noteTextHash(note),
      visitId: v.id, customerId: v.customer_id,
      customerName: (opts.customerNames && opts.customerNames[v.customer_id]) || 'A customer',
      techId: v.tech_id,
      techName: author.name || author.email || 'A tech',
      note: note, time: time
    });
  });
  return items;
}
// ONE query for the feed (recent noted visits) — never per-item,
// and OWNER ONLY: techs get null, so note items are never built
// on a tech's device. Any failure degrades to null so the rest
// of the feed still builds (coverage/jobs precedent).
function loadNoteNotifData(){
  if(!me || me.role !== 'owner') return Promise.resolve(null);
  var since = new Date(Date.now() - 30 * 86400000).toISOString();
  return sb.from('visits').select('id, customer_id, tech_id, notes, started_at')
    .eq('business_id', me.business_id)
    .not('notes', 'is', null)
    .gte('started_at', since)
    .order('started_at', { ascending: false })
    .limit(100)
    .then(function(r){
      if(!r || r.error) return null;
      var profilesById = {};
      Object.keys(profilesMap).forEach(function(id){ profilesById[id] = profilesMap[id]; });
      var customerNames = {};
      customersCache.forEach(function(c){ customerNames[c.id] = c.name; });
      return { visits: r.data || [], profilesById: profilesById, customerNames: customerNames };
    }, function(){ return null; })
    .catch(function(){ return null; });
}
// Feed-item text for one note item (display only; the pure
// generator above decides presence and ids). Tapping the row
// opens the customer — the standard feed path (no gotoCoverage).
function noteFeedItem(ni){
  var cust = customersCache.filter(function(x){ return x.id === ni.customerId; })[0]
    || { id: ni.customerId, name: ni.customerName };
  return {
    id: ni.id, customerId: ni.customerId, customer: cust, kind: 'note',
    time: ni.time,
    line1: ni.techName + ' left a note on ' + cust.name + '’s visit',
    line2: '“' + notePreviewText(ni.note) + '”' + (ni.time ? ' · ' + liveWhen(ni.time) : ''),
    chip: 'Note', chipWarn: false
  };
}

/* ---------------- Phase 41: custom alerts engine ----------------
   Pool Brain parity item 2 (Carter, 2026-12-08): the OWNER
   defines alert rules in Settings → Custom alerts, and crossings
   join the owner's Notifications feed. Same architecture as
   Phase 38 — a pure generator + an owner-gated loader + a
   display mapper on top of the derived feed — rather than a
   stored notifications table. Rules live in alert_rules
   (phase41.sql, owner-only RLS: technicians get no policy at
   all, and this loader never even queries for them).
   Dedupe rides the seen set, so ids are STATE keys, never
   "today": an unchanged condition reproduces the same id every
   day and never re-badges; only a materially new occurrence (a
   new visit, a new quote, a new due date, a quote moving
   draft → sent) mints a new id.
     pool_overdue  alert:<rule>:overdue:<customer>:<due date>
     long/short/late  alert:<rule>:visit:<visit id>
     quote_aging   alert:<rule>:quote:<quote id>:<status>
   Evaluation window is the last 30 days (the loader bounds its
   queries; the generators enforce the same window so the rule
   holds wherever the data came from). */
var ALERT_RULE_TYPES = [
  { type: 'pool_overdue', label: 'Pool overdue', unit: 'days', def: 3 },
  { type: 'long_visit', label: 'Long visit', unit: 'minutes', def: 60 },
  { type: 'short_visit', label: 'Short visit', unit: 'minutes', def: 10 },
  { type: 'late_arrival', label: 'Late check-in', unit: 'time', def: 600 },
  { type: 'quote_aging', label: 'Quote waiting', unit: 'days', def: 7 }
];
function alertRuleTypeMeta(type){
  for(var i = 0; i < ALERT_RULE_TYPES.length; i++)
    if(ALERT_RULE_TYPES[i].type === type) return ALERT_RULE_TYPES[i];
  return null;
}
// Pure: the threshold in words, per the type's unit. late_arrival
// stores minutes after midnight, so it reads as a clock time.
function alertThresholdText(rule){
  var meta = rule && alertRuleTypeMeta(rule.type);
  var t = Number(rule && rule.threshold);
  if(!meta || !isFinite(t)) return '';
  if(meta.unit === 'time') return fmtClockMinutes(t);
  if(meta.unit === 'minutes') return t + (t === 1 ? ' minute' : ' minutes');
  return t + (t === 1 ? ' day' : ' days');
}
// Pure: one-line description of a rule, for the Settings list.
function alertRuleLabel(rule){
  var meta = rule && alertRuleTypeMeta(rule.type);
  if(!meta) return 'Alert';
  var txt = alertThresholdText(rule);
  if(rule.type === 'pool_overdue') return 'Pool overdue by more than ' + txt;
  if(rule.type === 'long_visit') return 'Visit longer than ' + txt;
  if(rule.type === 'short_visit') return 'Visit shorter than ' + txt;
  if(rule.type === 'late_arrival') return 'Check-in after ' + txt;
  if(rule.type === 'quote_aging') return 'Quote waiting more than ' + txt;
  return meta.label;
}
// Pure: the insert payload for a new rule (Settings → Add).
function alertRuleRow(businessId, profileId, type, threshold){
  return { business_id: businessId, created_by: profileId, type: type, threshold: threshold, enabled: true };
}
// Pure: 'HH:MM' from the time input → minutes after midnight.
function alertTimeToMinutes(v){
  var m = /^(\d{1,2}):(\d{2})$/.exec(String(v == null ? '' : v).trim());
  if(!m) return null;
  var mins = Number(m[1]) * 60 + Number(m[2]);
  return (mins >= 0 && mins < 1440) ? mins : null;
}
// Pure: minutes after midnight → 'HH:MM' for the time input.
function alertMinutesToTime(mins){
  var t = Math.max(0, Math.min(1439, Math.round(Number(mins) || 0)));
  var h = Math.floor(t / 60), m = t % 60;
  return (h < 10 ? '0' : '') + h + ':' + (m < 10 ? '0' : '') + m;
}
// Pure: pool_overdue items for one rule. The due picture is the
// app's own — serviceItemFor decides due/overdue and the
// [D, D+6] cover window from the customer's completed-visit
// date keys (built here from the same visits the loader
// fetched); the rule only adds "…and more than N days past".
// The id carries the due date, so the same occurrence stays
// seen while a new due date is a new item.
function alertOverdueItems(rule, data){
  var now = new Date(data.nowMs);
  var byCust = {};
  (data.visits || []).forEach(function(v){
    if(!v || !v.finished_at || !v.started_at) return;
    var t = Date.parse(v.started_at);
    if(isNaN(t)) return;
    (byCust[v.customer_id] = byCust[v.customer_id] || []).push(dateKeyOf(new Date(t)));
  });
  var out = [];
  (data.customers || []).forEach(function(c){
    if(!c || !c.service_day) return;
    var it = serviceItemFor(c, byCust[c.id] || [], now);
    if(!it || it.kind !== 'overdue') return;
    var daysOver = daysBetween(new Date(it.time), now);
    if(!(daysOver > Number(rule.threshold))) return;
    var custName = c.name || (data.customerNames || {})[c.id] || 'A customer';
    out.push({
      id: 'alert:' + rule.id + ':overdue:' + c.id + ':' + dateKeyOf(new Date(it.time)),
      ruleId: rule.id, type: rule.type, customerId: c.id, customerName: custName,
      time: it.time,
      line1: custName + ' is ' + daysOver + (daysOver === 1 ? ' day' : ' days') + ' overdue for service',
      line2: 'Was due ' + fmtServiceDate(dateKeyOf(new Date(it.time))) + ' · your alert is set to more than ' + alertThresholdText(rule),
      chip: 'Overdue alert'
    });
  });
  return out;
}
// Pure: the three visit rules for one rule. long/short judge
// COMPLETED visits (finished_at set, the app's completion rule)
// by their duration; late_arrival judges the check-in time of
// day itself, finished or not — a late start is the event. One
// item per crossing visit, id keyed by the visit.
function alertVisitItems(rule, data){
  var out = [];
  var names = data.customerNames || {};
  var profiles = data.profilesById || {};
  var windowMs = (data.windowDays || 30) * 86400000;
  var thr = Number(rule.threshold);
  (data.visits || []).forEach(function(v){
    if(!v || !v.id || !v.started_at) return;
    var startMs = Date.parse(v.started_at);
    if(isNaN(startMs)) return;
    if(data.nowMs - startMs > windowMs) return;
    var tech = profiles[v.tech_id];
    var techName = tech ? (tech.name || tech.email || 'A tech') : 'A tech';
    var custName = names[v.customer_id] || 'A customer';
    if(rule.type === 'late_arrival'){
      var mins = minutesOfDay(v.started_at);
      if(mins == null || !(mins > thr)) return;
      out.push({
        id: 'alert:' + rule.id + ':visit:' + v.id,
        ruleId: rule.id, type: rule.type, customerId: v.customer_id, customerName: custName,
        time: startMs,
        line1: techName + ' checked in late at ' + custName,
        line2: 'Checked in at ' + fmtClockMinutes(mins) + ' · your alert is set to after ' + fmtClockMinutes(thr) + ' · ' + liveWhen(startMs),
        chip: 'Late check-in'
      });
      return;
    }
    if(!v.finished_at) return;
    var finMs = Date.parse(v.finished_at);
    if(isNaN(finMs) || finMs < startMs) return;
    var dur = (finMs - startMs) / 60000;
    var isLong = rule.type === 'long_visit';
    if(isLong && !(dur > thr)) return;
    if(!isLong && !(dur < thr)) return;
    out.push({
      id: 'alert:' + rule.id + ':visit:' + v.id,
      ruleId: rule.id, type: rule.type, customerId: v.customer_id, customerName: custName,
      time: startMs,
      line1: (isLong ? 'Long visit at ' : 'Short visit at ') + custName,
      line2: techName + ' · the visit ran ' + fmtDurationMinutes(dur) + ' · your alert is set to ' +
        (isLong ? 'longer than ' : 'shorter than ') + alertThresholdText(rule) + ' · ' + liveWhen(startMs),
      chip: isLong ? 'Long visit' : 'Short visit'
    });
  });
  return out;
}
// Pure: quote_aging items for one rule. A quote is "waiting"
// while it sits unapproved in the app's own working statuses —
// 'draft' or 'sent' (quotes.status: draft/sent/approved/
// declined; there is no separate pending status). Age is whole
// days since the quote was created. The id carries the status,
// so draft → sent re-notifies once (a real state change) and
// approval/decline removes the item entirely.
var ALERT_QUOTE_WAITING = { draft: true, sent: true };
function alertQuoteItems(rule, data){
  var out = [];
  var names = data.customerNames || {};
  var windowMs = (data.windowDays || 30) * 86400000;
  var today = dayStartOf(new Date(data.nowMs));
  (data.quotes || []).forEach(function(q){
    if(!q || !q.id || !ALERT_QUOTE_WAITING[q.status]) return;
    var created = q.created_at ? Date.parse(q.created_at) : NaN;
    if(isNaN(created)) return;
    if(data.nowMs - created > windowMs) return;
    var age = daysBetween(new Date(created), today);
    if(!(age > Number(rule.threshold))) return;
    var custName = names[q.customer_id] || 'A customer';
    out.push({
      id: 'alert:' + rule.id + ':quote:' + q.id + ':' + q.status,
      ruleId: rule.id, type: rule.type, customerId: q.customer_id, customerName: custName,
      time: created,
      line1: 'Quote for ' + custName + ' has been waiting ' + age + (age === 1 ? ' day' : ' days'),
      line2: '“' + (q.title || 'Quote') + '”' + (q.amount != null ? ' · ' + money(q.amount) : '') +
        ' · still ' + q.status + ' · your alert is set to more than ' + alertThresholdText(rule),
      chip: 'Quote waiting'
    });
  });
  return out;
}
// Pure dispatcher: one rule + the loaded data → its raw alert
// items. Unknown types, disabled rules and non-numeric
// thresholds produce nothing.
function alertItemsForRule(rule, data){
  if(!rule || !rule.id || rule.enabled === false) return [];
  if(!alertRuleTypeMeta(rule.type)) return [];
  if(!isFinite(Number(rule.threshold))) return [];
  data = data || {};
  var d = {
    customers: data.customers || [], visits: data.visits || [], quotes: data.quotes || [],
    profilesById: data.profilesById || {}, customerNames: data.customerNames || {},
    nowMs: data.nowMs != null ? data.nowMs : Date.now(), windowDays: data.windowDays || 30
  };
  if(rule.type === 'pool_overdue') return alertOverdueItems(rule, d);
  if(rule.type === 'quote_aging') return alertQuoteItems(rule, d);
  return alertVisitItems(rule, d);
}
// Bounded queries for the feed — never per-rule, and OWNER
// ONLY: techs get null, so alert items are never built on a
// tech's device (the Phase 38 gate). The visits/quotes queries
// run only when an enabled rule needs them. Any failure —
// including phase41.sql not applied yet — degrades to null so
// the rest of the feed still builds.
function loadAlertData(){
  if(!me || me.role !== 'owner') return Promise.resolve(null);
  return sb.from('alert_rules').select('*').eq('business_id', me.business_id).eq('enabled', true)
    .then(function(r){
      if(!r || r.error) return null;
      var rules = r.data || [];
      if(!rules.length) return { rules: [], visits: [], quotes: [], profilesById: {}, customerNames: {} };
      var needVisits = rules.some(function(x){ return x.type !== 'quote_aging'; });
      var needQuotes = rules.some(function(x){ return x.type === 'quote_aging'; });
      var since = new Date(Date.now() - 30 * 86400000).toISOString();
      var visitsP = needVisits
        ? sb.from('visits').select('id, customer_id, tech_id, started_at, finished_at')
            .eq('business_id', me.business_id).gte('started_at', since)
            .order('started_at', { ascending: false }).limit(200)
            .then(function(vr){ return (vr && !vr.error) ? (vr.data || []) : []; }, function(){ return []; })
        : Promise.resolve([]);
      var quotesP = needQuotes
        ? sb.from('quotes').select('id, customer_id, title, amount, status, created_at')
            .eq('business_id', me.business_id).in('status', ['draft', 'sent']).gte('created_at', since)
            .order('created_at', { ascending: true }).limit(100)
            .then(function(qr){ return (qr && !qr.error) ? (qr.data || []) : []; }, function(){ return []; })
        : Promise.resolve([]);
      return Promise.all([visitsP, quotesP]).then(function(res){
        var profilesById = {};
        Object.keys(profilesMap).forEach(function(id){ profilesById[id] = profilesMap[id]; });
        var customerNames = {};
        customersCache.forEach(function(c){ customerNames[c.id] = c.name; });
        return { rules: rules, visits: res[0], quotes: res[1], profilesById: profilesById, customerNames: customerNames };
      });
    }, function(){ return null; })
    .catch(function(){ return null; });
}
// Feed-item text for one alert item (display only; the pure
// generators above decide presence and ids). Tapping the row
// opens the customer — the standard feed path (no gotoCoverage),
// the same as Phase 38 note items and quote reminders.
function alertFeedItem(ai){
  var cust = customersCache.filter(function(x){ return x.id === ai.customerId; })[0]
    || { id: ai.customerId, name: ai.customerName };
  return {
    id: ai.id, customerId: ai.customerId, customer: cust, kind: 'alert',
    time: ai.time, line1: ai.line1, line2: ai.line2,
    chip: ai.chip || 'Alert', chipWarn: true
  };
}

/* ---------------- Phase 41: Settings → Custom alerts (owner-only) ----
   The management half of the engine. The card is owner-card
   (hidden from techs by showTab) and every handler re-checks
   the role; RLS refuses techs regardless. */
var alertRulesCache = [];
function renderAlertRules(){
  if(!me || me.role !== 'owner') return;
  var listEl = $('alerts-list');
  if(!listEl) return;
  drawAlertThresholdInputs();
  sb.from('alert_rules').select('*').eq('business_id', me.business_id).order('created_at').then(function(r){
    if(r.error){ listEl.innerHTML = '<p class="muted">Custom alerts are not switched on yet.</p>'; alertRulesCache = []; return; }
    alertRulesCache = r.data || [];
    drawAlertRules();
  }, function(){ listEl.innerHTML = '<p class="muted">Could not load your alerts (offline?).</p>'; });
}
function drawAlertRules(){
  var listEl = $('alerts-list');
  if(!listEl) return;
  if(!alertRulesCache.length){
    listEl.innerHTML = '<p class="muted">No custom alerts yet — add one below.</p>';
    return;
  }
  listEl.innerHTML = alertRulesCache.map(function(rule){
    var off = rule.enabled === false;
    return '<div class="stepitem"><span style="flex:1">' + esc(alertRuleLabel(rule)) +
      (off ? ' <span class="muted">(off)</span>' : '') + '</span>' +
      '<button class="ghost small" data-alerttoggle="' + rule.id + '">' + (off ? 'Turn on' : 'Turn off') + '</button>' +
      '<button class="ghost small" data-alertdel="' + rule.id + '">Delete</button></div>';
  }).join('');
  Array.prototype.forEach.call(listEl.querySelectorAll('[data-alerttoggle]'), function(btn){
    btn.addEventListener('click', function(){
      if(!me || me.role !== 'owner') return;
      var rule = alertRulesCache.filter(function(x){ return x.id === btn.getAttribute('data-alerttoggle'); })[0];
      if(!rule) return;
      sb.from('alert_rules').update({ enabled: rule.enabled === false }).eq('id', rule.id).then(function(r){
        if(r.error){ showErr('alerts-err', 'Could not change that alert.'); return; }
        renderAlertRules(); refreshNotifications();
      });
    });
  });
  Array.prototype.forEach.call(listEl.querySelectorAll('[data-alertdel]'), function(btn){
    btn.addEventListener('click', function(){
      if(!me || me.role !== 'owner') return;
      sb.from('alert_rules').delete().eq('id', btn.getAttribute('data-alertdel')).then(function(r){
        if(r.error){ showErr('alerts-err', 'Could not delete that alert.'); return; }
        showOk('alerts-ok', 'Alert deleted.');
        renderAlertRules(); refreshNotifications();
      });
    });
  });
}
// The add form's threshold control follows the type: a number
// for days/minutes (with the unit in its label) or a time-of-day
// input for late check-in. Defaults come from the type metadata.
function drawAlertThresholdInputs(){
  var typeSel = $('alert-type'), num = $('alert-threshold'), time = $('alert-threshold-time'), lab = $('alert-threshold-label');
  if(!typeSel || !num || !time || !lab) return;
  var meta = alertRuleTypeMeta(typeSel.value) || ALERT_RULE_TYPES[0];
  if(meta.unit === 'time'){
    num.classList.add('hidden'); time.classList.remove('hidden');
    lab.textContent = 'Check-in starts after';
    if(!time.value) time.value = alertMinutesToTime(meta.def);
  } else {
    time.classList.add('hidden'); num.classList.remove('hidden');
    lab.textContent = meta.unit === 'days'
      ? (meta.type === 'pool_overdue' ? 'Days overdue' : 'Days waiting')
      : 'Minutes';
    if(!num.value) num.value = meta.def;
  }
}
if($('alert-type')) $('alert-type').addEventListener('change', function(){
  // Switching type resets the threshold to that type's default.
  if($('alert-threshold')) $('alert-threshold').value = '';
  if($('alert-threshold-time')) $('alert-threshold-time').value = '';
  drawAlertThresholdInputs();
});
if($('btn-alert-add')) $('btn-alert-add').addEventListener('click', function(){
  showErr('alerts-err', ''); showOk('alerts-ok', '');
  if(!me || me.role !== 'owner'){ showErr('alerts-err', 'Only the business owner can manage custom alerts.'); return; }
  var type = $('alert-type').value;
  var meta = alertRuleTypeMeta(type);
  if(!meta){ showErr('alerts-err', 'Pick an alert type.'); return; }
  var thr;
  if(meta.unit === 'time'){
    thr = alertTimeToMinutes($('alert-threshold-time').value);
    if(thr == null){ showErr('alerts-err', 'Pick a time of day.'); return; }
  } else {
    thr = Number($('alert-threshold').value);
    if(!isFinite(thr) || thr < 0){ showErr('alerts-err', 'Enter a number for the limit.'); return; }
  }
  sb.from('alert_rules').insert(alertRuleRow(me.business_id, me.id, type, thr)).then(function(r){
    if(r.error){ showErr('alerts-err', 'Could not save that alert.'); return; }
    showOk('alerts-ok', 'Alert added — it will show in your Notifications when it happens.');
    renderAlertRules(); refreshNotifications();
  });
});

function refreshNotifications(){
  if(!me) return Promise.resolve();
  var visible = customersCache.filter(function(c){ return c.active !== false && canUseDashboard(c); });
  var items = [];
  var cutoff = Date.now() - 30 * 86400000;
  visible.forEach(function(c){
    (deviceNotifCache[c.id] || []).forEach(function(n){
      if(!n || !n.time || n.time < cutoff) return;
      items.push({
        id: c.id + '|' + n.type + '|' + n.time,
        customerId: c.id, customer: c, kind: 'device', time: n.time,
        line1: n.title || n.type || 'Notification',
        line2: (n.message && n.message !== n.title) ? n.message + ' · ' + liveWhen(n.time) : liveWhen(n.time),
        chip: n.type === 'Device Offline' ? 'Offline' : (n.type || ''),
        chipWarn: n.type === 'Device Offline'
      });
    });
  });
  // Completed visits can only cover a due date from 6 days back
  // (the oldest possible weekly D), so one small window query
  // serves all — Phase 17 widens it when any pool carries a plan
  // (a long-interval due date can sit weeks back; see
  // visitLookbackDays).
  var start = new Date(); start.setHours(0, 0, 0, 0);
  start.setDate(start.getDate() - visitLookbackDays([customersCache]));
  var finish = function(visits, reminderData, covData, jobData, noteData, alertData){
    var byCust = {};
    (visits || []).forEach(function(v){
      if(!v.finished_at) return; // completed = check-out finished (route view's rule)
      var k = dateKeyOf(new Date(v.started_at));
      (byCust[v.customer_id] = byCust[v.customer_id] || []).push(k);
    });
    var now = new Date();
    visible.forEach(function(c){
      if(!c.service_day) return;
      var it = serviceItemFor(c, byCust[c.id] || [], now);
      if(it) items.push(it);
    });
    // Phase 18: upcoming-service reminders for the caller's own
    // assigned plan quotes, each at its chosen lead time. When
    // the pool already has a due/overdue item for the same
    // occurrence, that item wins — one entry per pool per date.
    var serviceKeys = {};
    items.forEach(function(it){
      if(it.kind === 'due' || it.kind === 'overdue') serviceKeys[it.customerId + '|' + dateKeyOf(new Date(it.time))] = true;
    });
    ((reminderData && reminderData.quotes) || []).forEach(function(q){
      var c = customersCache.filter(function(x){ return x.id === q.customer_id; })[0];
      var it = quoteReminderItem(q, c, quoteLeadFor(reminderData.prefs, q.id, reminderData.globalLead), byCust[q.customer_id] || [], now, reminderData.repeatDaily);
      if(it && !serviceKeys[it.customerId + '|' + it.occKey]) items.push(it);
    });
    // Phase 23: coverage items ride the same feed + badge. The
    // mode read mirrors covAccept (business.settings.coverage_auto).
    if(covData){
      var covSettings = (business && business.settings) || {};
      coverageNotifItems({
        requests: covData.requests, candidates: covData.candidates,
        myIds: myMembershipIds(), role: me.role,
        mode: covSettings.coverage_auto || 'manual',
        autoTechs: covSettings.coverage_auto_techs || [],
        customerNames: covData.customerNames, profileNames: covData.profileNames,
        nowMs: now.getTime(), windowDays: 30
      }).forEach(function(ci){ items.push(coverageFeedItem(ci)); });
    }
    // Phase 27: due jobs assigned to me join the same feed +
    // badge (techs only — loadJobNotifData is null for owners).
    if(jobData){
      var jobCustNames = {};
      customersCache.forEach(function(c){ jobCustNames[c.id] = c.name; });
      jobNotifItems({
        jobs: jobData, myIds: myMembershipIds(),
        customerNames: jobCustNames, todayKey: dateKey()
      }).forEach(function(ji){ items.push(jobFeedItem(ji)); });
    }
    // Phase 38: notes a tech left on visits join the feed for
    // the OWNER only — loadNoteNotifData is null for techs, so a
    // tech never sees note items (their own or another tech's).
    if(noteData){
      noteNotifItems({
        visits: noteData.visits, profilesById: noteData.profilesById,
        customerNames: noteData.customerNames,
        nowMs: now.getTime(), windowDays: 30
      }).forEach(function(ni){ items.push(noteFeedItem(ni)); });
    }
    // Phase 41: the owner's custom alert rules join the feed —
    // loadAlertData is null for techs, so a tech never sees
    // alert items (their own work included).
    if(alertData && alertData.rules && alertData.rules.length){
      alertData.rules.forEach(function(rule){
        alertItemsForRule(rule, {
          customers: visible, visits: alertData.visits, quotes: alertData.quotes,
          profilesById: alertData.profilesById, customerNames: alertData.customerNames,
          nowMs: now.getTime(), windowDays: 30
        }).forEach(function(ai){ items.push(alertFeedItem(ai)); });
      });
    }
    items.sort(function(a, b){ return b.time - a.time; });
    notifFeed = items;
    notifFeedBuilt = true;
    updateNotifBadge();
    if(!$('tab-notifications').classList.contains('hidden')) drawNotifFeed();
  };
  return Promise.all([
    sb.from('visits').select('customer_id, started_at, finished_at')
      .eq('business_id', me.business_id).gte('started_at', start.toISOString())
      .then(function(r){ return r.data || []; }, function(){ return []; }),
    loadQuoteReminderData(),
    loadCoverageNotifData(),
    loadJobNotifData(),
    loadNoteNotifData(),
    loadAlertData()
  ]).then(function(res){ finish(res[0], res[1], res[2], res[3], res[4], res[5]); });
}
function drawNotifFeed(){
  var el = $('notif-feed');
  if(!notifFeed.length){ el.innerHTML = '<p class="muted">No notifications.</p>'; return; }
  el.innerHTML = notifFeed.map(function(it, i){
    // Phase 54.1: the deep-link highlight is render state — the
    // matching coverage row is BORN with the cov-focus class.
    var focusCls = (it.kind === 'coverage' && covFocusRequestId && it.requestId === covFocusRequestId) ? ' cov-focus' : '';
    return '<div class="stepitem' + focusCls + '" data-notif="' + i + '" style="cursor:pointer"><span style="flex:1">' + esc(it.customer.name) +
      '<div class="muted">' + esc(it.line1) + '</div>' +
      (it.line2 ? '<div class="muted">' + esc(it.line2) + '</div>' : '') +
      '</span>' + (it.chip ? '<span class="chip' + (it.chipWarn ? ' warn' : '') + '">' + esc(it.chip) + '</span>' : '') + '</div>';
  }).join('');
  Array.prototype.forEach.call(document.querySelectorAll('[data-notif]'), function(row){
    row.addEventListener('click', function(){
      covFocusRequestId = null; // Phase 54.1: any tap consumes the highlight
      var it = notifFeed[Number(row.getAttribute('data-notif'))];
      // Phase 23: coverage items tap through to the Coverage tab,
      // everything else keeps opening the customer.
      if(it && it.gotoCoverage){ showTab('coverage'); return; }
      if(it && it.customer) openCustomerDetail(it.customer);
    });
  });
}
function renderNotifications(){
  if(!notifFeedBuilt) $('notif-feed').innerHTML = '<p class="muted">Loading…</p>';
  refreshNotifications().then(function(){
    drawNotifFeed();
    // Opening the tab marks everything currently listed as seen.
    notifMarkSeen(notifFeed.map(function(it){ return it.id; }));
    updateNotifBadge();
  });
}

/* ---------------- Phase 3: my devices (Settings, owner-only) ---------------- */
function renderDevices(){
  var isOwner = me.role === 'owner';
  $('devices-card').classList.toggle('hidden', !isOwner);
  if(!isOwner) return;
  loadCustomersCache().then(function(){
    sb.from('devices').select('*').eq('business_id', me.business_id).order('created_at').then(function(r){
      var list = r.data || [];
      if(r.error){ $('dev-list').innerHTML = '<p class="muted">Could not load devices (offline?).</p>'; return; }
      if(!list.length){ $('dev-list').innerHTML = '<p class="muted">No devices registered yet.</p>'; return; }
      $('dev-list').innerHTML = list.map(function(d){
        var pairedName = d.customer_id ? custName(d.customer_id) : null;
        return '<div class="stepitem"><span style="flex:1">' + esc(d.device_type === 'probe' ? 'Probe' : 'Dispenser') + ' · ' + esc(d.device_id) + '</span>' +
          '<span class="chip' + (pairedName ? ' done' : '') + '">' + esc(pairedName ? 'Paired: ' + pairedName : 'Unpaired') + '</span>' +
          (pairedName ? '<button class="ghost small" data-devunpair="' + d.id + '">Unpair</button>' : '') + '</div>';
      }).join('');
      Array.prototype.forEach.call(document.querySelectorAll('[data-devunpair]'), function(btn){
        btn.addEventListener('click', function(){
          var dev = list.filter(function(x){ return x.id === btn.getAttribute('data-devunpair'); })[0];
          sb.from('devices').update({ customer_id: null }).eq('id', btn.getAttribute('data-devunpair')).then(function(r){
            if(r.error){ showErr('dev-err', pairVerdictText({ kind: 'unpair-failed' })); renderDevices(); return; }
            // The customer-page unpair syncs the backend; this
            // Settings path used to skip that entirely, leaving the
            // backend dosing a device the app called unpaired
            // whenever the database webhook had not landed.
            if(dev && dev.customer_id){
              var owner = customersCache.filter(function(x){ return x.id === dev.customer_id; })[0];
              if(owner) notifyPairing(owner);
            }
            renderDevices();
          });
        });
      });
    });
  });
}
$('btn-dev-add').addEventListener('click', function(){
  showErr('dev-err',''); showOk('dev-ok','');
  if(me.role !== 'owner'){ showErr('dev-err', pairVerdictText({ kind: 'not-owner' })); return; }
  var deviceId = $('dev-id').value.trim();
  var type = $('dev-type').value;
  if(!deviceId){ showErr('dev-err', pairVerdictText({ kind: 'empty' })); return; }
  // Phase 28: registering IS redeeming the Genesis sale code — a
  // device can only enter a business through a code registered to
  // that business, so nobody can claim a device that wasn't sold
  // to them. Devices already in the registry say so plainly.
  // Phase 35: every message here comes from pairVerdictText, the
  // same wording the customer-page Devices card uses.
  sb.from('devices').select('id').eq('business_id', me.business_id).eq('device_id', deviceId).maybeSingle().then(function(r){
    if(r.error){ showErr('dev-err', pairVerdictText({ kind: 'save-failed' })); return; }
    if(r.data){ showErr('dev-err', pairVerdictText({ kind: 'already-added' })); return; }
    claimDeviceCode(deviceId, type).then(function(res){
      if(res.error){ showErr('dev-err', res.error); return; }
      $('dev-id').value = '';
      showOk('dev-ok', pairVerdictText({ kind: 'added' }));
      renderDevices();
    }).catch(function(){ showErr('dev-err', pairVerdictText({ kind: 'save-failed' })); });
  });
});

/* ---------------- Phase 48: owner branding ----------------
   Settings → Branding (owner-card): the business's customer-
   facing identity — icon, brand name, accent color. The brand
   name is the name customers see (dashboard header, texts,
   visit emails, forwarded quotes) with the business name as
   the fallback everywhere; it is NOT the legal name, which the
   texting registration keeps separately. The icon lives in the
   public business-logos bucket (a logo is a public asset by
   nature — the token-signed path stays reserved for visit
   photos); its writes are owner-only in the bucket policies
   and businesses updates are owner-only in RLS, and every
   handler here re-checks the role on top of the hidden card. */
var BRAND_DEFAULT_COLOR = '#0a7ea4';
var BRAND_LOGO_MAX_BYTES = 1048576;
function brandNameOf(biz){
  if(!biz) return '';
  var b = String(biz.brand_name || '').trim();
  return b || String(biz.name || '');
}
function brandColorValid(v){ return /^#[0-9a-fA-F]{6}$/.test(String(v || '').trim()); }
function brandColorOf(biz){
  return biz && brandColorValid(biz.brand_color) ? String(biz.brand_color).trim().toLowerCase() : BRAND_DEFAULT_COLOR;
}
function brandLogoUrl(biz){
  if(!biz || !biz.logo_path) return '';
  var r = sb.storage.from('business-logos').getPublicUrl(biz.logo_path);
  return (r && r.data && r.data.publicUrl) || '';
}
// One verdict for a picked file: { ext } when it can go up,
// { error } with plain wording when it cannot. The same limits
// are enforced again by the bucket itself.
function brandLogoCheck(file){
  if(!file) return { error: 'Choose an image file first.' };
  var exts = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' };
  if(!exts[file.type]) return { error: 'That file is not an image we can use — pick a PNG, JPG or WebP.' };
  if(file.size > BRAND_LOGO_MAX_BYTES) return { error: 'That image is over 1 MB — pick a smaller one.' };
  return { ext: exts[file.type] };
}
// The identity header on the quote / invoice lists: the icon
// and (when set) the brand name. Empty when the business has
// neither, so untouched businesses see the lists as before.
function brandHeaderHtml(){
  var url = brandLogoUrl(business);
  var name = business && business.brand_name ? brandNameOf(business) : '';
  if(!url && !name) return '';
  return '<div class="card brandhead">' +
    (url ? '<img src="' + esc(url) + '" alt="">' : '') +
    (name ? '<div class="brandhead-name">' + esc(name) + '</div>' : '') + '</div>';
}
function renderBranding(){
  if(!me || me.role !== 'owner') return;
  if(!$('branding-card')) return;
  if($('brand-name')) $('brand-name').value = (business && business.brand_name) || '';
  var c = brandColorOf(business);
  if($('brand-color')) $('brand-color').value = c;
  if($('brand-color-hex')) $('brand-color-hex').value = c;
  drawBrandingPreview();
}
function drawBrandingPreview(){
  var url = brandLogoUrl(business);
  var prev = $('brand-preview'), img = $('brand-logo-img'), none = $('brand-nologo'), rm = $('btn-brand-remove');
  if(prev) prev.classList.toggle('hidden', !url);
  if(img && url) img.src = url;
  if(none) none.classList.toggle('hidden', !!url);
  if(rm) rm.classList.toggle('hidden', !url);
}
if($('brand-color')) $('brand-color').addEventListener('input', function(){
  if($('brand-color-hex')) $('brand-color-hex').value = $('brand-color').value;
});
if($('brand-color-hex')) $('brand-color-hex').addEventListener('input', function(){
  var v = $('brand-color-hex').value.trim();
  if(brandColorValid(v) && $('brand-color')) $('brand-color').value = v.toLowerCase();
});
if($('btn-brand-upload')) $('btn-brand-upload').addEventListener('click', function(){
  showErr('brand-err', ''); showOk('brand-ok', '');
  if(!me || me.role !== 'owner'){ showErr('brand-err', 'Only the business owner can change branding.'); return; }
  var input = $('brand-logo-file');
  var file = input && input.files && input.files[0];
  var verdict = brandLogoCheck(file);
  if(verdict.error){ showErr('brand-err', verdict.error); return; }
  var btn = $('btn-brand-upload');
  var restore = guardBtn(btn);
  var path = me.business_id + '/logo-' + Date.now() + '.' + verdict.ext;
  var old = business && business.logo_path;
  sb.storage.from('business-logos').upload(path, file, { contentType: file.type }).then(function(up){
    if(up.error) throw up.error;
    return sb.from('businesses').update({ logo_path: path }).eq('id', me.business_id);
  }).then(function(r){
    if(r && r.error) throw r.error;
    business.logo_path = path;
    if(old && old !== path) sb.storage.from('business-logos').remove([old]);
    if(input) input.value = '';
    drawBrandingPreview();
    showOk('brand-ok', 'Icon saved — it now appears on your customers\u2019 dashboard and your quotes and invoices.');
  }).catch(function(){
    showErr('brand-err', 'That upload did not go through — check your connection and try again.');
  }).then(function(){ if(restore) restore(); });
});
if($('btn-brand-remove')) $('btn-brand-remove').addEventListener('click', function(){
  showErr('brand-err', ''); showOk('brand-ok', '');
  if(!me || me.role !== 'owner'){ showErr('brand-err', 'Only the business owner can change branding.'); return; }
  var old = business && business.logo_path;
  if(!old) return;
  var btn = $('btn-brand-remove');
  var restore = guardBtn(btn);
  sb.from('businesses').update({ logo_path: null }).eq('id', me.business_id).then(function(r){
    if(r && r.error) throw r.error;
    business.logo_path = null;
    sb.storage.from('business-logos').remove([old]);
    drawBrandingPreview();
    showOk('brand-ok', 'Icon removed.');
  }).catch(function(){
    showErr('brand-err', 'That did not save — check your connection and try again.');
  }).then(function(){ if(restore) restore(); });
});
if($('btn-brand-save')) $('btn-brand-save').addEventListener('click', function(){
  showErr('brand-err', ''); showOk('brand-ok', '');
  if(!me || me.role !== 'owner'){ showErr('brand-err', 'Only the business owner can change branding.'); return; }
  var hex = (($('brand-color-hex').value || '').trim() || $('brand-color').value || '').trim();
  if(!brandColorValid(hex)){ showErr('brand-err', 'Enter the color as a # plus six digits, like #0a7ea4.'); return; }
  var name = ($('brand-name').value || '').trim();
  var btn = $('btn-brand-save');
  var restore = guardBtn(btn);
  sb.from('businesses').update({ brand_name: name || null, brand_color: hex.toLowerCase() }).eq('id', me.business_id).then(function(r){
    if(restore) restore();
    if(r && r.error){ showErr('brand-err', 'Could not save branding: ' + r.error.message); return; }
    business.brand_name = name || null;
    business.brand_color = hex.toLowerCase();
    showOk('brand-ok', 'Branding saved.');
  });
});

/* ---------------- Phase 49: owner-editable text templates --------
   Settings → Text message templates (owner-card): the owner can
   rewrite the wording of the customer texts (five in Phase 49;
   Phase 54 adds the sixth, 'coverage' / tpl_coverage — the
   "someone is covering your pool" text). Overrides live
   on the business's texting row (tpl_enroute / tpl_checkin /
   tpl_checkout / tpl_dose / tpl_alert / tpl_coverage), NULL = the standard
   wording; the text-sending function reads them at send time
   and falls back to the standard wording for anything unusable.
   {business} is the locked element: the card refuses to save a
   message without it, and the sender falls back if a stored one
   somehow lacks it. The carrier filing keeps the standard
   wording as its samples — the registration flow is untouched,
   and the email wording is out of scope entirely. */
var SMS_TEMPLATE_MAX = 480;
var SMS_TEMPLATE_EVENTS = ['enroute', 'checkin', 'checkout', 'dose', 'alert', 'coverage'];
var SMS_TEMPLATE_LABELS = {
  enroute: 'On my way heads-up', checkin: 'Arrival', checkout: 'Service complete',
  dose: 'Chlorine dose', alert: 'Low chlorine alert', coverage: 'Coverage confirmed'
};
var SMS_TEMPLATE_DEFAULTS = {
  enroute: 'Hi {first_name}! {tech_name} from {business} will arrive within 15-20 minutes to service your pool',
  checkin: '{business}: Hi {first_name}, {tech_name} is here to service your pool.',
  checkout: '{business}: Hi {first_name}, your pool service is complete. Thank you! {added}',
  dose: '{business}: Hi {first_name}, your system just added chlorine to your pool ({dose_minutes} min dose).',
  alert: "{business}: Hi {first_name}, your pool's chlorine is running low. We're already on it — no action needed from you.",
  // Phase 54: {tech} is the covering tech's FIRST name (the
  // other events' {tech_name} carries the full name) — Carter's
  // wording for the coverage-confirmed text.
  coverage: '{business}: Hi {first_name}, hang tight — {tech} is on route to service your pool.'
};
var textTemplates = null;
// One verdict for a template box: blank → { value: null } (the
// standard wording), usable → { value }, anything else →
// { error } phrased to follow "The <label> message …".
function smsTemplateCheck(text){
  var t = String(text == null ? '' : text).trim();
  if(!t) return { value: null };
  if(t.length > SMS_TEMPLATE_MAX) return { error: 'is over the ' + SMS_TEMPLATE_MAX + '-character limit.' };
  if(t.indexOf('{business}') < 0) return { error: 'has to include {business}, so customers know who the text is from.' };
  return { value: t };
}
// The sample values the previews are rendered with: a sample
// customer, the signed-in user's first name as the tech, and
// the business's own brand name.
function smsTemplateSamples(){
  return {
    first_name: 'Maria',
    tech_name: (me && me.name ? String(me.name).trim().split(/\s+/)[0] : '') || 'Jake',
    tech: (me && me.name ? String(me.name).trim().split(/\s+/)[0] : '') || 'Jake',
    business: brandNameOf(business),
    dashboard_link: 'https://maria.genesischemflow.com/?pool=sample',
    added: 'Added: 16 fl oz Acid · 1 lbs Chlorine',
    dose_minutes: '2'
  };
}
// Render a custom template with sample (or real) values — the
// same rules the sender uses: known placeholders substituted,
// unknown ones stripped, the dashboard link appended when the
// wording leaves {dashboard_link} out.
function renderSmsTemplateText(tpl, vals){
  var hasLink = tpl.indexOf('{dashboard_link}') >= 0;
  var out = tpl.replace(/\{([^{}]*)\}/g, function(m, key){
    if(key === 'first_name' || key === 'tech_name' || key === 'tech' || key === 'business' ||
       key === 'dashboard_link' || key === 'added' || key === 'dose_minutes'){
      return String(vals[key] || '');
    }
    return '';
  });
  if(!hasLink && vals.dashboard_link) out = out.replace(/\s+$/, '') + ' ' + vals.dashboard_link;
  return out.trim();
}
// The standard wording for an event, rendered with the sample
// values exactly as the sender builds it (link only on the
// messages that carry one, the dose length only when given).
function smsDefaultText(event, s){
  var hi = s.first_name ? 'Hi ' + s.first_name + ', ' : '';
  if(event === 'enroute') return 'Hi ' + (s.first_name || 'there') + '! ' + s.tech_name + ' from ' + s.business +
    ' will arrive within 15-20 minutes to service your pool' + (s.dashboard_link ? ' ' + s.dashboard_link : '');
  if(event === 'checkin') return s.business + ': ' + hi + s.tech_name + ' is here to service your pool.';
  if(event === 'checkout') return s.business + ': ' + hi + 'your pool service is complete. Thank you!' +
    (s.added ? ' ' + s.added : '');
  if(event === 'dose') return s.business + ': ' + hi + 'your system just added chlorine to your pool' +
    (s.dose_minutes ? ' (' + s.dose_minutes + ' min dose)' : '') + '.' +
    (s.dashboard_link ? ' ' + s.dashboard_link : '');
  if(event === 'coverage') return s.business + ': ' + hi + 'hang tight — ' + (s.tech || s.tech_name || 'Your technician') +
    ' is on route to service your pool.' +
    (s.dashboard_link ? ' ' + s.dashboard_link : '');
  return s.business + ': ' + hi + "your pool's chlorine is running low. We're already on it — no action needed from you." +
    (s.dashboard_link ? ' ' + s.dashboard_link : '');
}
function renderTextTemplates(){
  if(!me || me.role !== 'owner') return;
  if(!$('templates-card')) return;
  sb.from('business_texting').select('tpl_enroute,tpl_checkin,tpl_checkout,tpl_dose,tpl_alert,tpl_coverage').eq('business_id', me.business_id).maybeSingle().then(function(r){
    textTemplates = (r && r.data) || {};
    SMS_TEMPLATE_EVENTS.forEach(function(ev){
      var ta = $('tpl-' + ev);
      if(ta) ta.value = textTemplates['tpl_' + ev] || '';
      drawTplMeta(ev);
    });
  });
}
function drawTplMeta(ev){
  var ta = $('tpl-' + ev);
  if(!ta) return;
  var count = $('tpl-count-' + ev);
  if(count) count.textContent = String(ta.value.length) + ' / ' + SMS_TEMPLATE_MAX;
  var prev = $('tpl-preview-' + ev);
  if(prev){
    var samples = smsTemplateSamples();
    var custom = ta.value.trim();
    prev.textContent = custom
      ? 'Preview: ' + renderSmsTemplateText(custom, samples)
      : 'Standard wording: ' + smsDefaultText(ev, samples);
  }
}
SMS_TEMPLATE_EVENTS.forEach(function(ev){
  var ta = $('tpl-' + ev);
  if(ta) ta.addEventListener('input', function(){ drawTplMeta(ev); });
  var btn = $('btn-tpl-reset-' + ev);
  if(btn) btn.addEventListener('click', function(){
    showErr('tpl-err', ''); showOk('tpl-ok', '');
    if(!me || me.role !== 'owner'){ showErr('tpl-err', 'Only the business owner can change text wording.'); return; }
    var row = { business_id: me.business_id };
    row['tpl_' + ev] = null;
    sb.from('business_texting').upsert(row, { onConflict: 'business_id' }).then(function(r){
      if(r && r.error){ showErr('tpl-err', 'Could not reset that message: ' + r.error.message); return; }
      if(textTemplates) textTemplates['tpl_' + ev] = null;
      var t2 = $('tpl-' + ev);
      if(t2) t2.value = '';
      drawTplMeta(ev);
      showOk('tpl-ok', 'That message is back to the standard wording.');
    });
  });
});
if($('btn-tpl-save')) $('btn-tpl-save').addEventListener('click', function(){
  showErr('tpl-err', ''); showOk('tpl-ok', '');
  if(!me || me.role !== 'owner'){ showErr('tpl-err', 'Only the business owner can change text wording.'); return; }
  var row = { business_id: me.business_id, updated_at: new Date().toISOString() };
  for(var i = 0; i < SMS_TEMPLATE_EVENTS.length; i++){
    var ev = SMS_TEMPLATE_EVENTS[i];
    var ta = $('tpl-' + ev);
    var verdict = smsTemplateCheck(ta ? ta.value : '');
    if(verdict.error){ showErr('tpl-err', 'The ' + SMS_TEMPLATE_LABELS[ev] + ' message ' + verdict.error); return; }
    row['tpl_' + ev] = verdict.value;
  }
  var btn = $('btn-tpl-save');
  var restore = guardBtn(btn);
  sb.from('business_texting').upsert(row, { onConflict: 'business_id' }).then(function(r){
    if(restore) restore();
    if(r && r.error){ showErr('tpl-err', 'Could not save text wording: ' + r.error.message); return; }
    textTemplates = Object.assign({}, textTemplates || {}, row);
    SMS_TEMPLATE_EVENTS.forEach(function(e2){
      var t2 = $('tpl-' + e2);
      if(t2) t2.value = row['tpl_' + e2] || '';
      drawTplMeta(e2);
    });
    showOk('tpl-ok', 'Text wording saved.');
  });
});

/* ---------------- Phase 50: owner-customized AI agent, part 1 -----
   Settings → AI agent (owner-card) + Office → Agent inbox.
   PART 1 IS CONFIGURATION + THE CONVERSATION STORE ONLY: the
   owner sets the agent's name, tone and the business facts it
   may speak from (business_agent, phase50.sql), and the inbox
   shows the conversations the agent holds with leads and
   customers (agent_conversations / agent_messages). There is
   deliberately NO sending or replying engine in this part and
   no compose box in the inbox: the engine is Part 2 — it needs
   a platform key decision from Carter and a business whose
   texting registration is approved — and it will write into
   these same tables, honoring the conversation status ('owner'
   means the owner has taken over and the agent stays silent)
   and the STOP opt-out the carriers enforce on every send.
   Outreach stays consent-only: the agent talks to leads who
   inquired or asked to be contacted, never cold lists. Both
   agent toggles default OFF, so an untouched business behaves
   exactly as before. Owner-only end to end: the card is an
   owner-card, the Office pill is hidden for techs, every
   renderer and handler below re-checks the role, and RLS
   gives techs no policy on any of the three tables. */
var AGENT_NAME_MAX = 60;
var AGENT_FACT_MAX = 2000;
var AGENT_TONES = ['friendly', 'professional', 'casual'];
function agentToneDescription(tone){
  if(tone === 'professional') return 'Polished and to the point — all business.';
  if(tone === 'casual') return 'Relaxed and easy-going — like texting a neighbor.';
  return 'Warm and helpful — like a good front desk.';
}
// One verdict for the agent form: { value } with the fields to
// upsert (blank name / facts → null, tone normalized to one of
// the three, toggles as booleans), or { error } as a full
// sentence for the card's error line.
function agentConfigCheck(input){
  input = input || {};
  var name = String(input.agent_name == null ? '' : input.agent_name).trim();
  if(name.length > AGENT_NAME_MAX) return { error: 'The agent name is over the ' + AGENT_NAME_MAX + '-character limit.' };
  var tone = AGENT_TONES.indexOf(input.tone) >= 0 ? input.tone : 'friendly';
  var labels = { services: 'Services', service_area: 'Service area', pricing: 'Pricing', hours: 'Hours' };
  var facts = {};
  for(var key in labels){
    var v = String(input[key] == null ? '' : input[key]).trim();
    if(v.length > AGENT_FACT_MAX) return { error: 'The ' + labels[key] + ' notes are over the ' + AGENT_FACT_MAX + '-character limit.' };
    facts[key] = v || null;
  }
  return { value: {
    agent_name: name || null,
    tone: tone,
    services: facts.services,
    service_area: facts.service_area,
    pricing: facts.pricing,
    hours: facts.hours,
    lead_reply_on: !!input.lead_reply_on,
    customer_qa_on: !!input.customer_qa_on
  } };
}
var agentConfig = null;
function renderAgentSettings(){
  if(!me || me.role !== 'owner') return;
  if(!$('agent-card')) return;
  drawAgentToneDesc();
  sb.from('business_agent').select('agent_name,tone,services,service_area,pricing,hours,lead_reply_on,customer_qa_on').eq('business_id', me.business_id).maybeSingle().then(function(r){
    agentConfig = (r && r.data) || null;
    var c = agentConfig || {};
    if($('agent-name')) $('agent-name').value = c.agent_name || '';
    if($('agent-tone')) $('agent-tone').value = AGENT_TONES.indexOf(c.tone) >= 0 ? c.tone : 'friendly';
    drawAgentToneDesc();
    if($('agent-services')) $('agent-services').value = c.services || '';
    if($('agent-area')) $('agent-area').value = c.service_area || '';
    if($('agent-pricing')) $('agent-pricing').value = c.pricing || '';
    if($('agent-hours')) $('agent-hours').value = c.hours || '';
    if($('agent-lead-reply')) $('agent-lead-reply').checked = !!c.lead_reply_on;
    if($('agent-qa')) $('agent-qa').checked = !!c.customer_qa_on;
  });
}
function drawAgentToneDesc(){
  var d = $('agent-tone-desc'), sel = $('agent-tone');
  if(d && sel) d.textContent = agentToneDescription(sel.value);
}
if($('agent-tone')) $('agent-tone').addEventListener('change', drawAgentToneDesc);
if($('btn-agent-save')) $('btn-agent-save').addEventListener('click', function(){
  showErr('agent-err', ''); showOk('agent-ok', '');
  if(!me || me.role !== 'owner'){ showErr('agent-err', 'Only the business owner can set up the agent.'); return; }
  var verdict = agentConfigCheck({
    agent_name: $('agent-name') ? $('agent-name').value : '',
    tone: $('agent-tone') ? $('agent-tone').value : 'friendly',
    services: $('agent-services') ? $('agent-services').value : '',
    service_area: $('agent-area') ? $('agent-area').value : '',
    pricing: $('agent-pricing') ? $('agent-pricing').value : '',
    hours: $('agent-hours') ? $('agent-hours').value : '',
    lead_reply_on: $('agent-lead-reply') ? $('agent-lead-reply').checked : false,
    customer_qa_on: $('agent-qa') ? $('agent-qa').checked : false
  });
  if(verdict.error){ showErr('agent-err', verdict.error); return; }
  var row = Object.assign({ business_id: me.business_id, updated_at: new Date().toISOString() }, verdict.value);
  var btn = $('btn-agent-save');
  var restore = guardBtn(btn);
  sb.from('business_agent').upsert(row, { onConflict: 'business_id' }).then(function(r){
    if(restore) restore();
    if(r && r.error){ showErr('agent-err', 'Could not save your agent setup: ' + r.error.message); return; }
    agentConfig = Object.assign({}, agentConfig || {}, row);
    showOk('agent-ok', 'Agent setup saved.');
  });
});

/* ----- Phase 50: Office → Agent inbox (owner-only) -----
   The conversation side of the agent: a list of the business's
   agent conversations, newest activity first, and a thread
   view with the takeover controls. The pill that leads here is
   hidden for techs (fillOfficeForms), the renderers refuse
   them anyway, and RLS gives them no read on either table.
   There is NO compose box: until the Part 2 engine exists,
   nothing sends from this screen — the only writes here are
   the conversation status changes the owner makes. */
var agentOpenConversationId = null;
function agentConversationTitle(conv){
  if(!conv) return 'Conversation';
  return String(conv.contact_name || '').trim() ||
         String(conv.contact_phone || '').trim() ||
         String(conv.contact_email || '').trim() ||
         'Unknown contact';
}
function agentStatusLabel(status){
  if(status === 'owner') return 'You took over';
  if(status === 'closed') return 'Closed';
  return 'Agent is handling';
}
function agentChannelLabel(channel){
  return channel === 'email' ? 'Email' : 'Text';
}
function agentMessageWho(msg, agentName){
  if(!msg) return '';
  if(msg.sender === 'agent') return agentName || 'Your agent';
  if(msg.sender === 'owner') return 'You';
  if(msg.sender === 'lead') return 'Lead';
  if(msg.sender === 'customer') return 'Customer';
  return '';
}
function agentWhenText(iso){
  if(!iso) return '';
  var d = new Date(iso);
  if(isNaN(d.getTime())) return '';
  return d.toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}
function agentConversationRowHtml(conv){
  var when = agentWhenText(conv.last_message_at || conv.created_at);
  return '<div class="card agentconv" data-agent-conv="' + esc(conv.id) + '">' +
    '<div class="agentconv-top"><b>' + esc(agentConversationTitle(conv)) + '</b>' +
    (when ? '<span class="muted">' + esc(when) + '</span>' : '') + '</div>' +
    '<div class="muted">' + esc(agentChannelLabel(conv.channel)) + ' · ' + esc(agentStatusLabel(conv.status)) + '</div>' +
    '</div>';
}
function renderAgentInbox(){
  var wrap = $('agent-inbox-wrap');
  if(!wrap) return;
  if(!me || me.role !== 'owner'){ wrap.innerHTML = ''; return; }
  var thread = $('agent-thread-wrap');
  if(thread){ thread.classList.add('hidden'); thread.innerHTML = ''; }
  agentOpenConversationId = null;
  wrap.innerHTML = '<div class="card"><p class="muted">Loading conversations…</p></div>';
  sb.from('agent_conversations').select('id,channel,contact_name,contact_phone,contact_email,status,last_message_at,created_at')
    .eq('business_id', me.business_id)
    .order('last_message_at', { ascending: false, nullsFirst: false })
    .order('created_at', { ascending: false })
    .then(function(r){
      // A failed query must never read as "no conversations"
      // (the Phase 21 rule): say so instead.
      if(!r || r.error){
        wrap.innerHTML = '<div class="card"><p class="muted">Couldn\'t load conversations — check your connection and try again.</p></div>';
        return;
      }
      var rows = r.data || [];
      if(!rows.length){
        wrap.innerHTML = '<div class="card"><p class="muted">No agent conversations yet — they\'ll appear here when your agent starts talking with leads and customers.</p></div>';
        return;
      }
      wrap.innerHTML = rows.map(agentConversationRowHtml).join('');
      Array.prototype.forEach.call(wrap.querySelectorAll('[data-agent-conv]'), function(el){
        el.addEventListener('click', function(){ openAgentConversation(el.getAttribute('data-agent-conv')); });
      });
    });
}
function agentThreadHtml(conv, messages){
  var name = (agentConfig && agentConfig.agent_name) || '';
  var out = '<div class="card">' +
    '<button class="ghost small" id="btn-agent-back">← Back to conversations</button>' +
    '<h3 style="margin-top:10px;">' + esc(agentConversationTitle(conv)) + '</h3>' +
    '<p class="muted">' + esc(agentChannelLabel(conv.channel)) + ' · ' + esc(agentStatusLabel(conv.status)) + '</p>';
  if(!messages.length){
    out += '<p class="muted">No messages in this conversation yet.</p>';
  } else {
    out += messages.map(function(m){
      var when = agentWhenText(m.created_at);
      return '<div class="agentmsg">' +
        '<div class="muted">' + esc(agentMessageWho(m, name)) + (when ? ' · ' + esc(when) : '') + '</div>' +
        '<div>' + esc(m.body || '') + '</div></div>';
    }).join('');
  }
  // The takeover controls are the only writes on this screen:
  // Take over silences the agent (status 'owner'), Hand back
  // returns the conversation to it, Close ends it for good.
  out += '<div class="rowbtns">';
  if(conv.status === 'open') out += '<button class="primary" data-agent-action="takeover">Take over</button>';
  if(conv.status === 'owner') out += '<button class="primary" data-agent-action="handback">Hand back to agent</button>';
  if(conv.status !== 'closed') out += '<button class="ghost" data-agent-action="close">Close conversation</button>';
  out += '</div><div class="err" id="agent-thread-err"></div></div>';
  return out;
}
function openAgentConversation(id){
  if(!me || me.role !== 'owner') return;
  var wrap = $('agent-thread-wrap');
  if(!wrap) return;
  agentOpenConversationId = id;
  wrap.classList.remove('hidden');
  wrap.innerHTML = '<div class="card"><p class="muted">Loading conversation…</p></div>';
  sb.from('agent_conversations').select('id,channel,contact_name,contact_phone,contact_email,status,last_message_at,created_at')
    .eq('id', id).eq('business_id', me.business_id).maybeSingle()
    .then(function(r){
      if(!r || r.error || !r.data){
        wrap.innerHTML = '<div class="card"><p class="muted">Couldn\'t load that conversation — check your connection and try again.</p></div>';
        return;
      }
      var conv = r.data;
      sb.from('agent_messages').select('id,direction,sender,body,created_at')
        .eq('conversation_id', id).order('created_at', { ascending: true })
        .then(function(mr){
          var messages = (mr && !mr.error && mr.data) || [];
          wrap.innerHTML = agentThreadHtml(conv, messages);
          wireAgentThread(conv);
        });
    });
}
function wireAgentThread(conv){
  var back = $('btn-agent-back');
  if(back) back.addEventListener('click', function(){ renderAgentInbox(); });
  Array.prototype.forEach.call(document.querySelectorAll('[data-agent-action]'), function(b){
    b.addEventListener('click', function(){
      var action = b.getAttribute('data-agent-action');
      var next = action === 'takeover' ? 'owner' : (action === 'handback' ? 'open' : 'closed');
      setAgentConversationStatus(conv.id, next);
    });
  });
}
function setAgentConversationStatus(id, status){
  if(!me || me.role !== 'owner'){ showErr('agent-thread-err', 'Only the business owner can manage agent conversations.'); return; }
  sb.from('agent_conversations').update({ status: status }).eq('id', id).eq('business_id', me.business_id).then(function(r){
    if(r && r.error){ showErr('agent-thread-err', 'Could not update that conversation: ' + r.error.message); return; }
    openAgentConversation(id);
  });
}

/* ---------------- settings: defaults + service types ---------------- */
function renderDefaults(){
  var d = (business && business.settings && business.settings.defaults) || {};
  $('sd-phmin').value = d.ph_min != null ? d.ph_min : 7.2;
  $('sd-phmax').value = d.ph_max != null ? d.ph_max : 7.8;
  $('sd-orpmin').value = d.orp_min != null ? d.orp_min : 800;
  $('sd-orpmax').value = d.orp_max != null ? d.orp_max : 850;
  $('btn-defaults-save').classList.toggle('hidden', me.role !== 'owner');
  // Defense in depth (the Settings tab is already owner-only): the fields
  // themselves are disabled for anyone who is not the owner.
  ['sd-phmin','sd-phmax','sd-orpmin','sd-orpmax'].forEach(function(id){ $(id).disabled = me.role !== 'owner'; });
}
var SETTINGS_ERR_FOR_OK = { 'sd-ok': 'sd-err', 'types-ok': 'types-err', 'cov-ok': 'cov-view-err' };
function saveSettings(patch, okId){
  var settings = Object.assign({}, (business && business.settings) || {}, patch);
  return sb.from('businesses').update({ settings: settings }).eq('id', me.business_id).then(function(r){
    if(!r.error){ business.settings = settings; if(okId) showOk(okId, 'Saved.'); }
    else if(okId && SETTINGS_ERR_FOR_OK[okId]) showErr(SETTINGS_ERR_FOR_OK[okId], 'Could not save settings: ' + r.error.message);
    return r;
  });
}
$('btn-defaults-save').addEventListener('click', function(){
  saveSettings({ defaults: {
    ph_min: numOr('sd-phmin', 7.2), ph_max: numOr('sd-phmax', 7.8),
    orp_min: numOr('sd-orpmin', 800), orp_max: numOr('sd-orpmax', 850)
  } }, 'sd-ok');
});
/* ---------------- Phase 31: customer texting (owner-only) -------
   Settings → Texting. The owner enters the business's legal
   details once; the register-texting Edge Function files the
   carrier registration (A2P 10DLC) from the business_texting
   row and keeps its status current. Techs never see the card
   (owner-card) and RLS gives them no read on the table at all —
   the EIN in particular never leaves this card: it is shown
   only masked, and never rendered into any list or report. */
var textingProfile = null;
function einDigits(v){ return String(v == null ? '' : v).replace(/\D/g, ''); }
function validEin(v){ return einDigits(v).length === 9; }
function maskEin(ein){
  var d = einDigits(ein);
  if(d.length < 4) return '•••••••••';
  return '••-•••' + d.slice(-4);
}
function smsToE164(v){
  var d = String(v == null ? '' : v).replace(/\D/g, '');
  if(d.length === 11 && d.charAt(0) === '1') d = d.slice(1);
  return d.length === 10 ? '+1' + d : null;
}
function fmtUsPhone(v){
  var d = String(v == null ? '' : v).replace(/\D/g, '');
  if(d.length === 11 && d.charAt(0) === '1') d = d.slice(1);
  if(d.length !== 10) return String(v || '');
  return '(' + d.slice(0, 3) + ') ' + d.slice(3, 6) + '-' + d.slice(6);
}
// sms_log.kind for an app event (mirrors the send-sms copy).
function smsKindForEvent(event){
  if(event === 'enroute' || event === 'checkin') return 'on_my_way';
  if(event === 'checkout') return 'complete';
  return null;
}
// The app-side picture of the send-sms gate: a text can only go
// out when the customer has a number on file AND the business's
// registration is approved with a provisioned number. (The
// backend re-checks all of this server-side; this helper drives
// Settings copy and is covered by the harness.)
function smsChannelEligible(customer, profile){
  return !!(
    customer && String(customer.phone || '').trim() &&
    profile && profile.status === 'approved' &&
    profile.texting_phone_number
  );
}
function textingStatusInfo(profile){
  if(!profile || !profile.status || profile.status === 'not_started'){
    return {
      headline: 'Not set up yet',
      detail: 'Fill in your business details below and submit. Registration usually takes a few business days, and texting turns on by itself once the carriers approve it.'
    };
  }
  if(profile.status === 'pending'){
    return {
      headline: 'Registration submitted',
      detail: 'Texting turns on once the carriers approve your registration (usually a few business days). Nothing more is needed from you.' +
        (profile.texting_phone_number ? ' Your texting number will be ' + fmtUsPhone(profile.texting_phone_number) + '.' : '')
    };
  }
  if(profile.status === 'approved'){
    return {
      headline: 'Texting is on',
      detail: 'Your customers are texted from ' + fmtUsPhone(profile.texting_phone_number) +
        ', following each customer\'s notification settings. Customers can reply STOP at any time to opt out.'
    };
  }
  return {
    headline: 'Registration needs attention',
    detail: profile.rejection_reason || 'The carriers could not verify the business details. Check them below and resubmit.'
  };
}
function drawTextingStatus(){
  var info = textingStatusInfo(textingProfile);
  var st = $('txt-status');
  if(st) st.innerHTML = '<strong>' + esc(info.headline) + '</strong>' + (info.detail ? '<br>' + esc(info.detail) : '');
  var btn = $('btn-texting-save');
  if(btn){
    btn.textContent = textingProfile && textingProfile.status === 'approved'
      ? 'Save changes'
      : (textingProfile && textingProfile.status === 'pending' ? 'Resubmit registration' : 'Save & submit registration');
  }
}
function toggleTextingEin(){
  var sole = $('txt-biz-type') && $('txt-biz-type').value === 'sole_proprietor';
  if($('txt-ein')) $('txt-ein').disabled = !!sole;
}
function drawTextingSettings(){
  var p = textingProfile || {};
  if($('txt-legal-name')) $('txt-legal-name').value = p.legal_business_name || '';
  if($('txt-biz-type')) $('txt-biz-type').value = p.business_type || 'llc';
  // The stored EIN is never written back into the input — the
  // field starts empty and its placeholder shows the masked
  // value on file. Saving with the field empty keeps the EIN.
  if($('txt-ein')){
    $('txt-ein').value = '';
    $('txt-ein').placeholder = p.ein ? maskEin(p.ein) + ' (on file)' : '12-3456789';
  }
  if($('txt-street')) $('txt-street').value = p.addr_street || '';
  if($('txt-city')) $('txt-city').value = p.addr_city || '';
  if($('txt-state')) $('txt-state').value = p.addr_state || '';
  if($('txt-zip')) $('txt-zip').value = p.addr_zip || '';
  if($('txt-mobile')) $('txt-mobile').value = p.contact_mobile || '';
  toggleTextingEin();
  drawTextingStatus();
}
function renderTextingSettings(){
  if(!me || me.role !== 'owner') return;
  sb.from('business_texting').select('*').eq('business_id', me.business_id).maybeSingle().then(function(r){
    textingProfile = (r && r.data) || null;
    drawTextingSettings();
    if(textingProfile && textingProfile.status === 'pending') refreshTextingStatus();
  });
}
// While a registration is pending, opening Settings polls the
// backend once; if the status moved, the card re-renders with
// the fresh row (number included).
function refreshTextingStatus(){
  try {
    var p = fnInvoke('register-texting', { action: 'refresh_status', business_id: me.business_id });
    if(p && p.then) p.then(function(res){
      var data = (res && res.data) || {};
      if(data.status && textingProfile && data.status !== textingProfile.status) renderTextingSettings();
    }).catch(function(){});
  } catch(e){ /* ignore */ }
}
if($('txt-biz-type')) $('txt-biz-type').addEventListener('change', toggleTextingEin);
if($('btn-texting-save')) $('btn-texting-save').addEventListener('click', function(){
  if(!me || me.role !== 'owner') return;
  showErr('txt-err', ''); showOk('txt-ok', '');
  var legal = $('txt-legal-name').value.trim();
  if(!legal){ showErr('txt-err', 'Add your legal business name — exactly as it appears on your tax paperwork.'); return; }
  var type = $('txt-biz-type').value;
  var sole = type === 'sole_proprietor';
  var einTyped = $('txt-ein').value.trim();
  var ein = einTyped ? einDigits(einTyped) : (textingProfile && textingProfile.ein ? einDigits(textingProfile.ein) : '');
  if(!sole && ein.length !== 9){ showErr('txt-err', 'Add your 9-digit EIN — or choose Sole proprietor if the business has no EIN.'); return; }
  var mobile = $('txt-mobile').value.trim();
  if(sole && !smsToE164(mobile)){ showErr('txt-err', 'Add your mobile number — the carriers text a one-time verification code to it.'); return; }
  var row = {
    business_id: me.business_id,
    legal_business_name: legal,
    business_type: type,
    ein: sole ? null : ein,
    addr_street: $('txt-street').value.trim(),
    addr_city: $('txt-city').value.trim(),
    addr_state: $('txt-state').value.trim(),
    addr_zip: $('txt-zip').value.trim(),
    contact_mobile: mobile,
    updated_at: new Date().toISOString()
  };
  sb.from('business_texting').upsert(row, { onConflict: 'business_id' }).then(function(r){
    if(r.error){ showErr('txt-err', 'Could not save: ' + r.error.message); return; }
    textingProfile = Object.assign({}, textingProfile || {}, row);
    drawTextingSettings();
    showOk('txt-ok', 'Saved — submitting your registration…');
    var p = fnInvoke('register-texting', { action: 'register', business_id: me.business_id });
    if(p && p.then) p.then(function(res){
      var data = (res && res.data) || {};
      if(data.ok){
        showOk('txt-ok', 'Registration submitted — texting turns on once the carriers approve it (usually a few business days).');
      } else if(data.reason === 'not_switched_on'){
        showOk('txt-ok', 'Saved. Your details are on file — registration is submitted automatically once the platform messaging account is connected, and nothing more is needed from you.');
      } else if(data.reason){
        showErr('txt-err', 'Registration could not be submitted: ' + data.reason);
      } else {
        showErr('txt-err', 'Registration could not be submitted. Check the details and try again.');
      }
      renderTextingSettings();
    }).catch(function(){
      showOk('txt-ok', 'Saved.');
      renderTextingSettings();
    });
  });
});
function renderTypes(){
  editTypes = ((business && business.settings && business.settings.service_types) || []).slice();
  drawTypes();
}
function drawTypes(){
  var isOwner = me.role === 'owner';
  $('types-list').innerHTML = (editTypes || []).map(function(t, i){
    return '<div class="stepitem"><span style="flex:1">' + esc(t) + '</span>' +
      (isOwner ? '<button class="ghost small" data-deltype="' + i + '">Remove</button>' : '') + '</div>';
  }).join('') || '<p class="muted">No service types yet.</p>';
  $('btn-types-save').classList.toggle('hidden', !isOwner);
  $('btn-type-add').classList.toggle('hidden', !isOwner);
  $('type-new').classList.toggle('hidden', !isOwner);
  Array.prototype.forEach.call(document.querySelectorAll('[data-deltype]'), function(btn){
    btn.addEventListener('click', function(){
      editTypes.splice(parseInt(btn.getAttribute('data-deltype'), 10), 1);
      drawTypes();
    });
  });
}
$('btn-type-add').addEventListener('click', function(){
  var v = $('type-new').value.trim();
  if(!v) return;
  if(!editTypes) editTypes = [];
  editTypes.push(v);
  $('type-new').value = '';
  drawTypes();
});
$('btn-types-save').addEventListener('click', function(){
  saveSettings({ service_types: editTypes || [] }, 'types-ok');
});

/* ---------------- coverage (Phase 7) ---------------- */
// A tech asks the team to cover one of their customers on a date.
// Candidates are the other profiles in the business, ranked by how
// close the pool is to their route that weekday (geocoded with the
// Map's Nominatim cache); the top 3 are recorded as candidates and
// emailed. First accept claims the request; the employer approves
// unless the business's coverage_auto setting makes that tech's
// acceptances automatic. Approved coverage moves the stop on the
// route for that date (see applyCoverageToRoute).
var WEEKDAY_NAMES = ['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'];
function profName(id){
  var p = id && profilesMap[id];
  return p ? (p.name || p.email || 'A tech') : 'A tech';
}
function dateKeyOf(d){ return d.toLocaleDateString('en-CA'); } // YYYY-MM-DD local
function fmtServiceDate(ds){
  var d = new Date(ds + 'T12:00:00');
  return d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
}
function nextServiceDate(dayName){
  var d = new Date(); d.setHours(0, 0, 0, 0);
  var idx = WEEKDAY_NAMES.indexOf(dayName || '');
  if(idx < 0) return dateKeyOf(d);
  d.setDate(d.getDate() + ((idx - d.getDay() + 7) % 7));
  return dateKeyOf(d);
}
function loadCoverage(){
  return Promise.all([
    sb.from('coverage_requests').select('*').eq('business_id', me.business_id)
      .order('created_at', { ascending: false })
      .then(function(r){ return r.data || []; }),
    sb.from('coverage_candidates').select('*')
      .then(function(r){ return r.data || []; }),
    sb.from('customers').select('id, name, address, service_day').eq('business_id', me.business_id)
      .then(function(r){ return r.data || []; })
  ]).then(function(res){
    coverageRequests = res[0];
    var ids = {};
    coverageRequests.forEach(function(r){ ids[r.id] = true; });
    // RLS already scopes candidates to my business; the filter just
    // drops any row whose request failed to load.
    coverageCandidates = res[1].filter(function(c){ return ids[c.request_id]; });
    covCustomers = {};
    res[2].forEach(function(c){ covCustomers[c.id] = c; });
  }).catch(function(){});
}
function notifyCoverageEmail(requestId, event){
  try {
    var p = fnInvoke('coverage-email', { request_id: requestId, event: event });
    if(p && p.catch) p.catch(function(){});
  } catch(e){ /* ignore */ }
}
// Phase 54: candidate texts for a new coverage request — one
// fire-and-forget send-sms 'coverage_alert' invoke per
// candidate. send-sms itself applies the business's texting
// gate (registration approved + a number provisioned — the
// same check every send-sms send uses) and texts only a
// candidate with a phone on file; without either it sends
// nothing, and the in-app notification + email carry on
// unchanged. The text's link deep-links into the app's
// Notifications tab on this request (no standalone page).
function notifyCoverageSms(requestId, cands){
  (cands || []).forEach(function(c){
    try {
      var p = fnInvoke('send-sms', { request_id: requestId, tech_id: c.tech_id, event: 'coverage_alert' });
      if(p && p.catch) p.catch(function(){});
    } catch(e){ /* ignore */ }
  });
}
// Phase 54: the covered pool's CUSTOMER hears that someone is
// covering — fired ONLY when an accept becomes final (the
// covAccept auto-approval branch, the owner's Approve in
// covDecide, or an owner Assign in covAssign), never when a
// request is created and never for a still-pending accept.
// Both customer senders key off the request row and enforce
// the customer's own notification settings before sending:
// visit-email (event 'coverage') and send-sms (event
// 'coverage' — the Phase 49 tpl_coverage wording).
function notifyCoverageCustomer(requestId){
  try {
    var p1 = fnInvoke('visit-email', { request_id: requestId, event: 'coverage' });
    if(p1 && p1.catch) p1.catch(function(){});
    var p2 = fnInvoke('send-sms', { request_id: requestId, event: 'coverage' });
    if(p2 && p2.catch) p2.catch(function(){});
  } catch(e){ /* ignore */ }
}
/* The ONE coverage-request creation path (Phase 7; shared
   since Phase 54): rank the candidates, insert the request +
   candidate rows, then notify — the in-app feed item (Phase
   23) derives from these rows, coverage-email 'requested'
   emails the candidates, notifyCoverageSms texts them when
   the business's texting is set up. Resolves the request row,
   or null when there is nobody else to ask; rejects on a
   failed insert. The coverage form submits through here, and
   the next-stop popup submits through here too — the popup
   just passes today's date and the default (empty) reason,
   so both paths create identical requests. */
function createCoverageRequest(customer, serviceDate, reason){
  return computeCoverageCandidates(customer, serviceDate).then(function(cands){
    if(!cands.length) return null;
    return sb.from('coverage_requests').insert({
      business_id: me.business_id, requester_id: me.id, customer_id: customer.id,
      service_date: serviceDate, reason: reason || null, status: 'open'
    }).select().single().then(function(r){
      if(r.error) throw r.error;
      var req = r.data;
      var rows = cands.map(function(c){
        return { request_id: req.id, tech_id: c.tech_id, rank: c.rank, distance_km: c.distance_km, status: 'notified' };
      });
      return sb.from('coverage_candidates').insert(rows).then(function(r2){
        if(r2.error) throw r2.error;
        notifyCoverageEmail(req.id, 'requested');
        notifyCoverageSms(req.id, cands);
        return req;
      });
    });
  });
}

/* Candidate ranking: reuse the Map's geocode cache (geoCache /
   geoCacheSet, keyed by exact address text). Cache misses are
   fetched from Nominatim one at a time, sharing the Map's 1.1s
   spacing timestamp, and cached the same way. */
var geoChain = Promise.resolve();
function geocodeAddress(address){
  var addr = (address || '').trim();
  if(!addr) return Promise.resolve(null);
  var hit = geoCache()[addr];
  if(hit && hit.lat != null) return Promise.resolve({ lat: hit.lat, lng: hit.lng });
  if(hit && hit.fail && (Date.now() - hit.fail) < 7 * 86400000) return Promise.resolve(null);
  var run = geoChain.then(function(){
    var h2 = geoCache()[addr];
    if(h2 && h2.lat != null) return { lat: h2.lat, lng: h2.lng };
    if(h2 && h2.fail && (Date.now() - h2.fail) < 7 * 86400000) return null;
    var wait = Math.max(0, 1100 - (Date.now() - (mapState.lastGeoAt || 0)));
    return new Promise(function(res){ setTimeout(res, wait); }).then(function(){
      mapState.lastGeoAt = Date.now();
      return fetch('https://nominatim.openstreetmap.org/search?format=json&limit=1&q=' + encodeURIComponent(addr))
        .then(function(r){ return r.json(); })
        .then(function(rows){
          if(rows && rows.length){
            var pt = { lat: parseFloat(rows[0].lat), lng: parseFloat(rows[0].lon) };
            geoCacheSet(addr, pt);
            return pt;
          }
          geoCacheSet(addr, { fail: Date.now() });
          return null;
        })
        .catch(function(){ return null; });
    });
  });
  geoChain = run.then(function(){}, function(){});
  return run;
}
function haversineKm(a, b){
  var R = 6371;
  var dLat = (b.lat - a.lat) * Math.PI / 180;
  var dLng = (b.lng - a.lng) * Math.PI / 180;
  var s = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(a.lat * Math.PI / 180) * Math.cos(b.lat * Math.PI / 180) *
    Math.sin(dLng / 2) * Math.sin(dLng / 2);
  return 2 * R * Math.asin(Math.sqrt(s));
}
function computeCoverageCandidates(customer, serviceDate){
  return sb.from('customers').select('*').eq('business_id', me.business_id).eq('active', true)
    .then(function(r){
      var all = r.data || [];
      var others = Object.keys(profilesMap).map(function(id){ return profilesMap[id]; })
        .filter(function(p){ return p.id !== me.id; });
      return geocodeAddress(customer.address).then(function(targetPt){
        if(!targetPt){
          // The pool itself can't be placed: no distances for anyone.
          var byName = others.slice().sort(function(a, b){ return profName(a.id).localeCompare(profName(b.id)); });
          return byName.slice(0, 3).map(function(p, i){ return { tech_id: p.id, rank: i + 1, distance_km: null }; });
        }
        var jobs = others.map(function(p){
          var stops = all.filter(function(c){
            if(c.technician_id !== p.id || c.id === customer.id) return false;
            // Phase 17: a candidate's stops that day are their
            // service OCCURRENCES on that date (frequency- and
            // timeframe-aware); for an unplanned weekly pool this
            // reduces to the old service_day === weekday match.
            var info = serviceDueInfo(c, new Date(serviceDate + 'T12:00:00'));
            return !!(info.currentDue && dateKeyOf(info.currentDue) === serviceDate);
          });
          if(!stops.length) return Promise.resolve({ tech_id: p.id, distance_km: null });
          return Promise.all(stops.map(function(s){ return geocodeAddress(s.address); })).then(function(pts){
            var best = null;
            pts.forEach(function(pt){
              if(pt){ var d = haversineKm(targetPt, pt); if(best === null || d < best) best = d; }
            });
            return { tech_id: p.id, distance_km: best === null ? null : Math.round(best * 10) / 10 };
          });
        });
        return Promise.all(jobs).then(function(rows){
          // Phase 21: a tech with no stops that day is AVAILABLE, not
          // last — a null distance ranks as 0 (top tier), ties break
          // by name.
          var rankDist = function(row){ return row.distance_km === null ? 0 : row.distance_km; };
          rows.sort(function(a, b){
            if(rankDist(a) !== rankDist(b)) return rankDist(a) - rankDist(b);
            return profName(a.tech_id).localeCompare(profName(b.tech_id));
          });
          return rows.slice(0, 3).map(function(row, i){
            return { tech_id: row.tech_id, rank: i + 1, distance_km: row.distance_km };
          });
        });
      });
    });
}

/* Request form (opened from a route card) */
function openCoverageForm(customer){
  covFormCustomer = customer;
  $('cov-form-cust').textContent = customer.name + (customer.address ? ' · ' + customer.address : '');
  $('cov-date').value = nextServiceDate(customer.service_day);
  $('cov-reason').value = '';
  showErr('cov-err', '');
  $('cov-form-card').classList.remove('hidden');
  $('cov-form-card').scrollIntoView({ behavior: 'smooth', block: 'center' });
}
$('btn-cov-cancel').addEventListener('click', function(){
  covFormCustomer = null;
  $('cov-form-card').classList.add('hidden');
});
$('btn-cov-submit').addEventListener('click', function(){
  if(!covFormCustomer) return;
  var customer = covFormCustomer;
  var serviceDate = $('cov-date').value;
  var reason = $('cov-reason').value.trim() || null;
  showErr('cov-err', '');
  if(!serviceDate){ showErr('cov-err', 'Pick a date.'); return; }
  var btn = $('btn-cov-submit');
  btn.disabled = true; btn.textContent = 'Finding closest techs…';
  var reset = function(){ btn.disabled = false; btn.textContent = 'Send request'; };
  createCoverageRequest(customer, serviceDate, reason).then(function(req){
    reset();
    if(!req){ showErr('cov-err', 'No one else is on your team to ask yet.'); return; }
    covFormCustomer = null;
    $('cov-form-card').classList.add('hidden');
    showTab('coverage');
  }).catch(function(err){
    reset();
    showErr('cov-err', (err && err.message) || 'Could not send the request. Check your connection and try again.');
  });
});

/* Coverage view */
function covStatusChip(req){
  var labels = {
    open: 'Open — waiting for a tech to accept',
    pending_approval: 'Accepted — waiting for approval',
    approved: 'Approved',
    denied: 'Denied',
    cancelled: 'Cancelled'
  };
  var cls = req.status === 'approved' ? 'chip done'
    : (req.status === 'denied' || req.status === 'cancelled' ? 'chip warn' : 'chip');
  return '<span class="' + cls + '">' + esc(labels[req.status] || req.status) + '</span>';
}
function covCustName(id){
  var c = covCustomers[id];
  return c ? c.name : 'A customer';
}
function renderCoverage(){
  showErr('cov-view-err', ''); showOk('cov-view-ok', '');
  loadCoverage().then(function(){
    var reqById = {};
    coverageRequests.forEach(function(r){ reqById[r.id] = r; });

    /* Requests for me */
    var actionable = 0;
    var forMeHtml = '';
    coverageCandidates.filter(function(c){ return c.tech_id === me.id; }).forEach(function(cand){
      var req = reqById[cand.request_id];
      if(!req) return;
      var head = '<h3>' + esc(covCustName(req.customer_id)) + '</h3>' +
        '<div class="muted">' + esc(fmtServiceDate(req.service_date)) + ' · Asked by ' + esc(profName(req.requester_id)) + '</div>' +
        (req.reason ? '<div class="muted">“' + esc(req.reason) + '”</div>' : '');
      if(cand.status === 'notified' && req.status === 'open'){
        actionable++;
        var dist = cand.distance_km != null
          ? '<div class="muted">About ' + esc(cand.distance_km) + ' km from your closest stop that day</div>'
          : '';
        forMeHtml += '<div class="stopcard" style="cursor:default">' + head + dist +
          '<div class="rowbtns"><button class="ghost" data-cov="accept" data-req="' + req.id + '">Accept</button>' +
          '<button class="ghost" data-cov="decline" data-req="' + req.id + '">Decline</button></div></div>';
      } else if(cand.status === 'accepted'){
        forMeHtml += '<div class="stopcard" style="cursor:default">' + head +
          '<div>You accepted</div>' + covStatusChip(req) + '</div>';
      } else if(cand.status === 'declined' && req.status === 'open'){
        forMeHtml += '<div class="stopcard" style="cursor:default">' + head +
          '<div class="muted">You declined</div></div>';
      }
    });
    $('cov-for-me-title').textContent = 'Requests for me' + (actionable ? ' (' + actionable + ')' : '');
    $('cov-for-me').innerHTML = forMeHtml ||
      '<p class="muted">No one has asked you to cover a stop. Requests from your team show up here.</p>';

    /* My requests */
    var mine = coverageRequests.filter(function(r){ return r.requester_id === me.id; });
    var mineActive = mine.filter(function(r){ return r.status === 'open' || r.status === 'pending_approval'; }).length;
    $('cov-mine-title').textContent = 'My requests' + (mineActive ? ' (' + mineActive + ' active)' : '');
    $('cov-mine').innerHTML = mine.length ? mine.map(function(req){
      var line = '<div class="stopcard" style="cursor:default"><h3>' + esc(covCustName(req.customer_id)) + '</h3>' +
        '<div class="muted">' + esc(fmtServiceDate(req.service_date)) + '</div>' +
        (req.reason ? '<div class="muted">“' + esc(req.reason) + '”</div>' : '') +
        (req.accepted_by ? '<div class="muted">Accepted by ' + esc(profName(req.accepted_by)) + '</div>' : '') +
        '<div>' + covStatusChip(req) + '</div>';
      if(req.status === 'open' || req.status === 'pending_approval'){
        line += '<div class="rowbtns"><button class="ghost" data-cov="cancel" data-req="' + req.id + '">Cancel request</button></div>';
      }
      return line + '</div>';
    }).join('') : '<p class="muted">You have not asked for coverage. Use “Request coverage” on one of your stops.</p>';

    /* Employer approvals */
    var card = $('cov-approval-card');
    if(me.role === 'owner'){
      card.classList.remove('hidden');
      var pending = coverageRequests.filter(function(r){ return r.status === 'pending_approval'; });
      var open = coverageRequests.filter(function(r){ return r.status === 'open'; });
      $('cov-approvals-title').textContent = 'Waiting for approval' + (pending.length ? ' (' + pending.length + ')' : '');
      var techOptions = function(req, selected){
        var opts = '<option value="">Assign to…</option>';
        Object.keys(profilesMap).forEach(function(id){
          if(id === req.requester_id) return;
          opts += '<option value="' + id + '"' + (id === selected ? ' selected' : '') + '>' + esc(profName(id)) + '</option>';
        });
        return opts;
      };
      var html = '';
      pending.forEach(function(req){
        html += '<div class="stopcard" style="cursor:default"><h3>' + esc(covCustName(req.customer_id)) + '</h3>' +
          '<div class="muted">' + esc(fmtServiceDate(req.service_date)) + ' · Asked by ' + esc(profName(req.requester_id)) +
          ' · Accepted by ' + esc(profName(req.accepted_by)) + '</div>' +
          (req.reason ? '<div class="muted">“' + esc(req.reason) + '”</div>' : '') +
          '<div class="rowbtns"><button class="ghost" data-cov="approve" data-req="' + req.id + '">Approve</button>' +
          '<button class="ghost" data-cov="deny" data-req="' + req.id + '">Deny</button></div>' +
          '<label>Or assign to someone else</label><select data-covassign="' + req.id + '">' + techOptions(req, req.accepted_by) + '</select>' +
          '<div class="rowbtns"><button class="ghost" data-cov="assign" data-req="' + req.id + '">Assign &amp; approve</button></div></div>';
      });
      open.forEach(function(req){
        html += '<div class="stopcard" style="cursor:default"><h3>' + esc(covCustName(req.customer_id)) + '</h3>' +
          '<div class="muted">' + esc(fmtServiceDate(req.service_date)) + ' · Asked by ' + esc(profName(req.requester_id)) + ' · No taker yet</div>' +
          (req.reason ? '<div class="muted">“' + esc(req.reason) + '”</div>' : '') +
          '<label>Assign coverage directly</label><select data-covassign="' + req.id + '">' + techOptions(req, null) + '</select>' +
          '<div class="rowbtns"><button class="ghost" data-cov="assign" data-req="' + req.id + '">Assign &amp; approve</button></div></div>';
      });
      $('cov-approvals').innerHTML = html ||
        '<p class="muted">Nothing waiting. Accepted coverage requests land here when approvals are manual.</p>';
    } else {
      card.classList.add('hidden');
    }

    Array.prototype.forEach.call(document.querySelectorAll('[data-cov]'), function(btn){
      btn.addEventListener('click', function(){
        var reqId = btn.getAttribute('data-req');
        var act = btn.getAttribute('data-cov');
        btn.disabled = true;
        if(act === 'accept') covAccept(reqId);
        else if(act === 'decline') covDecline(reqId);
        else if(act === 'approve') covDecide(reqId, true);
        else if(act === 'deny') covDecide(reqId, false);
        else if(act === 'cancel') covCancel(reqId);
        else if(act === 'assign'){
          var sel = document.querySelector('[data-covassign="' + reqId + '"]');
          covAssign(reqId, sel ? sel.value : '');
        }
      });
    });
  });
}
// Pure (exercised in Node): the outcome of an accept under
// the business's coverage approval settings — auto-approved
// (the accept is FINAL the moment it lands) or pending the
// owner's decision (final only when covDecide approves it).
// The Phase 54 customer notice keys off exactly this: final
// here → the customer is notified now; pending → notified at
// the owner's approval, never before.
function coverageAcceptOutcome(settings, techId){
  var s = settings || {};
  var mode = s.coverage_auto || 'manual';
  var list = s.coverage_auto_techs || [];
  var auto = mode === 'team' || (mode === 'list' && list.indexOf(techId) >= 0);
  return { auto: auto, status: auto ? 'approved' : 'pending_approval' };
}
function covAccept(reqId){
  // Claim first: the update only lands while the request is still
  // open, so a second tech accepting at the same moment gets no row
  // back and is told it is already covered.
  sb.from('coverage_requests').update({ accepted_by: me.id })
    .eq('id', reqId).eq('status', 'open').select()
    .then(function(r){
      if(r.error){ showErr('cov-view-err', r.error.message); renderCoverage(); return; }
      if(!r.data || !r.data.length){
        showErr('cov-view-err', 'Already covered — someone else accepted first.');
        renderCoverage();
        return;
      }
      sb.from('coverage_candidates').update({ status: 'accepted' })
        .eq('request_id', reqId).eq('tech_id', me.id)
        .then(function(){
          var outcome = coverageAcceptOutcome((business && business.settings) || {}, me.id);
          var auto = outcome.auto;
          var patch = auto
            ? { status: 'approved', decided_at: new Date().toISOString(), decided_by: null }
            : { status: 'pending_approval' };
          sb.from('coverage_requests').update(patch).eq('id', reqId).then(function(r2){
            if(!r2.error){
              notifyCoverageEmail(reqId, auto ? 'approved' : 'accepted');
              // Phase 54: an auto-approved accept is final —
              // the customer hears who is covering. A pending
              // accept notifies nobody yet (see covDecide).
              if(auto) notifyCoverageCustomer(reqId);
              showOk('cov-view-ok', auto ? 'You are covering this stop — approved automatically.' : 'Accepted — sent to your employer for approval.');
            }
            renderCoverage();
            renderRoute();
          });
        });
    });
}
function covDecline(reqId){
  sb.from('coverage_candidates').update({ status: 'declined' })
    .eq('request_id', reqId).eq('tech_id', me.id)
    .then(function(){ renderCoverage(); });
}
function covDecide(reqId, approve){
  var patch = approve
    ? { status: 'approved', decided_by: me.id, decided_at: new Date().toISOString() }
    : { status: 'denied', decided_by: me.id, decided_at: new Date().toISOString() };
  sb.from('coverage_requests').update(patch).eq('id', reqId).then(function(r){
    if(!r.error) notifyCoverageEmail(reqId, approve ? 'approved' : 'denied');
    // Phase 54: the owner's approval is where a pending accept
    // becomes final — the customer hears who is covering now,
    // and only now. A denial sends the customer nothing.
    if(!r.error && approve) notifyCoverageCustomer(reqId);
    renderCoverage();
    renderRoute();
  });
}
function covAssign(reqId, techId){
  if(!techId){ showErr('cov-view-err', 'Pick a tech to assign first.'); renderCoverage(); return; }
  sb.from('coverage_requests')
    .update({ accepted_by: techId, status: 'approved', decided_by: me.id, decided_at: new Date().toISOString() })
    .eq('id', reqId).in('status', ['open', 'pending_approval']).select()
    .then(function(r){
      if(r.error){ showErr('cov-view-err', r.error.message); renderCoverage(); return; }
      if(r.data && r.data.length){
        sb.from('coverage_candidates').update({ status: 'accepted' })
          .eq('request_id', reqId).eq('tech_id', techId).then(function(){});
        notifyCoverageEmail(reqId, 'approved');
        // Phase 54: an owner assignment is final the moment it
        // lands — same customer notice as a final accept.
        notifyCoverageCustomer(reqId);
        showOk('cov-view-ok', 'Assigned and approved.');
      }
      renderCoverage();
      renderRoute();
    });
}
function covCancel(reqId){
  sb.from('coverage_requests').update({ status: 'cancelled' })
    .eq('id', reqId).in('status', ['open', 'pending_approval'])
    .then(function(){ renderCoverage(); renderRoute(); });
}

/* Coverage approval settings (owner Settings) */
function covAutoMode(){
  var el = document.querySelector('input[name="cov-auto"]:checked');
  return el ? el.value : 'manual';
}
function drawCovAutoTechs(){
  var wrap = $('cov-auto-techs');
  if(!wrap) return;
  var listMode = covAutoMode() === 'list';
  wrap.classList.toggle('hidden', !listMode);
  if(!listMode) return;
  // Keep in-progress checks if the list is redrawn after a mode flip.
  var current = {};
  var existing = wrap.querySelectorAll('input[type="checkbox"]');
  Array.prototype.forEach.call(existing, function(cb){ current[cb.getAttribute('data-covtech')] = cb.checked; });
  var saved = ((business && business.settings && business.settings.coverage_auto_techs) || []);
  var techs = Object.keys(profilesMap).map(function(id){ return profilesMap[id]; })
    .filter(function(p){ return p.role === 'tech'; });
  wrap.innerHTML = techs.length ? techs.map(function(p){
    var on = existing.length ? !!current[p.id] : saved.indexOf(p.id) >= 0;
    return '<label class="checkrow"><input type="checkbox" data-covtech="' + p.id + '"' + (on ? ' checked' : '') + '><span>' + esc(p.name || p.email) + '</span></label>';
  }).join('') : '<p class="muted">No technicians yet — invite your team first.</p>';
}
function renderCoverageSettings(){
  var s = (business && business.settings) || {};
  var mode = s.coverage_auto || 'manual';
  Array.prototype.forEach.call(document.querySelectorAll('input[name="cov-auto"]'), function(r){
    r.checked = r.value === mode;
    r.onchange = drawCovAutoTechs;
  });
  drawCovAutoTechs();
}
$('btn-cov-save').addEventListener('click', function(){
  var techs = [];
  Array.prototype.forEach.call(document.querySelectorAll('[data-covtech]'), function(cb){
    if(cb.checked) techs.push(cb.getAttribute('data-covtech'));
  });
  saveSettings({ coverage_auto: covAutoMode(), coverage_auto_techs: techs }, 'cov-ok');
});

/* ---------------- map (status pins + live location dot) ---------------- */
// Phase 14: a pin's COLOR comes from the unified customerStatus
// (service schedule: red = overdue, amber = due today, green =
// serviced today / on track, grey = no service day) — the same
// status the Routes list and the directory show, so every surface
// agrees. This replaces the pre-Phase 14 chemistry-first pin
// priority as the color source. mapPriority below still computes
// the chemistry verdict from each customer's MOST RECENT VISIT and
// rides along on each pin entry. Live probe readings live in the device backend
// (Sheets/Apps Script) and reach only the public customer
// dashboard, so a paired probe's stale/offline state is not
// visible here and is NOT a pin signal.
// Phase 15: the map pins EVERY customer in the directory (the same
// visibility rule as renderDirectory — owner: all active customers;
// tech: assigned only), unioned with today's viewed-route stops so a
// stop is never missing — Phase 24 exception: green (serviced /
// on-track) customers are NOT pinned (see buildMapPinEntries);
// pins stay colored by customerStatus.
// Phase 28: tapping a pin SELECTS that pool — the marker's own click
// opens the customer detail, exactly like tapping the customer's
// name on their stop card. There is no intermediate popup any more:
// the old popup's Open-customer button was the only way in, and a
// pin rendered without its popup (or a popup that failed to open)
// was a dead tap. Selection is bound per entry (each marker closes
// over its own entry), so it cannot be affected by how the stops
// list is sorted or re-sorted.
var mapState = { map: null, layer: null, myDot: null, myPos: null, watchId: null, locMsgShown: false, entries: [], pending: [], geoBusy: false, lastGeoAt: 0, fitted: false, gen: 0, pinGen: 0, routeOrder: {}, placedAt: {} };

function mapPriority(c, last){
  if(!last) return { color: 'grey', reason: 'No visits yet' };
  var phMin = c.ph_min != null ? parseFloat(c.ph_min) : 7.2;
  var phMax = c.ph_max != null ? parseFloat(c.ph_max) : 7.8;
  var orpMin = c.orp_min != null ? parseFloat(c.orp_min) : 800;
  var orpMax = c.orp_max != null ? parseFloat(c.orp_max) : 850;
  var ph = last.ph != null ? parseFloat(last.ph) : null;
  var orp = last.orp != null ? parseFloat(last.orp) : null;
  var out = null, near = null;
  if(ph != null && !isNaN(ph)){
    if(ph < phMin) out = out || 'pH below range at last test';
    else if(ph > phMax) out = out || 'pH above range at last test';
    else if(ph - phMin <= 0.2) near = near || 'pH near the bottom of its range at last test';
    else if(phMax - ph <= 0.2) near = near || 'pH near the top of its range at last test';
  }
  if(orp != null && !isNaN(orp)){
    if(orp < orpMin) out = out || 'ORP below range at last test';
    else if(orp > orpMax) out = out || 'ORP above range at last test';
    else if(orp - orpMin <= 50) near = near || 'ORP near the bottom of its range at last test';
    else if(orpMax - orp <= 50) near = near || 'ORP near the top of its range at last test';
  }
  if(out) return { color: 'red', reason: out };
  var ageDays = (Date.now() - new Date(last.started_at).getTime()) / 86400000;
  if(ageDays > 7) return { color: 'yellow', reason: 'No visit in the last 7 days' };
  if(near) return { color: 'yellow', reason: near };
  return { color: 'green', reason: (ph != null || orp != null) ? 'In range at last test' : 'Visited recently — no chemistry logged' };
}

/* Geocoding: free Nominatim (OpenStreetMap), at most one request per
   second, results cached in localStorage keyed by the exact address
   text so an address is only looked up once per device. Successful
   lookups are cached permanently; "not found" results are cached for
   7 days (an address fixed later in Customers is a different key and
   is looked up fresh anyway); network failures are NOT cached, so
   they retry the next time the Routes view opens. */
function geoCache(){
  try { return JSON.parse(localStorage.getItem('cf_geocache') || '{}'); } catch(e){ return {}; }
}
function geoCacheSet(address, val){
  try { var c = geoCache(); c[address] = val; localStorage.setItem('cf_geocache', JSON.stringify(c)); } catch(e){}
}

function initMap(){
  if(mapState.map){
    setTimeout(function(){ if(mapState.map) mapState.map.invalidateSize(); }, 50);
    return;
  }
  mapState.map = L.map('map-el');
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
  }).addTo(mapState.map);
  mapState.layer = L.layerGroup().addTo(mapState.map);
  // Placeholder view until the first pin lands (fitMapToPins replaces it).
  mapState.map.setView([39.5, -98.35], 4);
  setTimeout(function(){ if(mapState.map) mapState.map.invalidateSize(); }, 50);
}

// Phase 15: the map lives in the Routes view and pins every
// directory-visible customer (not just today's stops). The viewed
// route's stop order is captured into mapState.routeOrder so a pin
// for a customer on today's route can say "Stop #N today" in its
// popup. Pin data loads async (the full customer list is wider than
// the route payload), so a pinGen guard keeps a slow load from
// overwriting a newer render.
function renderRouteMap(payload){
  var status = $('map-status');
  if(!status) return;
  if(typeof L === 'undefined'){
    status.textContent = 'The map library could not load (offline?). The stops list below still works.';
    return;
  }
  initMap();
  startMapWatch();
  var routeOrder = {};
  ((payload && payload.customers) || []).forEach(function(c, i){ routeOrder[c.id] = i + 1; });
  mapState.routeOrder = routeOrder;
  var pinGen = ++mapState.pinGen;
  loadMapPinData(payload).then(function(data){
    if(pinGen !== mapState.pinGen) return; // superseded by a newer render
    drawMapPins(data.customers, data.lastByCust, data.completedKeys, routeOrder);
    status.textContent = data.customers.length ? '' : 'No customers to show on the map yet.';
  });
}

// The map's pin set: every directory-visible customer (loadCustomers-
// Cache + canUseDashboard — the same rule renderDirectory uses),
// unioned with today's viewed-route stops (a coverage stop can sit
// on a tech's route without being assigned to them, and it must
// still pin). Last-visit data and completed-visit keys are loaded
// for the whole set; the route payload's copies backstop any query
// failure (e.g. offline, where the payload came from the cache).
function loadMapPinData(payload){
  var routeCustomers = (payload && payload.customers) || [];
  var baseLast = (payload && payload.lastByCust) || {};
  var baseKeys = (payload && payload.completedKeys) || {};
  return loadCustomersCache().then(function(list){ return list || []; }, function(){ return customersCache || []; })
    .then(function(list){
      var byId = {};
      var customers = [];
      (list || []).forEach(function(c){
        if(c && canUseDashboard(c) && !byId[c.id]){ byId[c.id] = true; customers.push(c); }
      });
      routeCustomers.forEach(function(c){
        if(c && !byId[c.id]){ byId[c.id] = true; customers.push(c); }
      });
      var ids = customers.map(function(c){ return c.id; });
      var lastP = ids.length
        ? sb.from('visits').select('customer_id, ph, orp, tds, temp, started_at').eq('business_id', me.business_id)
            .in('customer_id', ids).order('started_at', { ascending: false })
            .then(function(v){
              var m = {};
              (v.data || []).forEach(function(x){ if(!m[x.customer_id]) m[x.customer_id] = x; });
              return m;
            }, function(){ return {}; })
        : Promise.resolve({});
      return Promise.all([lastP, loadCompletedVisitKeys(customers)]).then(function(res){
        var lastByCust = {};
        var keys = {};
        customers.forEach(function(c){
          lastByCust[c.id] = res[0][c.id] || baseLast[c.id] || null;
          keys[c.id] = (res[1] && res[1][c.id]) || baseKeys[c.id] || [];
        });
        return { customers: customers, lastByCust: lastByCust, completedKeys: keys };
      });
    });
}

// Pure pin-entry builder (exercised in Node): one entry per customer,
// colored by the unified display status (Phase 24: displayStatus —
// customerStatus plus the display-only yellow early tier), carrying
// the chemistry verdict and the customer's stop number
// on today's viewed route (null when they are not on it). Entries
// are keyed by the customer object itself, never by list position,
// so re-sorting the stops list cannot rebind a pin.
function buildMapPinEntries(customers, lastByCust, completedKeys, routeOrder, now){
  return (customers || []).map(function(c){
    var last = (lastByCust || {})[c.id] || null;
    return {
      customer: c, last: last, prio: mapPriority(c, last),
      status: displayStatus(c, (completedKeys || {})[c.id] || [], now || new Date()),
      stopNo: (routeOrder || {})[c.id] || null
    };
  }).filter(function(e){
    // Phase 24 (Carter): green pools (serviced / on-track) get NO
    // pin — the map is an action surface. They reappear on their
    // own when their display status leaves green (e.g. yellow
    // "can service early" as the next due comes within 2 days),
    // because the status is recomputed on every render. Filtered
    // here, in the pure builder, so the unplaced list (built from
    // the same entries) excludes them too. Both color modes.
    return e.status.key !== 'done' && e.status.key !== 'ontrack';
  });
}

function drawMapPins(customers, lastByCust, completedKeys, routeOrder){
  mapState.gen++;
  mapState.entries = buildMapPinEntries(customers, lastByCust, completedKeys, routeOrder).map(function(e){
    e.gen = mapState.gen; e.placed = false; e.unplaced = null;
    return e;
  });
  mapState.pending = [];
  mapState.placedAt = {};
  mapState.fitted = false;
  if(mapState.layer) mapState.layer.clearLayers();
  var cache = geoCache();
  mapState.entries.forEach(function(e){
    var addr = (e.customer.address || '').trim();
    if(!addr){ e.unplaced = 'No address on file'; return; }
    var hit = cache[addr];
    if(hit && hit.lat != null){ placePin(e, hit.lat, hit.lng); return; }
    if(hit && hit.fail && (Date.now() - hit.fail) < 7 * 86400000){ e.unplaced = 'Address not found'; return; }
    mapState.pending.push(e);
  });
  drawUnplaced();
  fitMapToPins();
  processGeoQueue();
}

// Pure (exercised in Node): pins that land on the exact same spot
// (two pools at one address, an apartment complex, a geocode that
// resolves a whole street to one point) are nudged apart in a small
// spiral so every pin stays individually tappable — otherwise the
// stacked pins underneath can never be selected. Index 0 (the first
// pin at a spot) keeps the true coordinates.
function pinOffsetFor(n){
  if(!n || n < 1) return [0, 0];
  var a = n * 2.39996; // golden angle: even spread, no repeats
  var r = 0.00020 + 0.00015 * Math.floor((n - 1) / 8);
  return [Math.cos(a) * r, Math.sin(a) * r];
}

function placePin(e, lat, lng){
  e.placed = true;
  var spotKey = lat.toFixed(5) + ',' + lng.toFixed(5);
  var n = mapState.placedAt[spotKey] || 0;
  mapState.placedAt[spotKey] = n + 1;
  var off = pinOffsetFor(n);
  lat += off[0]; lng += off[1];
  var ps = statusStyle(e.status);
  var pinHtml = ps.symbol
    ? '<div class="cf-pin-dot cb-pin' + (ps.dark ? ' cb-dark' : '') + '" style="background:' + ps.hex + '">' + esc(ps.symbol) + '</div>'
    : '<div class="cf-pin-dot" style="background:' + ps.hex + '"></div>';
  var icon = L.divIcon({
    className: 'cf-pin',
    html: pinHtml,
    iconSize: [22, 22], iconAnchor: [11, 11]
  });
  var marker = L.marker([lat, lng], { icon: icon }).addTo(mapState.layer);
  e.marker = marker;
  // Phase 28: the pin itself is the selector — one tap opens this
  // pin's customer, the same destination as the stop card's
  // name/address tap (openCustomerDetail). The closure binds THIS
  // entry, so the tap is correct for every status tier and survives
  // any re-sort of the stops list.
  marker.on('click', function(){ openCustomerDetail(e.customer); });
}

function fitMapToPins(){
  if(!mapState.map || !mapState.layer || mapState.fitted) return;
  var layers = mapState.layer.getLayers();
  if(!layers.length) return;
  if(layers.length === 1) mapState.map.setView(layers[0].getLatLng(), 12);
  else mapState.map.fitBounds(mapState.layer.getBounds().pad(0.15));
  mapState.fitted = true;
}

function drawUnplaced(){
  var list = mapState.entries.filter(function(e){ return e.unplaced; });
  $('map-unplaced').innerHTML = list.length
    ? '<div class="card"><h3>Couldn\'t place on map</h3>' + list.map(function(e){
        return '<div class="muted">• ' + esc(e.customer.name) + ' — ' + esc(e.unplaced) + (e.customer.address ? ' (' + esc(e.customer.address) + ')' : '') + '</div>';
      }).join('') + '</div>'
    : '';
}

function processGeoQueue(){
  if(mapState.geoBusy) return;
  var e = mapState.pending.shift();
  if(!e) return;
  mapState.geoBusy = true;
  // Nominatim usage policy: at most one request per second.
  var wait = Math.max(0, 1100 - (Date.now() - mapState.lastGeoAt));
  setTimeout(function(){
    mapState.lastGeoAt = Date.now();
    var addr = (e.customer.address || '').trim();
    fetch('https://nominatim.openstreetmap.org/search?format=json&limit=1&q=' + encodeURIComponent(addr))
      .then(function(r){ return r.json(); })
      .then(function(rows){
        if(rows && rows.length){
          var lat = parseFloat(rows[0].lat), lng = parseFloat(rows[0].lon);
          geoCacheSet(addr, { lat: lat, lng: lng });
          if(e.gen === mapState.gen){ placePin(e, lat, lng); fitMapToPins(); }
        } else {
          geoCacheSet(addr, { fail: Date.now() });
          if(e.gen === mapState.gen){ e.unplaced = 'Address not found'; drawUnplaced(); }
        }
      })
      .catch(function(){
        // Network failure: not cached — retried next time Routes opens.
        if(e.gen === mapState.gen){ e.unplaced = 'Could not look up the address (offline?)'; drawUnplaced(); }
      })
      .then(function(){
        mapState.geoBusy = false;
        processGeoQueue();
      });
  }, wait);
}

/* Live location: a one-shot center on "My location", plus a live dot
   kept current by watchPosition ONLY while the Routes view is open
   (stopMapWatch runs on every navigation away). The position is never
   sent to the server and never stored. */
function drawMyDot(lat, lng){
  // Phase 30: remember the latest fix — the route optimizer uses
  // it as its start point when it is available at render time.
  // Still never sent to the server and never stored (memory only).
  mapState.myPos = { lat: lat, lng: lng };
  if(!mapState.map) return;
  if(mapState.myDot){ mapState.myDot.setLatLng([lat, lng]); return; }
  mapState.myDot = L.circleMarker([lat, lng], { radius: 8, color: '#fff', weight: 2, fillColor: '#1a73e8', fillOpacity: 1 }).addTo(mapState.map);
  mapState.myDot.bindPopup('You are here');
}
function startMapWatch(){
  if(mapState.watchId != null || !navigator.geolocation) return;
  mapState.locMsgShown = false;
  try {
    mapState.watchId = navigator.geolocation.watchPosition(function(p){
      drawMyDot(p.coords.latitude, p.coords.longitude);
    }, function(){
      if(!mapState.locMsgShown){
        mapState.locMsgShown = true;
        $('map-locmsg').textContent = 'Location is off for this app — the map still works. Allow location access and tap My location to see where you are.';
      }
    }, { enableHighAccuracy: true, maximumAge: 10000, timeout: 20000 });
  } catch(e){ mapState.watchId = null; }
}
function stopMapWatch(){
  if(mapState.watchId != null && navigator.geolocation){
    try { navigator.geolocation.clearWatch(mapState.watchId); } catch(e){}
  }
  mapState.watchId = null;
}
$('btn-map-loc').addEventListener('click', function(){
  $('map-locmsg').textContent = '';
  if(!navigator.geolocation){ $('map-locmsg').textContent = 'This device does not provide location.'; return; }
  navigator.geolocation.getCurrentPosition(function(p){
    drawMyDot(p.coords.latitude, p.coords.longitude);
    if(mapState.map) mapState.map.setView([p.coords.latitude, p.coords.longitude], 14);
    startMapWatch();
  }, function(){
    $('map-locmsg').textContent = 'Could not get your location — check that location access is allowed for this app.';
  }, { enableHighAccuracy: true, timeout: 10000, maximumAge: 30000 });
});

/* ---------------- init ---------------- */
if('serviceWorker' in navigator){
  navigator.serviceWorker.register('sw.js').catch(function(){});
}
var colorModeSel = $('display-color-mode');
if(colorModeSel) colorModeSel.addEventListener('change', function(){ setColorMode(colorModeSel.value); });
applyColorMode(); // Phase 24: paint the saved status-color mode (select, legend, body class)
resetCustomerForm();
setAuthMode(false);
prefillSignInEmail(); // Phase 20: remembered email ready on first paint
sb.auth.getSession().then(function(s){ if(s.data && s.data.session) boot(); });
})();

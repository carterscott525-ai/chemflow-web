// ChemFlow Web — Phase 34 harness (Node, no deps).
// Extracts the Phase 34 dose functions verbatim from app.js and
// exercises them against a fake DOM, fake timers, a fake clock and
// a scripted device endpoint. Suites:
//   A. Units — validDoseSeconds / doseSecsText / doseIdleLabel /
//      doseReasonText (incl. the new not_running mapping)
//   B. Countdown state machine — seconds known from live data,
//      arm label, ticks, natural finish; seconds arriving only in
//      the dose-start response
//   C. Cancel — mid-run with the server's ranSeconds; ranSeconds
//      missing (client elapsed); a failed cancel keeps the
//      countdown honest; not_running resets to idle
//   D. Legacy — no doseSeconds anywhere: pre-34 behavior, no
//      countdown, no cancel button
//   E. Dispenser-only live fetch — renderDetailLive fetches live
//      data with no probe paired, purely for doseSeconds; a
//      failed fetch leaves the button working without the number
//   F. Navigation guard — a countdown/cancel belonging to one
//      customer never writes into another customer's page
//   G. Static file checks (button class, cancel button, sw.js
//      cache, bulk-dose panel untouched)
// Run: TZ=America/Los_Angeles node harness-phase34.js
process.env.TZ = 'America/Los_Angeles';
var fs = require('fs');
var src = fs.readFileSync(__dirname + '/app.js', 'utf8');

/* ---------------- fake clock + timers ----------------------------- */
var nowMs = 1700000000000;
Date.now = function(){ return nowMs; };
var timeouts = {}, intervals = {}, nextTimerId = 1;
global.setTimeout = function(cb, ms){ var id = nextTimerId++; timeouts[id] = { cb: cb, ms: ms }; return id; };
global.clearTimeout = function(id){ delete timeouts[id]; };
global.setInterval = function(cb, ms){ var id = nextTimerId++; intervals[id] = { cb: cb, ms: ms }; return id; };
global.clearInterval = function(id){ delete intervals[id]; };
function fireTimeouts(){
  var cbs = Object.keys(timeouts).map(function(k){ return timeouts[k].cb; });
  timeouts = {};
  cbs.forEach(function(cb){ cb(); });
}
function tickIntervals(){
  var cbs = Object.keys(intervals).map(function(k){ return intervals[k].cb; });
  cbs.forEach(function(cb){ cb(); });
}
function intervalCount(){ return Object.keys(intervals).length; }

/* ---------------- fake DOM ---------------------------------------- */
function makeEl(id){
  var el = { id: id, textContent: '', innerHTML: '', disabled: false, dataset: {}, _classes: {} };
  el.classList = {
    add: function(n){ el._classes[n] = true; },
    remove: function(n){ delete el._classes[n]; },
    toggle: function(n, force){
      if(force === undefined) force = !el._classes[n];
      if(force) el._classes[n] = true; else delete el._classes[n];
    },
    contains: function(n){ return !!el._classes[n]; }
  };
  el.addEventListener = function(){};
  return el;
}
var els = {};
function $(id){ if(!els[id]) els[id] = makeEl(id); return els[id]; }

/* ---------------- scripted endpoint + Supabase stub --------------- */
var fetchCalls = [];
var fetchPlan = function(){ return { payload: {} }; };
function fetchWithTimeout(url, opts, ms){
  fetchCalls.push(url);
  var plan = fetchPlan(url);
  if(plan.reject) return Promise.reject(plan.reject);
  return Promise.resolve({
    ok: plan.ok !== false,
    status: plan.ok === false ? 500 : 200,
    json: function(){ return Promise.resolve(plan.payload); }
  });
}
var sbDeviceRows = [];
var sb = { from: function(){
  return { select: function(){ return { eq: function(){ return {
    then: function(cb){ cb({ data: sbDeviceRows, error: null }); }
  }; } }; } };
} };
function flush(){
  return new Promise(function(res){ setImmediate(res); });
}

/* ---------------- extraction -------------------------------------- */
function extractFn(name){
  var i = src.indexOf('function ' + name + '(');
  if(i < 0) throw new Error('function not found: ' + name);
  var j = src.indexOf('{', i), depth = 0, k = j;
  for(; k < src.length; k++){
    if(src[k] === '{') depth++;
    else if(src[k] === '}'){ depth--; if(depth === 0) break; }
  }
  return src.slice(i, k + 1);
}
function extractVar(name){
  var m = src.match(new RegExp('^var ' + name + ' = [^;]*;', 'm'));
  if(!m) throw new Error('var not found: ' + name);
  return m[0];
}
var fnNames = ['fetchTimedOut', 'canUseDashboard', 'fetchLive', 'renderDetailLive',
  'doseReasonText', 'doseCustomer', 'disarmDoseBtn', 'isInvalidLinkRes', 'repairPairingSync',
  'validDoseSeconds', 'doseSecsText', 'doseIdleLabel', 'noteDoseSeconds',
  'doseSecondsLeft', 'drawDoseCountdown', 'stopDoseCountdown', 'startDoseCountdown',
  'cancelDoseCustomer', 'doseBtnTapped', 'doseCancelTapped'];
var varNames = ['detailDoseFor', 'doseArmTimer', 'detailDoseSeconds', 'doseRunTimer',
  'doseRunFor', 'doseRunTotal', 'doseRunEndsAt', 'doseCancelFlight'];
var prelude =
  'var business = { device_endpoint: "https://device.example/exec" };\n' +
  'var notifyPairing = function(){ return Promise.resolve(true); }; // Phase 55+: doseCustomer may call it via repairPairingSync on the invalid-link path (not exercised here)\n' +
  'var me = { id: "tech1", role: "owner" };\n' +
  'var detailCustomer = null;\n' +
  'var detailLiveFor = null;\n';
var code = prelude +
  varNames.map(extractVar).join('\n') + '\n' +
  fnNames.map(extractFn).join('\n');
var api = new Function('$', 'sb', 'fetchWithTimeout', code + '\n' +
  'return { ' + fnNames.map(function(n){ return n + ': ' + n; }).join(', ') + ',\n' +
  '  setDetailCustomer: function(c){ detailCustomer = c; },\n' +
  '  setDetailDoseFor: function(id){ detailDoseFor = id; },\n' +
  '  getDetailDoseSeconds: function(){ return detailDoseSeconds; },\n' +
  '  getDoseRunFor: function(){ return doseRunFor; },\n' +
  '  resetDoseState: function(){ detailDoseSeconds = null; stopDoseCountdown(); }\n' +
  '};')($, sb, fetchWithTimeout);
var F = api;

var suites = [];
function suite(name){
  var s = { name: name, pass: 0, fail: 0, fails: [] };
  suites.push(s);
  return {
    check: function(label, cond){
      if(cond) s.pass++; else { s.fail++; s.fails.push(label); }
    },
    eq: function(label, got, want){
      var g = JSON.stringify(got), w = JSON.stringify(want);
      if(g === w) s.pass++; else { s.fail++; s.fails.push(label + ' — got ' + g + ', want ' + w); }
    }
  };
}

function resetAll(){
  els = {};
  $('cd-live-wrap').classList.add('hidden');
  $('cd-dose-row').classList.add('hidden');
  $('btn-cd-dose-cancel').classList.add('hidden');
  $('btn-cd-dose').textContent = 'Dose chlorine now';
  timeouts = {}; intervals = {};
  fetchCalls = [];
  fetchPlan = function(){ return { payload: {} }; };
  sbDeviceRows = [];
  F.resetDoseState();
  F.setDetailCustomer(null);
  F.setDetailDoseFor(null);
}
function cust(id, token){
  return { id: id, name: 'Pool ' + id, dashboard_token: token, technician_id: 'tech1' };
}
// Arms and confirms the detail dose button for customer c.
function tapDoseTwice(){
  F.doseBtnTapped();
  F.doseBtnTapped();
}

async function main(){

/* ---------------- A. Units ---------------------------------------- */
var A = suite('A. units');
A.eq('validDoseSeconds(300)', F.validDoseSeconds(300), 300);
A.eq("validDoseSeconds('300')", F.validDoseSeconds('300'), 300);
A.eq('validDoseSeconds(90.9) floors', F.validDoseSeconds(90.9), 90);
A.eq('validDoseSeconds(0)', F.validDoseSeconds(0), null);
A.eq('validDoseSeconds(-5)', F.validDoseSeconds(-5), null);
A.eq('validDoseSeconds(null)', F.validDoseSeconds(null), null);
A.eq('validDoseSeconds(undefined)', F.validDoseSeconds(undefined), null);
A.eq("validDoseSeconds('abc')", F.validDoseSeconds('abc'), null);
A.eq('doseSecsText(1)', F.doseSecsText(1), '1 second');
A.eq('doseSecsText(300)', F.doseSecsText(300), '300 seconds');
resetAll();
A.eq('idle label without seconds', F.doseIdleLabel(), 'Dose chlorine now');
F.noteDoseSeconds({ doseSeconds: 300 });
A.eq('idle label with seconds', F.doseIdleLabel(), 'Dose chlorine now \u00b7 runs 300 seconds');
A.eq('idle button relabeled by noteDoseSeconds', $('btn-cd-dose').textContent, 'Dose chlorine now \u00b7 runs 300 seconds');
F.noteDoseSeconds({ doseSeconds: 'bogus' });
A.eq('bogus doseSeconds ignored', F.getDetailDoseSeconds(), 300);
F.noteDoseSeconds({});
A.eq('missing doseSeconds ignored', F.getDetailDoseSeconds(), 300);
A.eq("reason not_running", F.doseReasonText('not_running'), 'No dose is running for this pool right now.');
A.eq("reason probe_offline unchanged", F.doseReasonText('probe_offline'), 'The probe isn\u2019t connected, so dosing is blocked.');
A.eq("reason locked unchanged", F.doseReasonText('locked'), 'A dose was just started for this pool — wait a few minutes.');
A.eq("reason unknown unchanged", F.doseReasonText('whatever'), 'Dosing didn\u2019t start — try again.');

/* ---------------- B. Countdown state machine ---------------------- */
var B = suite('B. countdown state machine');
// Seconds known from live data before the dose starts.
resetAll();
var cB = cust('cB', 'tokB');
F.setDetailCustomer(cB);
F.setDetailDoseFor('cB');
F.noteDoseSeconds({ doseSeconds: 300 });
F.doseBtnTapped();
B.eq('armed label names the seconds', $('btn-cd-dose').textContent, 'Tap again to dose for 300 seconds');
B.eq('button armed', $('btn-cd-dose').dataset.armed, '1');
fireTimeouts();
B.eq('arm expires back to idle label', $('btn-cd-dose').textContent, 'Dose chlorine now \u00b7 runs 300 seconds');
// Confirm: the start response carries NO doseSeconds, so the
// live-data value (300) drives the countdown.
fetchPlan = function(url){
  if(url.indexOf('dose=1') >= 0) return { payload: { dosed: true } };
  return { payload: {} };
};
tapDoseTwice();
B.eq('status while starting', $('cd-live-status').textContent, 'Starting dose\u2026');
await flush(); await flush();
B.check('start call hit dose=1', fetchCalls.some(function(u){ return u.indexOf('dose=1') >= 0; }));
B.eq('countdown opens at the full length', $('cd-live-status').textContent, 'Dosing\u2026 300 seconds');
B.check('cancel button visible during countdown', !$('btn-cd-dose-cancel').classList.contains('hidden'));
B.check('dose button disabled during countdown', $('btn-cd-dose').disabled === true);
B.check('countdown belongs to the customer', F.getDoseRunFor() === cB);
B.eq('one countdown interval running', intervalCount(), 1);
nowMs += 60000; tickIntervals();
B.eq('countdown ticks down', $('cd-live-status').textContent, 'Dosing\u2026 240 seconds');
nowMs += 239000; tickIntervals();
B.eq('one second left reads singular', $('cd-live-status').textContent, 'Dosing\u2026 1 second');
nowMs += 1000; tickIntervals();
B.eq('countdown finishes', $('cd-live-status').textContent, 'Dose finished.');
B.check('cancel hidden after finish', $('btn-cd-dose-cancel').classList.contains('hidden'));
B.check('dose button re-enabled after finish', $('btn-cd-dose').disabled === false);
B.eq('idle label restored after finish', $('btn-cd-dose').textContent, 'Dose chlorine now \u00b7 runs 300 seconds');
B.eq('interval cleared after finish', intervalCount(), 0);
B.check('run forgotten after finish', F.getDoseRunFor() === null);
// Seconds arriving ONLY in the dose-start response.
resetAll();
var cB2 = cust('cB2', 'tokB2');
F.setDetailCustomer(cB2);
F.setDetailDoseFor('cB2');
F.doseBtnTapped();
B.eq('armed label without known seconds is the legacy text', $('btn-cd-dose').textContent, 'Tap again to confirm dosing');
fetchPlan = function(url){
  if(url.indexOf('dose=1') >= 0) return { payload: { dosed: true, doseSeconds: 180 } };
  return { payload: {} };
};
F.doseBtnTapped();
await flush(); await flush();
B.eq('countdown uses the start-response seconds', $('cd-live-status').textContent, 'Dosing\u2026 180 seconds');
B.eq('start-response seconds are remembered', F.getDetailDoseSeconds(), 180);
nowMs += 180000; tickIntervals();
B.eq('second run finishes too', $('cd-live-status').textContent, 'Dose finished.');
B.eq('idle label now carries the learned seconds', $('btn-cd-dose').textContent, 'Dose chlorine now \u00b7 runs 180 seconds');

/* ---------------- C. Cancel --------------------------------------- */
var C = suite('C. cancel');
// C1: server reports ranSeconds — that number wins.
resetAll();
var cC = cust('cC', 'tokC');
F.setDetailCustomer(cC);
F.setDetailDoseFor('cC');
F.noteDoseSeconds({ doseSeconds: 300 });
fetchPlan = function(url){
  if(url.indexOf('dose=cancel') >= 0) return { payload: { cancelled: true, ranSeconds: 105 } };
  if(url.indexOf('dose=1') >= 0) return { payload: { dosed: true } };
  return { payload: {} };
};
tapDoseTwice();
await flush(); await flush();
nowMs += 100000; tickIntervals();
C.eq('mid-run status', $('cd-live-status').textContent, 'Dosing\u2026 200 seconds');
F.doseCancelTapped();
C.eq('cancelling status', $('cd-live-status').textContent, 'Cancelling dose\u2026');
C.check('both buttons disabled while cancel is in flight',
  $('btn-cd-dose').disabled === true && $('btn-cd-dose-cancel').disabled === true);
await flush(); await flush();
C.check('cancel call hit dose=cancel', fetchCalls.some(function(u){ return u.indexOf('dose=cancel') >= 0; }));
C.eq('cancelled status uses the server ranSeconds', $('cd-live-status').textContent, 'Dose cancelled after 105 seconds.');
C.eq('interval cleared after cancel', intervalCount(), 0);
C.check('run forgotten after cancel', F.getDoseRunFor() === null);
C.check('cancel hidden after cancel', $('btn-cd-dose-cancel').classList.contains('hidden'));
C.check('dose button re-enabled after cancel', $('btn-cd-dose').disabled === false);
// C2: no ranSeconds from the server — client elapsed is used.
resetAll();
var cC2 = cust('cC2', 'tokC2');
F.setDetailCustomer(cC2);
F.setDetailDoseFor('cC2');
F.noteDoseSeconds({ doseSeconds: 120 });
fetchPlan = function(url){
  if(url.indexOf('dose=cancel') >= 0) return { payload: { cancelled: true } };
  if(url.indexOf('dose=1') >= 0) return { payload: { dosed: true } };
  return { payload: {} };
};
tapDoseTwice();
await flush(); await flush();
nowMs += 30000;
F.doseCancelTapped();
await flush(); await flush();
C.eq('cancelled status falls back to client elapsed', $('cd-live-status').textContent, 'Dose cancelled after 30 seconds.');
// C3: a failed cancel keeps the countdown running and honest.
resetAll();
var cC3 = cust('cC3', 'tokC3');
F.setDetailCustomer(cC3);
F.setDetailDoseFor('cC3');
F.noteDoseSeconds({ doseSeconds: 300 });
fetchPlan = function(url){
  if(url.indexOf('dose=cancel') >= 0) return { payload: { cancelled: false, reason: 'error' } };
  if(url.indexOf('dose=1') >= 0) return { payload: { dosed: true } };
  return { payload: {} };
};
tapDoseTwice();
await flush(); await flush();
F.doseCancelTapped();
await flush(); await flush();
C.eq('failed cancel explains plainly', $('cd-live-status').textContent, 'Dosing didn\u2019t start — try again.');
C.check('countdown still running after failed cancel', F.getDoseRunFor() === cC3 && intervalCount() === 1);
C.check('cancel button available again after failed cancel',
  !$('btn-cd-dose-cancel').classList.contains('hidden') && $('btn-cd-dose-cancel').disabled === false);
nowMs += 10000; tickIntervals();
C.eq('countdown keeps counting after failed cancel', $('cd-live-status').textContent, 'Dosing\u2026 290 seconds');
// C4: not_running — the server says nothing is on; believe it.
resetAll();
var cC4 = cust('cC4', 'tokC4');
F.setDetailCustomer(cC4);
F.setDetailDoseFor('cC4');
F.noteDoseSeconds({ doseSeconds: 300 });
fetchPlan = function(url){
  if(url.indexOf('dose=cancel') >= 0) return { payload: { cancelled: false, reason: 'not_running' } };
  if(url.indexOf('dose=1') >= 0) return { payload: { dosed: true } };
  return { payload: {} };
};
tapDoseTwice();
await flush(); await flush();
F.doseCancelTapped();
await flush(); await flush();
C.eq('not_running status', $('cd-live-status').textContent, 'No dose is running for this pool right now.');
C.check('not_running stops the countdown', F.getDoseRunFor() === null && intervalCount() === 0);
C.check('not_running re-enables the dose button', $('btn-cd-dose').disabled === false);
C.check('not_running hides cancel', $('btn-cd-dose-cancel').classList.contains('hidden'));

/* ---------------- D. Legacy (no doseSeconds anywhere) ------------- */
var D = suite('D. legacy behavior without doseSeconds');
resetAll();
var cD = cust('cD', 'tokD');
F.setDetailCustomer(cD);
F.setDetailDoseFor('cD');
F.doseBtnTapped();
D.eq('legacy armed label', $('btn-cd-dose').textContent, 'Tap again to confirm dosing');
fetchPlan = function(url){
  if(url.indexOf('dose=1') >= 0) return { payload: { dosed: true } };
  return { payload: {} };
};
F.doseBtnTapped();
await flush(); await flush();
D.eq('legacy success status', $('cd-live-status').textContent, 'Dose started — running for this pool\u2019s standard time.');
D.eq('no countdown without seconds', intervalCount(), 0);
D.check('no cancel button without seconds', $('btn-cd-dose-cancel').classList.contains('hidden'));
D.check('dose button re-enabled (legacy)', $('btn-cd-dose').disabled === false);
D.eq('legacy idle label', $('btn-cd-dose').textContent, 'Dose chlorine now');
// A refused dose still maps its reason, as before.
fetchPlan = function(url){
  if(url.indexOf('dose=1') >= 0) return { payload: { dosed: false, reason: 'locked' } };
  return { payload: {} };
};
tapDoseTwice();
await flush(); await flush();
D.eq('refused dose maps its reason', $('cd-live-status').textContent, 'A dose was just started for this pool — wait a few minutes.');
D.eq('no countdown after a refusal', intervalCount(), 0);

/* ---------------- E. Dispenser-only live fetch -------------------- */
var E = suite('E. dispenser-only live fetch');
resetAll();
sbDeviceRows = [{ device_type: 'dispenser' }];
fetchPlan = function(url){
  if(url.indexOf('days=2') >= 0) return { payload: { latest: { ph: 7.4, orp: 700, time: 'x' }, doseSeconds: 240 } };
  return { payload: {} };
};
var cE = cust('cE', 'tokE');
F.setDetailCustomer(cE);
F.renderDetailLive(cE);
await flush(); await flush();
E.check('live data fetched even with no probe paired',
  fetchCalls.some(function(u){ return u.indexOf('days=2') >= 0 && u.indexOf('pool=tokE') >= 0; }));
E.eq('doseSeconds learned from the dispenser-only fetch', F.getDetailDoseSeconds(), 240);
E.eq('dose button shows the learned length', $('btn-cd-dose').textContent, 'Dose chlorine now \u00b7 runs 240 seconds');
E.check('dose row shown for a dispenser-only pool', !$('cd-dose-row').classList.contains('hidden'));
E.check('refresh stays hidden without a probe', $('btn-cd-refresh').classList.contains('hidden'));
E.eq('no tiles source line for a dispenser-only pool', $('cd-live-src').textContent, '');
// A failed fetch leaves the button working without the number.
resetAll();
sbDeviceRows = [{ device_type: 'dispenser' }];
fetchPlan = function(){ return { reject: new Error('network down') }; };
var cE2 = cust('cE2', 'tokE2');
F.setDetailCustomer(cE2);
F.renderDetailLive(cE2);
await flush(); await flush();
E.eq('failed fetch teaches no seconds', F.getDetailDoseSeconds(), null);
E.eq('button keeps the plain legacy label', $('btn-cd-dose').textContent, 'Dose chlorine now');
E.check('dose row still shown after a failed fetch', !$('cd-dose-row').classList.contains('hidden'));
// No devices at all: no fetch, section stays hidden.
resetAll();
sbDeviceRows = [];
var cE3 = cust('cE3', 'tokE3');
F.setDetailCustomer(cE3);
F.renderDetailLive(cE3);
await flush();
E.eq('no devices -> no live fetch', fetchCalls.length, 0);
E.check('no devices -> live wrap stays hidden', $('cd-live-wrap').classList.contains('hidden'));

/* ---------------- F. Navigation guard ----------------------------- */
var Fs = suite('F. navigation guard');
resetAll();
var cF = cust('cF', 'tokF');
var cF2 = cust('cF2', 'tokF2');
F.setDetailCustomer(cF);
F.setDetailDoseFor('cF');
F.noteDoseSeconds({ doseSeconds: 300 });
fetchPlan = function(url){
  if(url.indexOf('dose=1') >= 0) return { payload: { dosed: true } };
  return { payload: {} };
};
tapDoseTwice();
await flush(); await flush();
Fs.eq('countdown running for the first customer', $('cd-live-status').textContent, 'Dosing\u2026 300 seconds');
// The detail moves to another customer WITHOUT renderDetailLive
// (e.g. the back button nulls detailCustomer): the next tick must
// clean the timer up and write nothing.
F.setDetailCustomer(cF2);
nowMs += 5000; tickIntervals();
Fs.eq('countdown stops itself after navigation', intervalCount(), 0);
Fs.check('run forgotten after navigation', F.getDoseRunFor() === null);
Fs.eq('no countdown text written into the other page', $('cd-live-status').textContent, 'Dosing\u2026 300 seconds');
// An in-flight cancel landing after navigation writes nothing.
resetAll();
F.setDetailCustomer(cF);
F.setDetailDoseFor('cF');
F.noteDoseSeconds({ doseSeconds: 300 });
fetchPlan = function(url){
  if(url.indexOf('dose=cancel') >= 0) return { payload: { cancelled: true, ranSeconds: 42 } };
  if(url.indexOf('dose=1') >= 0) return { payload: { dosed: true } };
  return { payload: {} };
};
tapDoseTwice();
await flush(); await flush();
F.doseCancelTapped();
F.setDetailCustomer(cF2);
await flush(); await flush();
Fs.check('late cancel writes no result text', $('cd-live-status').textContent !== 'Dose cancelled after 42 seconds.');
tickIntervals();
Fs.check('orphaned countdown cleaned by its own tick', F.getDoseRunFor() === null && intervalCount() === 0);

/* ---------------- G. Static file checks --------------------------- */
var G = suite('G. static file checks');
var html = fs.readFileSync(__dirname + '/index.html', 'utf8');
var sw = fs.readFileSync(__dirname + '/sw.js', 'utf8');
G.check('index.html: dose button uses the dosebtn class', /<button class="dosebtn" id="btn-cd-dose">/.test(html));
G.check('index.html: dose button is no longer a ghost', html.indexOf('class="ghost" id="btn-cd-dose"') < 0);
G.check('index.html: cancel button present, hidden, inside the dose row',
  /id="cd-dose-row"[^]*?<button class="cancelbtn hidden" id="btn-cd-dose-cancel">Cancel dose<\/button>/.test(html));
G.check('index.html: btn-cd-dose-cancel exists exactly once', html.split('btn-cd-dose-cancel').length - 1 === 1);
G.check('index.html: dosebtn CSS is filled with a >=44px target',
  /button\.dosebtn\{[^}]*background:var\(--teal\)[^}]*min-height:48px/.test(html));
G.check('index.html: cancelbtn CSS present', /button\.cancelbtn\{[^}]*var\(--red\)/.test(html));
G.check('sw.js cache is chemflow-v54', sw.indexOf("chemflow-v54") >= 0);
G.check('app.js: dose=cancel action wired', src.indexOf('&dose=cancel') >= 0);
G.check('app.js: armed label names the seconds', src.indexOf('Tap again to dose for ') >= 0);
G.check('app.js: cancel button listener registered', src.indexOf("$('btn-cd-dose-cancel').addEventListener('click', doseCancelTapped)") >= 0);
// The Office bulk-dose panel must be untouched by Phase 34: its
// functions reference none of the new machinery.
var bulkSrc = extractFn('doseSerial') + extractFn('renderDosePanel') + extractFn('doseSelectedCustomers');
G.check('bulk-dose panel uses no Phase 34 machinery',
  bulkSrc.indexOf('doseSeconds') < 0 && bulkSrc.indexOf('Countdown') < 0 && bulkSrc.indexOf('dose=cancel') < 0);
G.check('app.js: exactly one dose=cancel call site', src.split("'&dose=cancel'").length - 1 === 1);
G.check('app.js: dose=1 URL is built in exactly one place (the shared doseCustomer)',
  src.split("'&dose=1'").length - 1 === 1 && extractFn('doseCustomer').indexOf('&dose=1') >= 0);

/* ---------------- summary ------------------------------------------ */
var totalPass = 0, totalFail = 0;
suites.forEach(function(s){
  totalPass += s.pass; totalFail += s.fail;
  console.log(s.name + ': ' + s.pass + ' passed, ' + s.fail + ' failed');
  s.fails.forEach(function(f){ console.log('  FAIL: ' + f); });
});
console.log('TOTAL: ' + totalPass + ' passed, ' + totalFail + ' failed');
process.exit(totalFail ? 1 : 0);
}

main().catch(function(e){
  console.error('HARNESS ERROR: ' + (e && e.stack || e));
  process.exit(2);
});

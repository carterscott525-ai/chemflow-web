// ChemFlow Web — Phase 51 harness (Node, no deps).
// Phase 51: ONE dose button. The separate "Cancel dose" button is
// gone; while a dose started from the customer detail page is
// running, the main dose button itself reads "Stop dose" and a
// tap on it performs the Phase 34 cancel (dose=cancel endpoint
// action, same scoping, same doseCancelFlight invalidation, same
// status messages). Extracts the dose functions verbatim from
// app.js and exercises them against a fake DOM, fake timers, a
// fake clock and a scripted device endpoint. Suites:
//   A. Idle label — unchanged, with and without known seconds
//   B. Toggle — arm/confirm start flow preserved; during the run
//      the main button reads "Stop dose", enabled and unarmed,
//      while the status line carries the countdown
//   C. Stop — tapping the main button mid-run issues dose=cancel
//      and restores the idle label (server ranSeconds, then the
//      client-elapsed fallback); a tap with no run never cancels
//   D. Failed stop — button becomes the stop control again and
//      the countdown keeps counting; a retry succeeds
//   E. not_running — server says nothing is on; back to idle
//   F. Natural completion — countdown ends, idle label restored
//   G. Legacy — no doseSeconds anywhere: no countdown, no stop
//      control, button exactly as before Phase 34
//   H. Static file checks — no btn-cd-dose-cancel anywhere in
//      app.js or index.html, sw.js at chemflow-v60, bulk-dose
//      panel untouched
// Run: TZ=America/Los_Angeles node harness-phase51.js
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
  'doseReasonText', 'doseCustomer', 'disarmDoseBtn', 'isInvalidLinkRes',
  'validDoseSeconds', 'doseSecsText', 'doseIdleLabel', 'noteDoseSeconds',
  'doseSecondsLeft', 'drawDoseCountdown', 'stopDoseCountdown', 'startDoseCountdown',
  'cancelDoseCustomer', 'doseBtnTapped', 'doseCancelTapped'];
var varNames = ['detailDoseFor', 'doseArmTimer', 'detailDoseSeconds', 'doseRunTimer',
  'doseRunFor', 'doseRunTotal', 'doseRunEndsAt', 'doseCancelFlight'];
var prelude =
  'var business = { device_endpoint: "https://device.example/exec" };\n' +
  'var notifyPairing = function(){}; // Phase 55: doseCustomer may call it on the invalid-link path (not exercised here)\n' +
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
// Starts a 300s dose for c (seconds known from live data) and
// leaves it counting down.
async function startRunningDose(c, cancelPayload){
  F.setDetailCustomer(c);
  F.setDetailDoseFor(c.id);
  F.noteDoseSeconds({ doseSeconds: 300 });
  fetchPlan = function(url){
    if(url.indexOf('dose=cancel') >= 0) return { payload: cancelPayload || { cancelled: true, ranSeconds: 105 } };
    if(url.indexOf('dose=1') >= 0) return { payload: { dosed: true } };
    return { payload: {} };
  };
  tapDoseTwice();
  await flush(); await flush();
}

async function main(){

/* ---------------- A. Idle label ------------------------------------ */
var A = suite('A. idle label');
resetAll();
A.eq('idle label without seconds', F.doseIdleLabel(), 'Dose chlorine now');
A.eq('button starts at the plain idle label', $('btn-cd-dose').textContent, 'Dose chlorine now');
F.noteDoseSeconds({ doseSeconds: 300 });
A.eq('idle label with seconds keeps the runs suffix', F.doseIdleLabel(), 'Dose chlorine now \u00b7 runs 300 seconds');
A.eq('idle button relabeled by noteDoseSeconds', $('btn-cd-dose').textContent, 'Dose chlorine now \u00b7 runs 300 seconds');

/* ---------------- B. Toggle to Stop dose --------------------------- */
var B = suite('B. toggle to Stop dose');
resetAll();
var cB = cust('cB', 'tokB');
F.setDetailCustomer(cB);
F.setDetailDoseFor('cB');
F.noteDoseSeconds({ doseSeconds: 300 });
F.doseBtnTapped();
B.eq('first tap still arms (two-tap start preserved)', $('btn-cd-dose').textContent, 'Tap again to dose for 300 seconds');
B.eq('button armed', $('btn-cd-dose').dataset.armed, '1');
B.check('an arming tap never issues dose=cancel',
  !fetchCalls.some(function(u){ return u.indexOf('dose=cancel') >= 0; }));
fireTimeouts();
B.eq('arm expiry restores the idle label', $('btn-cd-dose').textContent, 'Dose chlorine now \u00b7 runs 300 seconds');
fetchPlan = function(url){
  if(url.indexOf('dose=1') >= 0) return { payload: { dosed: true } };
  return { payload: {} };
};
tapDoseTwice();
B.eq('status while starting', $('cd-live-status').textContent, 'Starting dose\u2026');
await flush(); await flush();
B.check('start call hit dose=1', fetchCalls.some(function(u){ return u.indexOf('dose=1') >= 0; }));
B.eq('countdown opens at the full length in the status line', $('cd-live-status').textContent, 'Dosing\u2026 300 seconds');
B.eq('main button reads Stop dose during the run', $('btn-cd-dose').textContent, 'Stop dose');
B.check('main button is NOT disabled during the run', $('btn-cd-dose').disabled === false);
B.check('main button is not in the armed state during the run', $('btn-cd-dose').dataset.armed !== '1');
B.check('countdown belongs to the customer', F.getDoseRunFor() === cB);
B.eq('one countdown interval running', intervalCount(), 1);
F.noteDoseSeconds({ doseSeconds: 999 });
B.eq('a live-data refresh cannot overwrite the Stop dose label', $('btn-cd-dose').textContent, 'Stop dose');
nowMs += 60000; tickIntervals();
B.eq('countdown ticks down in the status line', $('cd-live-status').textContent, 'Dosing\u2026 240 seconds');
B.eq('button still reads Stop dose after ticks', $('btn-cd-dose').textContent, 'Stop dose');

/* ---------------- C. Stop via the main button ---------------------- */
var C = suite('C. stop via the main button');
// C1: server reports ranSeconds — that number wins.
resetAll();
var cC = cust('cC', 'tokC');
await startRunningDose(cC, { cancelled: true, ranSeconds: 105 });
nowMs += 100000; tickIntervals();
C.eq('mid-run status', $('cd-live-status').textContent, 'Dosing\u2026 200 seconds');
F.doseBtnTapped(); // the same button, now the stop control
C.eq('stopping status', $('cd-live-status').textContent, 'Cancelling dose\u2026');
C.check('button disabled while the stop call is in flight', $('btn-cd-dose').disabled === true);
await flush(); await flush();
C.check('stop call hit dose=cancel', fetchCalls.some(function(u){ return u.indexOf('dose=cancel') >= 0; }));
C.eq('stopped status uses the server ranSeconds', $('cd-live-status').textContent, 'Dose cancelled after 105 seconds.');
C.eq('idle label restored after stop', $('btn-cd-dose').textContent, 'Dose chlorine now \u00b7 runs 300 seconds');
C.check('button re-enabled after stop', $('btn-cd-dose').disabled === false);
C.eq('interval cleared after stop', intervalCount(), 0);
C.check('run forgotten after stop', F.getDoseRunFor() === null);
// C2: no ranSeconds from the server — client elapsed is used.
resetAll();
var cC2 = cust('cC2', 'tokC2');
await startRunningDose(cC2, { cancelled: true });
nowMs += 30000;
F.doseBtnTapped();
await flush(); await flush();
C.eq('stopped status falls back to client elapsed', $('cd-live-status').textContent, 'Dose cancelled after 30 seconds.');
C.eq('idle label restored after fallback stop', $('btn-cd-dose').textContent, 'Dose chlorine now \u00b7 runs 300 seconds');

/* ---------------- D. Failed stop ----------------------------------- */
var D = suite('D. failed stop');
resetAll();
var cD = cust('cD', 'tokD');
var cancelAttempts = 0;
F.setDetailCustomer(cD);
F.setDetailDoseFor('cD');
F.noteDoseSeconds({ doseSeconds: 300 });
fetchPlan = function(url){
  if(url.indexOf('dose=cancel') >= 0){
    cancelAttempts++;
    if(cancelAttempts === 1) return { payload: { cancelled: false, reason: 'error' } };
    return { payload: { cancelled: true, ranSeconds: 290 } };
  }
  if(url.indexOf('dose=1') >= 0) return { payload: { dosed: true } };
  return { payload: {} };
};
tapDoseTwice();
await flush(); await flush();
F.doseBtnTapped();
await flush(); await flush();
D.eq('failed stop explains plainly', $('cd-live-status').textContent, 'Dosing didn\u2019t start — try again.');
D.check('countdown still running after failed stop', F.getDoseRunFor() === cD && intervalCount() === 1);
D.eq('button reads Stop dose again after failed stop', $('btn-cd-dose').textContent, 'Stop dose');
D.check('button re-enabled after failed stop', $('btn-cd-dose').disabled === false);
nowMs += 10000; tickIntervals();
D.eq('countdown keeps counting after failed stop', $('cd-live-status').textContent, 'Dosing\u2026 290 seconds');
F.doseBtnTapped();
await flush(); await flush();
D.eq('retry stop succeeds', $('cd-live-status').textContent, 'Dose cancelled after 290 seconds.');
D.eq('idle label restored after retry', $('btn-cd-dose').textContent, 'Dose chlorine now \u00b7 runs 300 seconds');

/* ---------------- E. not_running ----------------------------------- */
var E = suite('E. not_running');
resetAll();
var cE = cust('cE', 'tokE');
await startRunningDose(cE, { cancelled: false, reason: 'not_running' });
F.doseBtnTapped();
await flush(); await flush();
E.eq('not_running status', $('cd-live-status').textContent, 'No dose is running for this pool right now.');
E.check('not_running stops the countdown', F.getDoseRunFor() === null && intervalCount() === 0);
E.check('not_running re-enables the dose button', $('btn-cd-dose').disabled === false);
E.eq('not_running restores the idle label', $('btn-cd-dose').textContent, 'Dose chlorine now \u00b7 runs 300 seconds');

/* ---------------- F. Natural completion ----------------------------- */
var Fs = suite('F. natural completion');
resetAll();
var cF = cust('cF', 'tokF');
await startRunningDose(cF);
nowMs += 299000; tickIntervals();
Fs.eq('one second left reads singular', $('cd-live-status').textContent, 'Dosing\u2026 1 second');
Fs.eq('button still Stop dose at one second left', $('btn-cd-dose').textContent, 'Stop dose');
nowMs += 1000; tickIntervals();
Fs.eq('countdown finishes', $('cd-live-status').textContent, 'Dose finished.');
Fs.eq('idle label restored after finish', $('btn-cd-dose').textContent, 'Dose chlorine now \u00b7 runs 300 seconds');
Fs.check('button enabled after finish', $('btn-cd-dose').disabled === false);
Fs.eq('interval cleared after finish', intervalCount(), 0);
Fs.check('run forgotten after finish', F.getDoseRunFor() === null);

/* ---------------- G. Legacy (no doseSeconds anywhere) -------------- */
var G = suite('G. legacy behavior without doseSeconds');
resetAll();
var cG = cust('cG', 'tokG');
F.setDetailCustomer(cG);
F.setDetailDoseFor('cG');
F.doseBtnTapped();
G.eq('legacy armed label', $('btn-cd-dose').textContent, 'Tap again to confirm dosing');
fetchPlan = function(url){
  if(url.indexOf('dose=1') >= 0) return { payload: { dosed: true } };
  return { payload: {} };
};
F.doseBtnTapped();
await flush(); await flush();
G.eq('legacy success status', $('cd-live-status').textContent, 'Dose started — running for this pool\u2019s standard time.');
G.eq('no countdown without seconds', intervalCount(), 0);
G.eq('no stop control without seconds: label stays idle', $('btn-cd-dose').textContent, 'Dose chlorine now');
G.check('dose button re-enabled (legacy)', $('btn-cd-dose').disabled === false);
G.check('no cancel issued in legacy mode',
  !fetchCalls.some(function(u){ return u.indexOf('dose=cancel') >= 0; }));

/* ---------------- H. Static file checks ---------------------------- */
var H = suite('H. static file checks');
var html = fs.readFileSync(__dirname + '/index.html', 'utf8');
var sw = fs.readFileSync(__dirname + '/sw.js', 'utf8');
H.check('app.js: no reference to btn-cd-dose-cancel', src.indexOf('btn-cd-dose-cancel') < 0);
H.check('index.html: no reference to btn-cd-dose-cancel', html.indexOf('btn-cd-dose-cancel') < 0);
H.check('index.html: cancelbtn class gone with its button', html.indexOf('cancelbtn') < 0);
H.check('index.html: dose button still uses the dosebtn class', /<button class="dosebtn" id="btn-cd-dose">/.test(html));
H.check('index.html: exactly one btn-cd-dose element', html.split('id="btn-cd-dose"').length - 1 === 1);
H.check('sw.js cache is chemflow-v60', sw.indexOf("chemflow-v60") >= 0);
H.check('sw.js cache no longer chemflow-v54', sw.indexOf("chemflow-v54") < 0);
H.check('app.js: Stop dose label wired', src.indexOf("'Stop dose'") >= 0);
H.check('app.js: dose=cancel action still wired', src.indexOf('&dose=cancel') >= 0);
H.check('app.js: exactly one dose=cancel call site', src.split("'&dose=cancel'").length - 1 === 1);
H.check('app.js: no btn-cd-dose-cancel listener remains', src.indexOf("btn-cd-dose-cancel').addEventListener") < 0);
// The Office bulk-dose panel must be untouched: its functions
// reference none of the detail-page machinery.
var bulkSrc = extractFn('doseSerial') + extractFn('renderDosePanel') + extractFn('doseSelectedCustomers');
H.check('bulk-dose panel uses no detail dose machinery',
  bulkSrc.indexOf('doseSeconds') < 0 && bulkSrc.indexOf('Countdown') < 0 && bulkSrc.indexOf('dose=cancel') < 0);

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

// ChemFlow Web — Phase 35 harness (Node, no deps).
// Extracts the pairing functions verbatim from app.js and exercises
// them against a fake DOM, an in-memory Supabase stub and a scripted
// device endpoint. Suites:
//   A. Units — pairVerdictText (every branch, exact wording) and
//      the deviceCodeVerdict → pairVerdictText composition (an
//      unknown code and another business's code produce the SAME
//      string — the Phase 28 anti-enumeration property)
//   B. Auto-check sequencing — pair success fires exactly one
//      fetchLive(refresh=1) check and renders the live line; a
//      failed/empty check leaves the pairing verdict intact; a
//      failed pairing fires no check; navigating away mid-check
//      (or just moving the detail page) blocks the stale write;
//      every failure path lands on its plain verdict, never on
//      raw database error text
//   C. Static file checks (Display card is the last Settings card,
//      helper copy, no .error.message left in the pairing paths,
//      sw.js cache)
// Run: TZ=America/Los_Angeles node harness-phase35.js
process.env.TZ = 'America/Los_Angeles';
var fs = require('fs');
var src = fs.readFileSync(__dirname + '/app.js', 'utf8');

/* ---------------- fake DOM ---------------------------------------- */
function makeEl(id){
  var el = { id: id, textContent: '', innerHTML: '', value: '', disabled: false, dataset: {}, style: {}, _classes: {} };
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

/* ---------------- in-memory Supabase stub ------------------------- */
// DB.fail['<table>:<op>'] = true makes that call return a raw
// Postgres-flavoured error, to prove none of it reaches the screen.
var DB = { devices: [], codes: [], fail: {} };
var idSeq = 0;
function dbRun(table, q){
  if(DB.fail[table + ':' + q.op]) return { data: null, error: { message: 'raw pg error 42P01 relation "secret" does not exist' } };
  var rows = table === 'devices' ? DB.devices : DB.codes;
  function matches(r){ return Object.keys(q.filters).every(function(k){ return r[k] === q.filters[k]; }); }
  if(q.op === 'insert'){
    var row = Object.assign({ id: 'row' + (++idSeq) }, q.payload);
    rows.push(row);
    return { data: row, error: null };
  }
  if(q.op === 'update'){
    rows.forEach(function(r){ if(matches(r)) Object.assign(r, q.payload); });
    return { data: null, error: null };
  }
  var out = rows.filter(matches);
  if(q.single) return { data: out[0] || null, error: null };
  return { data: out, error: null };
}
function qb(table){
  var q = { op: 'select', filters: {}, payload: null, single: null };
  var b = {
    select: function(){ return b; },
    insert: function(row){ q.op = 'insert'; q.payload = row; return b; },
    update: function(row){ q.op = 'update'; q.payload = row; return b; },
    eq: function(col, val){ q.filters[col] = val; return b; },
    maybeSingle: function(){ q.single = 'maybe'; return Promise.resolve(dbRun(table, q)); },
    single: function(){ q.single = 'one'; return Promise.resolve(dbRun(table, q)); },
    then: function(cb){ return Promise.resolve(dbRun(table, q)).then(cb); }
  };
  return b;
}
var sb = { from: function(t){ return qb(t); } };

/* ---------------- scripted endpoint -------------------------------- */
var fetchCalls = [];
var fetchPlan = function(){ return { payload: {} }; };
var deferredFetch = null;
function fetchWithTimeout(url, opts, ms){
  fetchCalls.push(url);
  var plan = fetchPlan(url);
  if(plan.defer) return new Promise(function(res){ deferredFetch = { resolve: res, url: url }; });
  if(plan.reject) return Promise.reject(plan.reject);
  return Promise.resolve({
    ok: plan.ok !== false,
    status: plan.ok === false ? 500 : 200,
    json: function(){ return Promise.resolve(plan.payload); }
  });
}
function flush(){ return new Promise(function(res){ setImmediate(res); }); }
async function settle(){ for(var i = 0; i < 14; i++) await flush(); }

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
var fnNames = ['showErr', 'showOk', 'liveWhen', 'liveFmt', 'fetchTimedOut', 'fetchLive',
  'deviceCodeVerdict', 'pairVerdictText', 'codeVerdictOutcome', 'claimDeviceCode',
  'pairDevice', 'finishPairDevice', 'unpairDevice', 'renderDetailDevices',
  'drawPairState', 'drawPairRefresh', 'startPairAutoCheck', 'notifyPairing',
  'doseSecondsFieldValue', 'isInvalidLinkRes'];
var varNames = ['detailDevices', 'pairCheckAfterDraw', 'pairRefreshFlight', 'pairAutoCheckFlight',
  'DOSE_SECONDS_DEFAULT'];
var prelude =
  'var business = { device_endpoint: "https://device.example/exec", name: "Genesis" };\n' +
  'var me = { id: "owner1", business_id: "biz1", role: "owner" };\n' +
  'var detailCustomer = null;\n';
var code = prelude +
  varNames.map(extractVar).join('\n') + '\n' +
  fnNames.map(extractFn).join('\n');
var api = new Function('$', 'sb', 'fetchWithTimeout', code + '\n' +
  'return { ' + fnNames.map(function(n){ return n + ': ' + n; }).join(', ') + ',\n' +
  '  setDetailCustomer: function(c){ detailCustomer = c; },\n' +
  '  setRole: function(r){ me.role = r; }\n' +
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

var EMPTY = 'Enter the code that came with the device.';
var NOT_OWNER = 'Only the business owner can add devices.';
var NOT_REGISTERED = 'That code isn\u2019t registered to your business. Check the code, or contact Genesis if you bought a device and the code was supposed to be added for you.';
var SAVE_FAILED = 'Couldn\u2019t add that device \u2014 check your connection and try again.';
var NO_READING = 'No reading yet \u2014 the probe hasn\u2019t reported. Make sure it\u2019s powered on and connected, then tap Refresh.';

function cust(id, name, token){ return { id: id, name: name, dashboard_token: token }; }
var custA = cust('custA', 'Alex Morgan', 'tokA');
var custB = cust('custB', 'Sam Lee', 'tokB');

function resetAll(){
  els = {};
  DB.devices = []; DB.codes = []; DB.fail = {};
  fetchCalls = []; deferredFetch = null;
  fetchPlan = function(){ return { payload: {} }; };
  F.setDetailCustomer(null);
  F.setRole('owner');
}
// Mirrors opening a customer's page: detail customer set, devices
// loaded, pairing state drawn.
async function openCustomer(c){
  F.setDetailCustomer(c);
  F.renderDetailDevices(c);
  await settle();
}

async function main(){

/* ---------------- A. Verdict units -------------------------------- */
var A = suite('A. verdict units');
A.eq('empty', F.pairVerdictText({ kind: 'empty' }), EMPTY);
A.eq('not-owner', F.pairVerdictText({ kind: 'not-owner' }), NOT_OWNER);
A.eq('not-registered', F.pairVerdictText({ kind: 'not-registered' }), NOT_REGISTERED);
A.eq('wrong-type', F.pairVerdictText({ kind: 'wrong-type', actualType: 'dispenser', requestedType: 'probe' }),
  'That code is for a dispenser, not a probe.');
A.eq('paired-elsewhere', F.pairVerdictText({ kind: 'paired-elsewhere' }),
  'That device is already paired to another customer. Unpair it there first.');
A.eq('already-added', F.pairVerdictText({ kind: 'already-added' }),
  'That device is already added to your business. Pair it from the customer\u2019s page.');
A.eq('added', F.pairVerdictText({ kind: 'added' }), 'Device added. Pair it from the customer\u2019s page.');
A.eq('paired', F.pairVerdictText({ kind: 'paired', type: 'probe', customerName: 'Alex Morgan' }),
  'Paired \u2014 probe added to Alex Morgan.');
A.eq('save-failed', F.pairVerdictText({ kind: 'save-failed' }), SAVE_FAILED);
A.eq('unpair-failed', F.pairVerdictText({ kind: 'unpair-failed' }),
  'Couldn\u2019t unpair that device \u2014 check your connection and try again.');
A.eq('unknown kind falls back to save-failed', F.pairVerdictText({ kind: 'whatever' }), SAVE_FAILED);
A.eq('null verdict falls back to save-failed', F.pairVerdictText(null), SAVE_FAILED);
// deviceCodeVerdict classification (Phase 28, unchanged).
A.eq('verdict: no row', F.deviceCodeVerdict(null, 'biz1', 'probe'), { ok: false, reason: 'unknown' });
A.eq('verdict: other business', F.deviceCodeVerdict({ business_id: 'biz2', device_type: 'probe' }, 'biz1', 'probe'),
  { ok: false, reason: 'other' });
A.eq('verdict: wrong type', F.deviceCodeVerdict({ business_id: 'biz1', device_type: 'dispenser' }, 'biz1', 'probe'),
  { ok: false, reason: 'type', actualType: 'dispenser' });
A.eq('verdict: ok', F.deviceCodeVerdict({ business_id: 'biz1', device_type: 'probe' }, 'biz1', 'probe'), { ok: true });
// The anti-enumeration property: unknown and other-business render
// the IDENTICAL string through the shared mapping.
var txtUnknown = F.pairVerdictText(F.codeVerdictOutcome(F.deviceCodeVerdict(null, 'biz1', 'probe'), 'probe'));
var txtOther = F.pairVerdictText(F.codeVerdictOutcome(
  F.deviceCodeVerdict({ business_id: 'biz2', device_type: 'probe' }, 'biz1', 'probe'), 'probe'));
A.eq('unknown code text', txtUnknown, NOT_REGISTERED);
A.eq('other-business code text is identical', txtOther, txtUnknown);
A.eq('wrong-type composes', F.pairVerdictText(F.codeVerdictOutcome(
  F.deviceCodeVerdict({ business_id: 'biz1', device_type: 'dispenser' }, 'biz1', 'probe'), 'probe')),
  'That code is for a dispenser, not a probe.');

/* ---------------- B. Auto-check sequencing ------------------------ */
var B = suite('B. auto-check sequencing');
var T = 1764900000000;

// B1: probe paired via sale code; the check fires once and the
// live line renders under the (persistent) pairing verdict.
resetAll();
DB.codes.push({ code: 'PROBE-1', business_id: 'biz1', device_type: 'probe' });
await openCustomer(custA);
$('cd-probe-id').value = 'PROBE-1';
fetchPlan = function(){ return { payload: { latest: { time: T, ph: 7.42, orp: 655 } } }; };
F.pairDevice('probe');
await settle();
B.eq('B1 verdict', $('cd-pair-ok').textContent, 'Paired \u2014 probe added to Alex Morgan.');
B.eq('B1 no error', $('cd-pair-err').textContent, '');
B.check('B1 device row paired to the customer', DB.devices.length === 1 && DB.devices[0].customer_id === 'custA');
B.eq('B1 exactly one live check fired', fetchCalls.length, 1);
B.check('B1 check used refresh=1', fetchCalls.length === 1 && fetchCalls[0].indexOf('refresh=1') >= 0);
B.eq('B1 live line', $('cd-pair-check-status').textContent,
  'Live \u00b7 ' + F.liveWhen(T) + ' \u2014 pH 7.42, ORP 655');
B.check('B1 check line visible', !$('cd-pair-check-status').classList.contains('hidden'));

// B2: the check fails outright — the pairing verdict stands and
// only the check line reports the no-reading outcome.
resetAll();
DB.codes.push({ code: 'PROBE-1', business_id: 'biz1', device_type: 'probe' });
await openCustomer(custA);
$('cd-probe-id').value = 'PROBE-1';
fetchPlan = function(){ return { reject: new Error('network down') }; };
F.pairDevice('probe');
await settle();
B.eq('B2 verdict intact after failed check', $('cd-pair-ok').textContent, 'Paired \u2014 probe added to Alex Morgan.');
B.eq('B2 check line is the no-reading line', $('cd-pair-check-status').textContent, NO_READING);
B.eq('B2 no error shown', $('cd-pair-err').textContent, '');

// B3: the endpoint answers but the probe has not reported yet.
resetAll();
DB.codes.push({ code: 'PROBE-1', business_id: 'biz1', device_type: 'probe' });
await openCustomer(custA);
$('cd-probe-id').value = 'PROBE-1';
fetchPlan = function(){ return { payload: {} }; };
F.pairDevice('probe');
await settle();
B.eq('B3 verdict intact', $('cd-pair-ok').textContent, 'Paired \u2014 probe added to Alex Morgan.');
B.eq('B3 check line is the no-reading line', $('cd-pair-check-status').textContent, NO_READING);

// B4: dispenser pairing runs the check too.
resetAll();
DB.codes.push({ code: 'DISP-1', business_id: 'biz1', device_type: 'dispenser' });
await openCustomer(custA);
$('cd-disp-id').value = 'DISP-1';
fetchPlan = function(){ return { payload: { latest: { time: T, ph: 7.2, orp: 700 } } }; };
F.pairDevice('dispenser');
await settle();
B.eq('B4 verdict', $('cd-pair-ok').textContent, 'Paired \u2014 dispenser added to Alex Morgan.');
B.eq('B4 exactly one live check fired', fetchCalls.length, 1);
B.eq('B4 live line', $('cd-pair-check-status').textContent,
  'Live \u00b7 ' + F.liveWhen(T) + ' \u2014 pH 7.20, ORP 700');

// B5: every pairing failure lands on its plain verdict and fires
// NO check.
// — unknown code
resetAll();
await openCustomer(custA);
$('cd-probe-id').value = 'NOPE';
F.pairDevice('probe');
await settle();
B.eq('B5 unknown code', $('cd-pair-err').textContent, NOT_REGISTERED);
B.eq('B5 unknown code: no check', fetchCalls.length, 0);
B.eq('B5 unknown code: no ok', $('cd-pair-ok').textContent, '');
// — another business's code: byte-identical message
resetAll();
DB.codes.push({ code: 'THEIRS', business_id: 'biz2', device_type: 'probe' });
await openCustomer(custA);
$('cd-probe-id').value = 'THEIRS';
F.pairDevice('probe');
await settle();
B.eq('B5 other-business code identical', $('cd-pair-err').textContent, NOT_REGISTERED);
B.eq('B5 other-business: no check', fetchCalls.length, 0);
B.check('B5 other-business: no device created', DB.devices.length === 0);
// — wrong-type sale code
resetAll();
DB.codes.push({ code: 'DISP-9', business_id: 'biz1', device_type: 'dispenser' });
await openCustomer(custA);
$('cd-probe-id').value = 'DISP-9';
F.pairDevice('probe');
await settle();
B.eq('B5 wrong-type code', $('cd-pair-err').textContent, 'That code is for a dispenser, not a probe.');
B.eq('B5 wrong-type: no check', fetchCalls.length, 0);
// — wrong type via the business registry row
resetAll();
DB.devices.push({ id: 'd8', business_id: 'biz1', device_id: 'DEV-8', device_type: 'dispenser', customer_id: null });
await openCustomer(custA);
$('cd-probe-id').value = 'DEV-8';
F.pairDevice('probe');
await settle();
B.eq('B5 wrong-type registry row', $('cd-pair-err').textContent, 'That code is for a dispenser, not a probe.');
B.eq('B5 wrong-type row: no check', fetchCalls.length, 0);
// — empty input
resetAll();
await openCustomer(custA);
$('cd-probe-id').value = '   ';
F.pairDevice('probe');
await settle();
B.eq('B5 empty input', $('cd-pair-err').textContent, EMPTY);
B.eq('B5 empty: no check', fetchCalls.length, 0);
// — already paired to another customer
resetAll();
DB.devices.push({ id: 'd9', business_id: 'biz1', device_id: 'DEV-9', device_type: 'probe', customer_id: 'custB' });
await openCustomer(custA);
$('cd-probe-id').value = 'DEV-9';
F.pairDevice('probe');
await settle();
B.eq('B5 paired elsewhere', $('cd-pair-err').textContent,
  'That device is already paired to another customer. Unpair it there first.');
B.eq('B5 paired elsewhere: no check', fetchCalls.length, 0);
B.check('B5 paired elsewhere: row untouched', DB.devices[0].customer_id === 'custB');
// — insert failure during redemption: plain save-failed, no raw text
resetAll();
DB.codes.push({ code: 'PROBE-1', business_id: 'biz1', device_type: 'probe' });
await openCustomer(custA);
DB.fail['devices:insert'] = true;
$('cd-probe-id').value = 'PROBE-1';
F.pairDevice('probe');
await settle();
B.eq('B5 insert failure', $('cd-pair-err').textContent, SAVE_FAILED);
B.check('B5 insert failure leaks no raw error', $('cd-pair-err').textContent.indexOf('raw pg error') < 0);
B.eq('B5 insert failure: no check', fetchCalls.length, 0);
// — update failure at the attach step
resetAll();
DB.devices.push({ id: 'd7', business_id: 'biz1', device_id: 'DEV-7', device_type: 'probe', customer_id: null });
await openCustomer(custA);
DB.fail['devices:update'] = true;
$('cd-probe-id').value = 'DEV-7';
F.pairDevice('probe');
await settle();
B.eq('B5 update failure', $('cd-pair-err').textContent, SAVE_FAILED);
B.eq('B5 update failure: no check', fetchCalls.length, 0);
// — registry lookup failure
resetAll();
await openCustomer(custA);
DB.fail['devices:select'] = true;
$('cd-probe-id').value = 'ANY';
F.pairDevice('probe');
await settle();
B.eq('B5 lookup failure', $('cd-pair-err').textContent, SAVE_FAILED);
B.eq('B5 lookup failure: no check', fetchCalls.length, 0);
// — a tech gains nothing
resetAll();
DB.codes.push({ code: 'PROBE-1', business_id: 'biz1', device_type: 'probe' });
await openCustomer(custA);
F.setRole('tech');
$('cd-probe-id').value = 'PROBE-1';
F.pairDevice('probe');
await settle();
B.eq('B5 tech refused', $('cd-pair-err').textContent, NOT_OWNER);
B.check('B5 tech: no device created', DB.devices.length === 0);
B.eq('B5 tech: no check', fetchCalls.length, 0);

// B6: navigation mid-check — the redraw clears the line and the
// in-flight check, resolving late, writes nothing.
resetAll();
DB.codes.push({ code: 'PROBE-2', business_id: 'biz1', device_type: 'probe' });
await openCustomer(custA);
$('cd-probe-id').value = 'PROBE-2';
fetchPlan = function(){ return { defer: true }; };
F.pairDevice('probe');
await settle();
B.eq('B6 verdict shown while checking', $('cd-pair-ok').textContent, 'Paired \u2014 probe added to Alex Morgan.');
B.eq('B6 check line shows Checking', $('cd-pair-check-status').textContent, 'Checking\u2026');
B.check('B6 one check in flight', fetchCalls.length === 1 && !!deferredFetch);
await openCustomer(custB);
B.eq('B6 redraw cleared the check line', $('cd-pair-check-status').textContent, '');
B.check('B6 check line hidden after redraw', $('cd-pair-check-status').classList.contains('hidden'));
deferredFetch.resolve({ ok: true, status: 200,
  json: function(){ return Promise.resolve({ latest: { time: T, ph: 7.1, orp: 600 } }); } });
await settle();
B.eq('B6 stale check wrote nothing', $('cd-pair-check-status').textContent, '');

// B7: the identity guard alone — detail page moved without a
// redraw; the late result still cannot write its live line.
resetAll();
DB.codes.push({ code: 'PROBE-3', business_id: 'biz1', device_type: 'probe' });
await openCustomer(custA);
$('cd-probe-id').value = 'PROBE-3';
fetchPlan = function(){ return { defer: true }; };
F.pairDevice('probe');
await settle();
F.setDetailCustomer(custB);
deferredFetch.resolve({ ok: true, status: 200,
  json: function(){ return Promise.resolve({ latest: { time: T, ph: 7.1, orp: 600 } }); } });
await settle();
B.eq('B7 stale check wrote no live line', $('cd-pair-check-status').textContent, 'Checking\u2026');

// B8: unpair still works and its confirmation survives the redraw.
resetAll();
DB.codes.push({ code: 'PROBE-1', business_id: 'biz1', device_type: 'probe' });
await openCustomer(custA);
$('cd-probe-id').value = 'PROBE-1';
fetchPlan = function(){ return { payload: { latest: { time: T, ph: 7.42, orp: 655 } } }; };
F.pairDevice('probe');
await settle();
F.unpairDevice('probe');
await settle();
B.eq('B8 unpair confirmation persists', $('cd-pair-ok').textContent, 'Unpaired.');
B.check('B8 device detached', DB.devices.length === 1 && DB.devices[0].customer_id === null);

// B9: claimDeviceCode direct (the Settings card shares it).
resetAll();
var resUnknown = await F.claimDeviceCode('GHOST', 'probe');
B.eq('B9 claim unknown code', resUnknown.error, NOT_REGISTERED);
DB.codes.push({ code: 'PROBE-5', business_id: 'biz1', device_type: 'probe' });
var resOk = await F.claimDeviceCode('PROBE-5', 'probe');
B.check('B9 claim ok returns the device', !!resOk.device && resOk.device.device_id === 'PROBE-5');

/* ---------------- C. Static file checks --------------------------- */
var C = suite('C. static file checks');
var html = fs.readFileSync(__dirname + '/index.html', 'utf8');
var sw = fs.readFileSync(__dirname + '/sw.js', 'utf8');
C.check('sw.js cache is chemflow-v54', sw.indexOf("chemflow-v54") >= 0);
// Change 1: the Display card is the LAST card in the Settings view.
var settingsIdx = html.indexOf('id="tab-settings"');
var aboutIdx = html.indexOf('<h3>About</h3>');
var displayIdx = html.indexOf('id="display-card"');
C.check('display card exists exactly once', html.split('id="display-card"').length - 1 === 1);
C.check('display card sits inside Settings', displayIdx > settingsIdx);
C.check('display card comes after About', displayIdx > aboutIdx && aboutIdx > settingsIdx);
var sectionEnd = html.indexOf('</section>', displayIdx);
var nextCard = html.indexOf('<div class="card', displayIdx + 20);
C.check('no card follows the display card in Settings', nextCard < 0 || nextCard > sectionEnd);
C.check('color-mode select intact', html.indexOf('id="display-color-mode"') >= 0 &&
  html.indexOf('<option value="colorblind">Colorblind-friendly</option>') >= 0);
// Change 2c: placement/labels/helper copy.
C.check('customer Devices helper copy present',
  html.indexOf('Enter the code that came with the device \u2014 it\u2019s on the box and in your sale paperwork. Adding a device here also adds it to your business.') >= 0);
C.check('probe input labelled Device code', html.indexOf('<label>Probe device code</label>') >= 0);
C.check('dispenser input labelled Device code', html.indexOf('<label>Dispenser device code</label>') >= 0);
C.check('auto-check status element present exactly once', html.split('id="cd-pair-check-status"').length - 1 === 1);
C.check('Settings helper copy aligned', html.indexOf('does everything in one step') >= 0 &&
  html.indexOf('before assigning it to a customer') >= 0);
C.check('Settings label is Device code', html.indexOf('<label>Device code</label>') >= 0);
C.check('old Settings two-step copy gone', html.indexOf('skip this step') < 0);
// Change 2b: no raw database error text anywhere on the pairing
// paths, and the shared verdict function is the one wording source.
var pairPaths = ['pairDevice', 'finishPairDevice', 'unpairDevice', 'claimDeviceCode', 'renderDetailDevices']
  .map(extractFn).join('\n');
var devAddStart = src.indexOf("$('btn-dev-add')");
var devAddSlice = src.slice(devAddStart, src.indexOf('/* ----------------', devAddStart));
C.check('no .error.message in the pairing paths',
  pairPaths.indexOf('.error.message') < 0 && devAddSlice.indexOf('.error.message') < 0);
C.check('no (e && e.message) fallback in the pairing paths',
  pairPaths.indexOf('e.message') < 0 && devAddSlice.indexOf('e.message') < 0);
C.check('deviceCodeError is gone', src.indexOf('deviceCodeError') < 0);
C.check('pairVerdictText defined exactly once', src.split('function pairVerdictText(').length - 1 === 1);
C.check('customer card renders through pairVerdictText', extractFn('pairDevice').indexOf('pairVerdictText') >= 0);
C.check('Settings card renders through pairVerdictText', devAddSlice.indexOf('pairVerdictText') >= 0);
// Change 2a: the auto check reuses fetchLive with refresh=1.
C.check('auto check reuses fetchLive(refresh=1)', extractFn('startPairAutoCheck').indexOf('fetchLive(c, true') >= 0);
C.check('manual pair-refresh button kept', html.indexOf('id="btn-cd-pair-refresh"') >= 0 &&
  src.indexOf("$('btn-cd-pair-refresh').addEventListener") >= 0);
// Hard rules: owner-only checks and the Phase 34 dose path intact.
C.check('pairDevice keeps the owner-only check', extractFn('pairDevice').indexOf("me.role !== 'owner'") >= 0);
C.check('Settings add keeps the owner-only check', devAddSlice.indexOf("me.role !== 'owner'") >= 0);
C.check('Phase 34 dose=cancel untouched', src.split("'&dose=cancel'").length - 1 === 1);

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

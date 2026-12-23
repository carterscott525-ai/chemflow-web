// ChemFlow Web — Phase 55 harness (Node, no deps).
// Phase 55: automated pairing sync. App side (v61):
//   A. Static — sw pin v61; Phase 55 pieces present exactly once;
//      resyncAllPairings wired into loadCustomersCache; the dose
//      path checks isInvalidLinkRes BEFORE the dosed branch and
//      re-sends notifyPairing; doseReasonText knows invalid_link.
//   B. Behavioral — isInvalidLinkRes against the real backend
//      error shape and near-misses; doseReasonText wording.
//   C. Edge Function source — pairing-sync/index.ts carries the
//      secret gate, the webhook payload handling (record /
//      old_record), the PostgREST reads, and builds the same
//      pairingSync URL shape as app.js notifyPairing.
// Run: TZ=America/Los_Angeles node harness-phase55.js
process.env.TZ = 'America/Los_Angeles';
var fs = require('fs');
var src = fs.readFileSync(__dirname + '/app.js', 'utf8');
var sw = fs.readFileSync(__dirname + '/sw.js', 'utf8');
var fn = fs.readFileSync(__dirname + '/functions/pairing-sync/index.ts', 'utf8');

function extractFn(name, from){
  var s = from || src;
  var i = s.indexOf('function ' + name + '(');
  if(i < 0) throw new Error('function not found: ' + name);
  var j = s.indexOf('{', i), depth = 0, k = j;
  for(; k < s.length; k++){
    if(s[k] === '{') depth++;
    else if(s[k] === '}'){ depth--; if(depth === 0) break; }
  }
  return s.slice(i, k + 1);
}
function count(hay, needle){ return hay.split(needle).length - 1; }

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

async function main(){

/* ---------------- A. Static -------------------------------------- */
var A = suite('A. static — Phase 55 app pieces');
A.check('sw cache is chemflow-v62', sw.indexOf("var CACHE = 'chemflow-v62';") >= 0);
A.eq('isInvalidLinkRes defined once', count(src, 'function isInvalidLinkRes('), 1);
A.eq('resyncAllPairings defined once', count(src, 'function resyncAllPairings('), 1);
A.eq('resyncAllPairings called from loadCustomersCache', count(src, 'resyncAllPairings();'), 1);
A.check('resync is owner-only', extractFn('resyncAllPairings').indexOf("me.role !== 'owner'") >= 0);
A.check('resync guards on endpoint', extractFn('resyncAllPairings').indexOf('business.device_endpoint') >= 0);
A.check('resync runs once per session', extractFn('resyncAllPairings').indexOf('pairingResyncDone = true') >= 0);
var doseCustomerSrc = extractFn('doseCustomer');
A.check('dose path checks invalid-link', doseCustomerSrc.indexOf('isInvalidLinkRes(res)') >= 0);
A.check('invalid-link dose re-sends pairing sync via the confirming repair helper',
  doseCustomerSrc.indexOf('repairPairingSync(c') >= 0);
A.check('invalid-link check precedes dosed branch',
  doseCustomerSrc.indexOf('isInvalidLinkRes(res)') < doseCustomerSrc.indexOf('res.dosed'));
A.check('dose returns invalid_link on a confirmed repair, sync_failed otherwise',
  doseCustomerSrc.indexOf("ok ? 'invalid_link' : 'sync_failed'") >= 0);
A.check('notifyPairing itself untouched (no Phase 55 edits inside)',
  extractFn('notifyPairing').indexOf('Phase 55') < 0);

/* ---------------- B. Behavioral ---------------------------------- */
var B = suite('B. behavioral — invalid-link detection + wording');
var isInvalidLinkRes, doseReasonText;
eval(extractFn('isInvalidLinkRes') + '\n;isInvalidLinkRes = isInvalidLinkRes;');
eval(extractFn('doseReasonText') + '\n;doseReasonText = doseReasonText;');
B.eq('real backend invalid-link error detected',
  isInvalidLinkRes({ error: 'This dashboard link is invalid or has been turned off. Please contact your pool service.' }), true);
B.eq('dosed response is not invalid-link', isInvalidLinkRes({ dosed: true, doseSeconds: 120 }), false);
B.eq('guard reason is not invalid-link', isInvalidLinkRes({ dosed: false, reason: 'probe_offline' }), false);
B.eq('null is not invalid-link', isInvalidLinkRes(null), false);
B.eq('error without invalid is not invalid-link', isInvalidLinkRes({ error: 'Something else failed' }), false);
B.eq('non-string error is not invalid-link', isInvalidLinkRes({ error: 42 }), false);
B.eq('invalid_link wording', doseReasonText('invalid_link'), 'Setup repaired — dose again.');
B.eq('sync_failed wording', doseReasonText('sync_failed'), 'Setup sync failed — check your connection, then dose again.');
B.eq('existing wording unchanged (no_dispenser)', doseReasonText('no_dispenser'), 'No dispenser is paired to this pool.');
B.eq('existing wording unchanged (default)', doseReasonText('whatever'), 'Dosing didn\u2019t start — try again.');

/* ---------------- C. Edge Function source ------------------------ */
var C = suite('C. pairing-sync Edge Function source');
C.check('secret gate present', fn.indexOf('PAIRING_SYNC_SECRET') >= 0 && fn.indexOf('x-pairing-secret') >= 0);
C.check('service role key from env', fn.indexOf('SUPABASE_SERVICE_ROLE_KEY') >= 0);
C.check('reads webhook record + old_record', fn.indexOf('payload.record') >= 0 && fn.indexOf('payload.old_record') >= 0);
C.check('unpair/delete fall back to old customer', fn.indexOf('rec.customer_id || old.customer_id') >= 0);
C.check('builds pairingSync action', fn.indexOf('action=pairingSync') >= 0);
C.check('sends slug + token + probe + dispenser',
  fn.indexOf('&slug=') >= 0 && fn.indexOf('&token=') >= 0 && fn.indexOf('&probe=') >= 0 && fn.indexOf('&dispenser=') >= 0);
C.check('doseSecs only when set (Phase 52 rule)', fn.indexOf('doseSecs=') >= 0 && fn.indexOf('ds != null') >= 0);
C.check('no endpoint → skip, not crash', fn.indexOf('no endpoint for business') >= 0);
C.check('audit: backend {ok:false} is a failure, not success', fn.indexOf('backend not ok') >= 0 && fn.indexOf('backend.ok !== true') >= 0);
C.check('audit: failed devices read aborts (no blank sync)', fn.indexOf('devices read failed') >= 0);
C.check('audit: PostgREST errors throw (retry), not silent skip', fn.indexOf('PostgREST ') >= 0 && fn.indexOf('throw new Error') >= 0);
C.check('audit: customer/business cross-check present', fn.indexOf('customer belongs to a different business') >= 0);
C.check('audit: backend fetch has a timeout', fn.indexOf('AbortSignal.timeout') >= 0);

/* ---------------- D. Audit fixes (Dec 23) ------------------------ */
var D = suite('D. audit fixes — static');
var notifySrc = extractFn('notifyPairing');
D.eq('repairPairingSync defined once', count(src, 'function repairPairingSync('), 1);
D.check('notifyPairing refuses a token-less customer (no partial sync)',
  notifySrc.indexOf('!c.dashboard_token') >= 0 && notifySrc.indexOf('Promise.resolve(false)') >= 0);
D.check('notifyPairing aborts on a registry read error (never sends blanks)',
  notifySrc.indexOf('if(r.error) return false;') >= 0);
D.check('notifyPairing maps only the explicit dispenser type',
  notifySrc.indexOf("else if(d.device_type === 'dispenser')") >= 0);
D.check('notifyPairing drops out-of-range dose lengths',
  notifySrc.indexOf('dsn >= 5 && dsn <= 3600') >= 0);
D.check('notifyPairing confirms from the backend body',
  notifySrc.indexOf('body && body.ok') >= 0);
D.check('resync retries after a transient devices-read error',
  extractFn('resyncAllPairings').indexOf('pairingResyncDone = false') >= 0);
D.check('renderDetailDevices guards against a stale page + read error',
  extractFn('renderDetailDevices').indexOf('if(detailCustomer !== c) return;') >= 0 &&
  extractFn('renderDetailDevices').indexOf('if(r.error)') >= 0);
D.check('finishPairDevice aborts when freeing the old device fails',
  extractFn('finishPairDevice').indexOf('clearRes && clearRes.error') >= 0);
D.check('pairDevice pins the customer the code was typed for',
  extractFn('pairDevice').indexOf('targetCustomer') >= 0 &&
  extractFn('finishPairDevice').indexOf('targetCustomer') >= 0);
D.check('unpairDevice syncs the pool that lost the device',
  extractFn('unpairDevice').indexOf('notifyPairing(c);') >= 0);
D.check('cancel path repairs an invalid link too',
  extractFn('cancelDoseCustomer').indexOf('isInvalidLinkRes(res)') >= 0 &&
  extractFn('cancelDoseCustomer').indexOf('repairPairingSync(c') >= 0);
var cancelTapSrc = extractFn('doseCancelTapped');
D.check('cancel tap resets a phantom run on invalid_link / sync_failed',
  cancelTapSrc.indexOf("res.reason === 'invalid_link'") >= 0 && cancelTapSrc.indexOf("res.reason === 'sync_failed'") >= 0);
D.check('cancel tap has stop-specific timeout wording',
  cancelTapSrc.indexOf('Stopping timed out') >= 0);
var autoCheckSrc = extractFn('startPairAutoCheck');
D.check('post-pair check names an invalid link as a setup state, not no-reading',
  autoCheckSrc.indexOf('isInvalidLinkRes(live)') >= 0 && autoCheckSrc.indexOf('know this pool yet') >= 0);
D.check('post-pair check can confirm a dispenser from the backend pool flag',
  autoCheckSrc.indexOf('live.pool.dispenser') >= 0);
var settingsUnpairAt = src.indexOf('[data-devunpair]');
var settingsUnpairSlice = settingsUnpairAt >= 0 ? src.slice(settingsUnpairAt, settingsUnpairAt + 1600) : '';
D.check('Settings unpair reports failure and syncs the backend',
  settingsUnpairSlice.indexOf("pairVerdictText({ kind: 'unpair-failed' })") >= 0 &&
  settingsUnpairSlice.indexOf('notifyPairing(owner)') >= 0);

/* ---------------- E. Audit fixes — notifyPairing behavior -------- */
var E = suite('E. audit fixes — notifyPairing confirmation behavior');
var auditState = { error: false, rows: [], backend: { ok: true }, fetchMode: 'ok' };
var auditUrls = [];
var auditSb = { from: function(){
  return { select: function(){ return { eq: function(){ return {
    then: function(cb){
      return Promise.resolve(cb({ data: auditState.rows, error: auditState.error ? { message: 'read failed' } : null }));
    }
  }; } }; } };
} };
var auditFetch = function(url){
  auditUrls.push(url);
  if(auditFetchMode() === 'reject') return Promise.reject(new Error('network down'));
  if(auditFetchMode() === 'http') return Promise.resolve({ ok: false, json: function(){ return Promise.resolve({ ok: false }); } });
  return Promise.resolve({ ok: true, json: function(){ return Promise.resolve(auditState.backend); } });
};
function auditFetchMode(){ return auditState.fetchMode; }
var auditCode = 'var business = { device_endpoint: "https://device.example/exec" };\n' +
  extractFn('notifyPairing') + '\n' + extractFn('isInvalidLinkRes') + '\n' + extractFn('repairPairingSync');
var NP = new Function('sb', 'fetch', auditCode +
  '\nreturn { notifyPairing: notifyPairing, repairPairingSync: repairPairingSync };')(auditSb, auditFetch);
function repairResult(cust){
  return new Promise(function(res){ NP.repairPairingSync(cust, res); });
}
var auditCust = { id: 'cx', slug: 'pool-cx', dashboard_token: 'tok', name: 'Pool', address: '1 Main St', dose_seconds: 300 };
auditState.rows = [{ device_id: 'disp1', device_type: 'dispenser' }, { device_id: 'mystery1', device_type: 'future-type' }];
auditUrls = [];
E.eq('backend ok:true confirms the sync', await NP.notifyPairing(auditCust), true);
E.check('sync URL carries the dispenser', auditUrls.length === 1 && auditUrls[0].indexOf('&dispenser=disp1') >= 0);
E.check('sync URL ignores an unknown device type', auditUrls.length === 1 && auditUrls[0].indexOf('mystery1') < 0);
E.check('sync URL carries doseSecs=300', auditUrls.length === 1 && auditUrls[0].indexOf('&doseSecs=300') >= 0);
auditState.backend = { ok: false, error: 'sheet locked' };
E.eq('backend ok:false does NOT confirm', await NP.notifyPairing(auditCust), false);
auditState.backend = { ok: true };
auditState.error = true; auditUrls = [];
E.eq('registry read error confirms nothing', await NP.notifyPairing(auditCust), false);
E.eq('registry read error sends nothing', auditUrls.length, 0);
auditState.error = false;
E.eq('missing token confirms nothing', await NP.notifyPairing({ id: 'cx', slug: 'pool-cx', name: 'Pool' }), false);
E.eq('missing token sends nothing', auditUrls.length, 0);
auditState.fetchMode = 'reject';
E.eq('endpoint fetch failure confirms nothing', await NP.notifyPairing(auditCust), false);
auditState.fetchMode = 'ok';
auditUrls = [];
E.eq('repair helper reports a confirmed repair', await repairResult(auditCust), true);
E.check('out-of-range dose length is not sent',
  await NP.notifyPairing(Object.assign({}, auditCust, { dose_seconds: 9999 })) === true &&
  auditUrls[auditUrls.length - 1].indexOf('doseSecs') < 0);

/* ---------------- Report ----------------------------------------- */
var fails = 0;
suites.forEach(function(s){
  console.log((s.fail ? 'FAIL ' : 'PASS ') + s.name + ' — ' + s.pass + ' passed, ' + s.fail + ' failed');
  s.fails.forEach(function(f){ console.log('   ✗ ' + f); });
  fails += s.fail;
});
console.log(fails ? '\nHARNESS FAILED: ' + fails + ' check(s)' : '\nALL HARNESS CHECKS PASSED');
process.exit(fails ? 1 : 0);
}
main().catch(function(e){ console.error(e); process.exit(1); });

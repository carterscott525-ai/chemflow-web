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
A.check('sw cache is chemflow-v61', sw.indexOf("var CACHE = 'chemflow-v61';") >= 0);
A.eq('isInvalidLinkRes defined once', count(src, 'function isInvalidLinkRes('), 1);
A.eq('resyncAllPairings defined once', count(src, 'function resyncAllPairings('), 1);
A.eq('resyncAllPairings called from loadCustomersCache', count(src, 'resyncAllPairings();'), 1);
A.check('resync is owner-only', extractFn('resyncAllPairings').indexOf("me.role !== 'owner'") >= 0);
A.check('resync guards on endpoint', extractFn('resyncAllPairings').indexOf('business.device_endpoint') >= 0);
A.check('resync runs once per session', extractFn('resyncAllPairings').indexOf('pairingResyncDone = true') >= 0);
var doseCustomerSrc = extractFn('doseCustomer');
A.check('dose path checks invalid-link', doseCustomerSrc.indexOf('isInvalidLinkRes(res)') >= 0);
A.check('invalid-link dose re-sends pairing sync', doseCustomerSrc.indexOf('notifyPairing(c)') >= 0);
A.check('invalid-link check precedes dosed branch',
  doseCustomerSrc.indexOf('isInvalidLinkRes(res)') < doseCustomerSrc.indexOf('res.dosed'));
A.check('dose returns invalid_link reason', doseCustomerSrc.indexOf("reason: 'invalid_link'") >= 0);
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

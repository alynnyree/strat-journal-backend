// The automatic broker-ledger update (owner, 30 Nov 2026: "Yes, keep the
// Schwab copy up to date automatically") is only automatic if the scheduled
// check actually calls it -- even when collecting trades has just failed --
// and its own failure must not escape the tick. Built on tick-calls-signin.js.
// This calls the real scheduled check with everything around it faked,
// rather than matching text in the source -- a comment moving used to be
// enough to break a test like that.
const Module = require('module');
const path = require('path');
const BACKEND = path.join(__dirname, '..');

let signInChecked = 0;
let syncRan = 0;
let ledgerAsked = 0, ledgerThrows = false;

const fakeRedis = {
  // A sign-in that exists on file, so collecting trades genuinely reaches
  // Schwab and genuinely fails -- the real shape of a lapsed sign-in,
  // rather than the server skipping the whole step as "never connected".
  get: async (k) => (String(k).includes('token')
    ? { refresh_token: 'r', access_token: 'a', expires_at: Date.now() + 600000,
        connected_at: new Date(Date.now() - 6 * 24 * 3600 * 1000).toISOString() }
    : null),
  set: async () => 'OK', del: async () => 1,
  lpush: async () => 1, lrange: async () => [], lrem: async () => 0,
  rpop: async () => null, ltrim: async () => 'OK',
};
class Redis { constructor() { return fakeRedis; } }
Redis.fromEnv = () => fakeRedis;

const origLoad = Module._load;
Module._load = function (request) {
  if (request === '@upstash/redis') return { Redis };
  if (request === './ledgerAuto') {
    return { maybeAutoImport: async () => { ledgerAsked++; if (ledgerThrows) throw new Error('ledger update exploded'); return { ran: false, why: 'test' }; } };
  }
  if (request === './signInWatch') {
    return { checkSignInAndNotify: async () => { signInChecked++; return { sent: null }; } };
  }
  if (request === './auth') {
    // Exactly what a lapsed sign-in does: everything to do with Schwab
    // fails at this one point, which is where getValidAccessToken lives.
    return {
      getValidAccessToken: async () => { syncRan++; throw new Error('unsupported_token_type'); },
      router: null,
    };
  }
  if (request === './schwabClient') {
    return {
      getOptionFills: async () => [], getUnderlyingPriceAt: async () => null,
      fetchCandles: async () => [], refreshAccessToken: async () => {},
    };
  }
  return origLoad.apply(this, arguments);
};

const { runScheduledTick } = require(path.join(BACKEND, 'cron.js'));

let pass = 0, fail = 0;
const check = (l, c) => { if (c) { pass++; console.log('PASS:', l); } else { fail++; console.log('FAIL:', l); } };

(async () => {
  await runScheduledTick();
  check('the scheduled check asks for the automatic ledger update', ledgerAsked === 1);
  check('even though collecting trades failed in the same tick', syncRan >= 1);
  ledgerThrows = true;
  let escaped = null;
  try { await runScheduledTick(); } catch (e) { escaped = e; }
  check('a failing ledger update does not escape the scheduled check', escaped === null && ledgerAsked === 2);
  check('and the sign-in reminder still ran in that tick', signInChecked === 2);
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.log('FAIL: crashed', e && e.stack); process.exit(1); });

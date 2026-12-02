// THE BROKER LEDGER, KEPT UP TO DATE AUTOMATICALLY.
//
// Owner, 30 Nov 2026: "Yes, keep the Schwab copy up to date automatically".
// This lifts Blocker 2's "no automatic recurring imports" for ADDING new
// fills only. Everything else about the ledger is unchanged: it stays
// append-only (brokerLedger.writeOne creates, never overwrites), every
// answer is archived first, and there is still no restore tool. This file
// only decides WHEN to call the existing import, and remembers how far the
// ledger is known to be complete.
//
// "Covered through" is the moment up to which the ledger holds every Schwab
// record: the start of the latest import that came back complete AND whose
// window reached back to the previous covered moment, so there is never a
// gap between them. The daily journal check judges nothing after it -- a
// trade newer than the ledger is "too new to check", never "not at Schwab".
//
// Its one key, ledgerAuto:state, is outside the ledger's own keys, so the
// ledger itself still holds nothing but Schwab's records and import logs.
const DAY = 86400000;
const STATE_KEY = 'ledgerAuto:state';
const SPACING_MS = 4 * 60 * 60 * 1000;   // at most every 4 hours
const MIN_DAYS = 45;                      // always re-asks the last 45 days

let redis = null;
function store() {
  if (redis) return redis;
  const { Redis } = require('@upstash/redis');
  redis = new Redis({ url: process.env.UPSTASH_REDIS_REST_URL, token: process.env.UPSTASH_REDIS_REST_TOKEN });
  return redis;
}
const asObject = v => (typeof v === 'string' ? JSON.parse(v) : v);
const why = e => String((e && e.message) || e).slice(0, 200);

async function readState(r) {
  return asObject(await r.get(STATE_KEY)) || null;
}

// The latest complete FULL-history import (the manual ones, by years),
// which is where coverage starts before the automatic one has ever run.
async function lastFullImport(r) {
  const { IMPORTS } = require('./brokerLedger');
  const list = (await r.lrange(IMPORTS, 0, 49) || []).map(asObject).filter(Boolean);
  const full = list.filter(s => s.status === 'complete' && !s.days && s.startedAt).sort((a, b) => (a.startedAt < b.startedAt ? 1 : -1));
  return full[0] || null;
}

// Where coverage stands, for anyone who asks. Read only.
async function coverage(options = {}) {
  const r = options.redis || store();
  const state = await readState(r);
  if (state && state.coveredThrough) return { coveredThrough: state.coveredThrough, basis: 'automatic', state };
  const full = await lastFullImport(r);
  return { coveredThrough: full ? full.startedAt : null, basis: full ? 'manual import ' + full.importId : 'none', state };
}

async function maybeAutoImport(options = {}) {
  const r = options.redis || store();
  const now = options.now || Date.now();
  const importFn = options.importFn || (o => require('./brokerLedger').importOnce(o));
  let state;
  try { state = await readState(r); }
  catch (e) { return { ran: false, why: 'could not read the automatic-update record: ' + why(e) }; }
  if (state && state.lastAttemptAt && now - Date.parse(state.lastAttemptAt) < SPACING_MS) {
    return { ran: false, why: 'ran less than 4 hours ago' };
  }
  const cov = await coverage({ redis: r });
  const prev = cov.coveredThrough ? Date.parse(cov.coveredThrough) : null;
  // Reach back to the last covered moment, plus two days, and never less
  // than 45 days: so a stretch where nothing ran (a suspended service, a
  // lapsed sign-in) is filled in by the next run, with no gap.
  const days = prev == null ? 3650 : Math.min(3650, Math.max(MIN_DAYS, Math.ceil((now - prev) / DAY) + 2));
  const next = Object.assign({}, state || {}, { lastAttemptAt: new Date(now).toISOString(), lastAttemptDays: days });
  // Written BEFORE the import, so a run killed part-way is not retried every
  // five minutes.
  try { await r.set(STATE_KEY, next); }
  catch (e) { return { ran: false, why: 'could not record the attempt, so it did not run: ' + why(e) }; }

  let summary;
  try { summary = await importFn({ days, trigger: 'automatic', now }); }
  catch (e) { summary = { status: 'failed', reason: 'The import itself failed: ' + why(e) }; }
  next.lastResult = {
    status: summary.status, reason: summary.reason || null, importId: summary.importId || null,
    startedAt: summary.startedAt || null, finishedAt: summary.finishedAt || null, days,
    inserted: summary.records ? summary.records.inserted : null,
    revisions: summary.records ? summary.records.revisions : null,
    windowsRefused: summary.windows ? summary.windows.refused : null,
  };
  const windowStart = now - days * DAY;
  const contiguous = prev == null ? days >= 3650 : windowStart <= prev;
  if (summary.status === 'complete' && summary.startedAt && contiguous) {
    next.coveredThrough = summary.startedAt;
    next.lastCompleteAt = summary.finishedAt || summary.startedAt;
  }
  try { await r.set(STATE_KEY, next); }
  catch (e) { return { ran: true, summary, why: 'ran, but the record of it could not be saved: ' + why(e) }; }
  return { ran: true, summary, state: next };
}

module.exports = { maybeAutoImport, coverage, readState, STATE_KEY, SPACING_MS, MIN_DAYS };

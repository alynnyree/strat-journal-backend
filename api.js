const express = require('express');
const { keyOk, requireAppKey } = require('./appKey');
const { wrap } = require('./asyncRoute');
const axios = require('axios');
const { getValidAccessToken } = require('./auth');
const { getTokens, setLastCheck } = require('./tokenStore');
const tradeStore = require('./tradeStore');
const Q = require('./queueOps');
const alpaca = require('./alpacaClient');
const { runBackfill, runSyncCheck, resetSyncState, jobRunning } = require('./cron');
const { getFtfcForTrade, getUnderlyingPriceAt } = require('./ftfcCheck');
const { getReplayCandles } = require('./replayData');
const stopRule = require('./stopRule');
const aiClient = require('./aiClient');
const { runTestTrade } = require('./testTrade');
const { runReplayCheck } = require('./replayCheck');

const router = express.Router();
// Every route in this file needs the app key (see appKey.js). Checked
// here once, first, so a route added later cannot forget it.
router.use(requireAppKey);

// Schwab Trader API base, per developer.schwab.com. Verify exact paths
// (they're versioned and have changed before) against current docs.
const TRADER_BASE = 'https://api.schwabapi.com/trader/v1';

async function schwabGet(pathname, accessToken, params = {}) {
  const resp = await axios.get(`${TRADER_BASE}${pathname}`, {
    headers: { Authorization: `Bearer ${accessToken}` },
    params,
  });
  return resp.data;
}

// Returns the account's current open positions.
router.get('/positions', wrap(async (req, res) => {
  try {
    const token = await getValidAccessToken();
    const accountsHash = await schwabGet('/accounts/accountNumbers', token);
    const accountNumber = accountsHash?.[0]?.hashValue;
    if (!accountNumber) return res.json({ positions: [] });

    const data = await schwabGet(`/accounts/${accountNumber}`, token, { fields: 'positions' });
    res.json({ positions: data?.securitiesAccount?.positions || [] });
  } catch (err) {
    console.error('positions error:', err.response?.data || err.message);
    res.status(500).json({ error: 'Failed to fetch positions' });
  }
}));

// Closed trades the cron job has already matched (open+close paired) and
// which are waiting for you to tag with Strat setup / FTFC / stop / shots.
// This is what makes sync feel automatic: by the time you open the app,
// the background job has already done the matching — you're just tagging.
//
// TWO OPTIONS ON THIS, BOTH ABOUT HIS DATA ALLOWANCE. The phone asks this
// every thirty seconds the app is open, and the answer used to carry EVERY
// waiting trade WITH its chart bars -- measured at 8KB a trade, 161KB for
// twenty, 2.5MB for three hundred. His hosting was suspended for going over
// its free 5GB (2026-09-09) and this is the heaviest thing it serves.
//
//   ?slim=1  leaves the chart bars OUT and says whether there are any, so
//            the phone can ask for them one trade at a time and only for
//            the trades it is actually going to keep. During a re-import
//            nearly every trade is already on file and its bars were
//            downloaded and thrown away.
//   ?limit=N hands back the first N only, so no single answer is enormous.
//            `waiting` says how many there are in total, so the caller
//            knows to come back rather than concluding it has them all.
//
// Both are optional and both default to the old behaviour, because an app
// that has not been updated yet must keep working exactly as before.
router.get('/trades/pending', wrap(async (req, res) => {
  const state = await tradeStore.getState();
  const all = state.pending || [];
  const slim = String(req.query.slim || '') === '1';
  const limit = parseInt(req.query.limit, 10);
  let out = Number.isFinite(limit) && limit > 0 ? all.slice(0, limit) : all;
  // The key STAYS PRESENT and null, never dropped. A shape that changes
  // between answers is how Bar Replay silently had no chart at all for
  // weeks -- one caller read `.candles` off something that did not have it.
  if (slim) out = out.map(t => Object.assign({}, t, {
    replayData: null,
    replayWaiting: !!(t.replayData && (t.replayData.candles || []).length),
  }));
  // Generation 2 (queue plan 4.1, 5.7, 5.9.3): each entry carries its qid;
  // removalEnabled and the reset counters are ADDED fields, which an older
  // app ignores. Staged trades (pendingStaged) are never in this answer.
  res.json({ pending: out, waiting: all.length, removalEnabled: state.removalEnabled === true,
    resetCounter: Q.resetCounterOf(state), prunedResetThrough: Q.prunedResetThroughOf(state) });
}));

// The chart bars for ONE waiting trade, asked for only when the phone has
// decided to keep them. Answers with a reason rather than an empty hand:
// "there are none for this trade" and "that trade is gone from the queue"
// are different faults and must not share one answer.
router.get('/trades/pending/:id/replay', wrap(async (req, res) => {
  const state = await tradeStore.getState();
  const t = (state.pending || []).find(p => String(p.id) === String(req.params.id));
  if (!t) {
    return res.status(404).json({
      id: req.params.id, replayData: null,
      reason: 'That trade is no longer waiting to be collected.',
    });
  }
  const bars = t.replayData && (t.replayData.candles || []).length ? t.replayData : null;
  res.json({
    id: t.id, replayData: bars,
    reason: bars ? null : 'No chart bars were saved for this trade.',
  });
}));

// Call once the trade has been tagged and saved into the app's own
// journal (localStorage), so the backend stops surfacing it again.
//
// M-1: an app from this version names the fill pair it handled
// (?fills=open,close). Only entries with that id AND that pair are removed.
// One with the same id and a DIFFERENT pair is kept, and the answer is 409
// naming it, so the app can record the collision. Without "fills" (an app
// from before this change) it behaves exactly as before.
//
// Generation 2 (queue plan 4.2, 4.3): with ?qid=Q as well, ONLY the one
// entry with that qid is removed, and only if its id and fill pair are the
// ones named. Without a qid, both older forms behave exactly as before.
// Every removal is ONE change under THE COMMIT; one that could not be saved
// says why and removes nothing.
const SAVED = ['committed', 'unchanged', 'recovered'];
function removalNotSaved(res, out) {
  if (out.status === 'outcome-unknown') return res.status(503).json({ removed: 0, reason: 'outcome-unknown' });
  return res.status(503).json({ removed: 0, reason: out.status === 'busy' ? 'busy' : out.status });
}
router.delete('/trades/pending/:id', wrap(async (req, res) => {
  const qid = req.query.qid;
  if (qid !== undefined) {
    if (!Q.isQid(String(qid))) return res.status(400).json({ removed: 0, reason: 'bad-qid' });
    if (req.query.fills === undefined) return res.status(400).json({ removed: 0, reason: 'qid-without-fills' });
  }
  if (req.query.fills === undefined) {
    const out = await tradeStore.protect('legacy-removal', Q.legacyRemovalById, { payload: { id: req.params.id } });
    if (!SAVED.includes(out.status)) return removalNotSaved(res, out);
    return res.json({ ok: true });
  }
  const pair = String(req.query.fills).split(',');
  if (pair.length !== 2 || pair.some(f => !f)) {
    return res.status(400).json({ error: 'The trade to remove must name exactly two broker fills (open,close).', removed: 0 });
  }
  if (qid !== undefined) {
    const out = await tradeStore.protect('qid-removal', Q.qidRemoval, { payload: { id: req.params.id, pair, qid: String(qid) } });
    if (!SAVED.includes(out.status)) return removalNotSaved(res, out);
    const r = out.result;
    if (r.reason === 'removed') return res.json({ ok: true, removed: 1, reason: 'removed', qid: r.removedQid });
    if (r.reason === 'not-found') return res.json({ ok: true, removed: 0, reason: 'not-found' });
    return res.status(409).json(Object.assign({ removed: 0 }, r.reason === 'qid-mismatch'
      ? { reason: 'qid-mismatch', mismatch: r.mismatch } : { reason: 'other-qids', queuedQids: r.queuedQids }));
  }
  const out = await tradeStore.protect('legacy-removal', Q.legacyRemovalByPair, { payload: { id: req.params.id, pair } });
  if (!SAVED.includes(out.status)) return removalNotSaved(res, out);
  const removed = out.result ? out.result.removed : 0;
  const kept = (out.out && out.out.kept) || [];
  if (kept.length) {
    return res.status(409).json({
      error: 'Another trade with the same id but different broker fills is waiting; it was kept.',
      removed, queuedPairs: kept.slice(0, 10),
    });
  }
  res.json({ ok: true, removed });
}));

// One-time historical pull. daysBack defaults to ~90 days; Schwab's own
// transaction history window may be shorter — whatever's available comes back.
//
// This responds immediately once the backfill has STARTED rather than
// waiting for it to fully finish — with a lot of matched trades, each one
// needs ~15+ sequential Schwab API calls (FTFC across 13 timeframes,
// underlying price, replay candles), which easily takes minutes. Making
// the phone hold a request open that long reliably times out (shows as a
// generic "Load failed" client-side) even though the backend is still
// working correctly. The backfill keeps running after this responds;
// check /trades/pending (or tap "Check for New Trades") a bit later to
// see the results land.
router.post('/trades/backfill', wrap(async (req, res) => {
  // Defaulted to 90, which silently truncated the owner's history to the
  // last three months while he had been trading all year. A year now, and
  // capped at three so a typo cannot ask Schwab for a decade.
  const requested = parseInt(req.body?.daysBack, 10);
  const daysBack = Number.isFinite(requested) ? Math.max(1, Math.min(1095, requested)) : 365;
  // Only one history import at a time (audit Step B). A second request while
  // one is running says so instead of claiming to have started another.
  const alreadyRunning = jobRunning() === 'backfill';
  res.json({ started: !alreadyRunning, alreadyRunning, daysBack });
  if (alreadyRunning) return;
  runBackfill(daysBack)
    .then(newPending => console.log(`Background backfill complete: ${newPending.length} trade(s) imported.`))
    .catch(err => console.error('Background backfill failed:', err.response?.data || err.message));
}));

// What the historical import is doing right now. The app polls this so it
// can report the truth -- "still fetching", "found 148 trades, working out
// the details", "Schwab only served data back to 2 March" -- instead of
// waiting a few seconds and declaring there was nothing to find.
router.get('/trades/backfill/status', wrap(async (req, res) => {
  try {
    const state = await tradeStore.getState();
    res.json({ backfill: state.lastBackfill || null });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}));

// The exception ledger (audit H-2): every broker fill the matcher could not
// pair, read-only. Behind the app key like every route here. Shown on the
// phone as one line behind Details, never on his screen.
// `openLegs` is the count of purchases the service is holding, and how many
// carry no account reference -- read before M-1 is deployed (M-1 plan v4).
//
// BOUNDED (auditor item 6): it takes no input, sends at most EXCEPTIONS_SHOWN
// records (newest first) with the counts taken over all of them, and sends
// only the named fields of each, strings cut to a fixed length -- whatever
// is stored, the answer cannot grow without limit or carry anything else.
// A stored value of the wrong shape is counted as `malformed`, never thrown.
const EXCEPTIONS_SHOWN = 100;
const EXCEPTION_FIELDS = ['kind', 'key', 'fillId', 'identityUncertain', 'occ', 'ticker', 'date', 'time',
  'timestamp', 'price', 'contractsUnmatched', 'contractsInSale', 'contractsRemaining', 'contractsOpened',
  'feeCents', 'reason', 'status', 'firstSeenAt', 'firstSeenBy', 'resolvedAt', 'conflicted', 'observationsNotKept',
  // M-1 kinds
  'id', 'lastSeenAt', 'detections', 'contracts', 'entryDate', 'exitDate'];
const cut = v => (typeof v === 'string' && v.length > 200 ? v.slice(0, 200) + '...' : v);
function exceptionForPhone(e) {
  const out = {};
  for (const f of EXCEPTION_FIELDS) if (e[f] !== undefined && (e[f] === null || typeof e[f] !== 'object')) out[f] = cut(e[f]);
  if (Array.isArray(e.observations)) out.observations = e.observations.length;
  if (Array.isArray(e.detectedBy)) out.detectedBy = e.detectedBy.slice(0, 5).map(x => String(x).slice(0, 20)).join(',');
  if (Array.isArray(e.pairs)) out.pairs = e.pairs.length;
  if (e.resolution && typeof e.resolution === 'object') out.resolvedBy = cut(String(e.resolution.by || ''));
  return out;
}
router.get('/trades/exceptions', wrap(async (req, res) => {
  const state = await tradeStore.getState();
  const stored = state.exceptions;
  const containerOk = stored == null || (typeof stored === 'object' && !Array.isArray(stored));
  const all = containerOk ? Object.values(stored || {}) : [];
  const good = all.filter(e => e && typeof e === 'object' && !Array.isArray(e));
  const list = good
    .sort((a, b) => (Number(b.timestamp) || 0) - (Number(a.timestamp) || 0)
      || (String(a.key) < String(b.key) ? -1 : String(a.key) > String(b.key) ? 1 : 0));
  // A fixed set of labels, so stored values can never add keys to the answer.
  const byKind = { 'close-without-open': 0, 'open-retired': 0, 'account-mismatch': 0, 'account-unknown': 0,
    'pair-unidentified': 0, 'id-collision': 0, other: 0 };
  for (const e of list) { const k = Object.prototype.hasOwnProperty.call(byKind, e.kind) && e.kind !== 'other' ? e.kind : 'other'; byKind[k]++; }
  const legs = Array.isArray(state.openLegs) ? state.openLegs : [];
  res.json({
    exceptions: list.slice(0, EXCEPTIONS_SHOWN).map(exceptionForPhone),
    counts: {
      total: list.length,
      shown: Math.min(list.length, EXCEPTIONS_SHOWN),
      open: list.filter(e => e.status === 'open').length,
      resolved: list.filter(e => e.status === 'resolved').length,
      conflicted: list.filter(e => e.conflicted === true).length,
      malformed: containerOk ? all.length - good.length : 'the whole record',
      byKind,
    },
    openLegs: { held: legs.length, withoutAccountRef: legs.filter(l => !(l && l.accountRef)).length },
  });
}));

// Manual trigger for an immediate check, same logic the cron job runs
// on its own every few minutes.
router.post('/trades/sync-now', wrap(async (req, res) => {
  try {
    await runSyncCheck();
    const state = await tradeStore.getState();
    res.json({ pending: state.pending || [] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}));

// Auto-checks Full Time Frame Continuity for one ticker at one trade's
// entry time, using Schwab's own candle data. Returns bull/bear per
// timeframe (or leaves a timeframe out if Schwab has no data that far back).
router.post('/ftfc/check', wrap(async (req, res) => {
  try {
    const { ticker, entryTimestamp } = req.body || {};
    if (!ticker || !entryTimestamp) {
      return res.status(400).json({ error: 'ticker and entryTimestamp are required' });
    }
    const token = await getValidAccessToken();
    const result = await getFtfcForTrade(token, ticker, entryTimestamp);
    res.json({ ftfc: result.timeframes, confirmed: result.confirmed, runLength: result.runLength, direction: result.direction });
  } catch (err) {
    console.error('ftfc check error:', err.response?.data || err.message);
    res.status(500).json({ error: 'FTFC check failed' });
  }
}));

// Wipes the entire pending queue AND the memory of which Schwab
// transactions have already been processed — use this before re-running
// backfill after a matching-logic fix, so every trade gets freshly
// re-matched instead of keeping old (possibly wrong) results around.
// This does NOT touch your saved Journal (that's local to the app).
//
// Generation 2 (queue plan 5.9.3). The app sends requestId (32 lower-case
// hex) and base (the resetCounter it read just before). The SAME request sent
// again cannot reset twice (S-R2). It never waits behind a running job
// (S-R3). Each answer means exactly one thing (S-R4): 200 only for a reset
// this service CONFIRMED; applied: false only when it is certain nothing was
// reset; applied: "unknown" when it cannot know. A request without requestId
// (every app before the 5.9 app change) is accepted the same way, with an id
// made here (S-R7).
const HEX32 = /^[0-9a-f]{32}$/;
const isBase = b => /^\d+$/.test(String(b)) && Number.isSafeInteger(Number(b));
router.post('/trades/reset', wrap(async (req, res) => {
  const body = req.body || {};
  const requestId = body.requestId !== undefined ? body.requestId : req.query.requestId;
  const base = body.base !== undefined ? body.base : req.query.base;
  const legacy = requestId === undefined && base === undefined;
  if (!legacy) {
    if (typeof requestId !== 'string' || !HEX32.test(requestId)) return res.status(400).json({ applied: false, reason: 'bad-request-id' });
    if (!isBase(base)) return res.status(400).json({ applied: false, reason: 'bad-base' });
  }
  let out;
  try { out = await resetSyncState({ requestId: legacy ? undefined : requestId }); }
  catch (err) {
    // Nothing above throws by design; if something does, the reset may or
    // may not have landed, and that is what is said.
    console.error('reset error:', err.message);
    return res.status(503).json({ applied: 'unknown', reason: 'outcome-unknown' });
  }
  const id = out.record ? out.record.opId : (legacy ? null : requestId);
  if (out.status === 'job-running') return res.status(409).json({ applied: false, reason: 'busy', busyWith: out.busyWith });
  if (out.status === 'committed') return res.json({ applied: true, status: 'applied', requestId: id });
  if (out.status === 'recovered') {
    if (out.record.kind === 'reset-cancel') return res.status(409).json({ applied: false, reason: 'cancelled', requestId: id });
    return res.json({ applied: true, status: 'recovered', requestId: id });
  }
  if (out.status === 'outcome-unknown') return res.status(503).json({ applied: 'unknown', reason: 'outcome-unknown' });
  // busy (5.6), fenced, not-ready, state-invalid, could-not-read, too-large:
  // each refused before anything was written.
  return res.status(503).json({ applied: false, reason: out.status });
}));

// THE PRESERVED-STATE REPORT (queue plan 5.8.6 (3), Q-T11 (d)): read-only,
// behind the app key, written to be sent to the auditor, never shown on the
// owner's screen. It reads the live record and fence each time.
router.get('/queue/status', wrap(async (req, res) => {
  res.json(await tradeStore.preservedStateReport());
}));

// 5.9.3 (S-R6): the counters the app reads as `base` before sending a reset.
// Declared before the :requestId route so "state" is never taken for an id.
router.get('/trades/reset/state', wrap(async (req, res) => {
  const state = await tradeStore.getState();
  res.json({ resetCounter: Q.resetCounterOf(state), prunedResetThrough: Q.prunedResetThroughOf(state) });
}));

// 5.9.3 (S-R6) STATUS, read-only: "applied", "cancelled", "not-yet" (it has
// not been applied so far) or "unknown". Read inside a script with its
// fingerprint checked (THE RESOLUTION READ); a stale read can only make the
// answer late or "unknown", never a wrong final one (Amendment A2).
router.get('/trades/reset/:requestId', wrap(async (req, res) => {
  const requestId = req.params.requestId;
  if (!HEX32.test(String(requestId))) return res.status(400).json({ status: 'bad-request', reason: 'bad-request-id' });
  if (!isBase(req.query.base)) return res.status(400).json({ status: 'bad-request', reason: 'bad-base' });
  let read;
  try { read = await tradeStore.readDocument(); }
  catch (err) { return res.json({ status: 'unknown', why: 'the record could not be read' }); }
  res.json(Q.resetStatus(read, requestId, Number(req.query.base), Date.now()));
}));

// 5.9.3 (S-R6) CANCEL: a protected change (kind "reset-cancel") whose id IS
// the requestId. If the reset (or an earlier cancel) is recorded, nothing
// changes and that record is the answer; otherwise a tombstone is written,
// and any late copy of the reset finds it and does nothing. Only "applied"
// and "cancelled" are final; anything else leaves the question open.
router.post('/trades/reset/:requestId/cancel', wrap(async (req, res) => {
  const requestId = req.params.requestId;
  if (!HEX32.test(String(requestId))) return res.status(400).json({ status: 'bad-request', reason: 'bad-request-id' });
  const out = await tradeStore.protect('reset-cancel', Q.resetCancelUpdate, { opId: requestId, acceptKinds: ['reset', 'reset-cancel'] });
  if (out.status === 'committed') return res.json({ status: 'cancelled', final: true });
  if (out.status === 'recovered') return res.json({ status: out.record.kind === 'reset' ? 'applied' : 'cancelled', final: true });
  if (out.status === 'outcome-unknown') return res.status(503).json({ status: 'outcome-unknown', final: false });
  return res.status(503).json({ status: out.status, final: false });
}));

// Lets a manually-entered trade (typed into the New Trade form, not pulled
// from Schwab auto-sync) get the same underlying price + replay data that
// auto-synced trades get automatically. Only works within Schwab's normal
// minute-data retention window (~30-35 days) — same limit as everywhere
// else this data comes from.
router.post('/trade-data/enrich', wrap(async (req, res) => {
  try {
    const { ticker, entryTimestamp, exitTimestamp } = req.body || {};
    if (!ticker || !entryTimestamp) {
      return res.status(400).json({ error: 'ticker and entryTimestamp are required' });
    }
    const token = await getValidAccessToken();
    const [undEntry, undExit, built] = await Promise.all([
      getUnderlyingPriceAt(token, ticker, entryTimestamp),
      exitTimestamp ? getUnderlyingPriceAt(token, ticker, exitTimestamp) : Promise.resolve(null),
      getReplayCandles(token, ticker, entryTimestamp, exitTimestamp),
    ]);
    // Same rule as the automatic import: the bars only when there are
    // some, and the reason alongside when there are not.
    res.json({
      undEntry, undExit,
      replayData: built.candles.length ? built : null,
      replayNote: built.candles.length ? null : (built.reason || null),
    });
  } catch (err) {
    console.error('trade-data enrich error:', err.response?.data || err.message);
    res.status(500).json({ error: 'Enrichment failed' });
  }
}));

// ---- Stop rule ------------------------------------------------------
// The trader's own stop rule, so the app can show it, change it, and try
// it against a single trade without waiting for the next sync.

// Alpaca keys, typed into the app rather than added to the server by
// hand. Guarded by the same App Key as the other routes that matter.
// The secret is never sent back — only whether one is on file and the
// last four characters of the key, which is enough to recognise it
// without being enough to use it.
// A rehearsed trade, run through the whole machine: the matcher, the
// stock price at both ends, the thirteen timeframes, the replay candles,
// the AI reading the setup, and the stop rule. Each step reports for
// itself, so a failure names which part failed rather than the whole
// thing going quiet.
//
// It writes NOTHING. No trade store, no pending list, no
// lastProcessedIds. The finished trade comes back in the answer marked as
// a rehearsal and the app keeps it well away from his journal.
router.post('/test-trade', wrap(async (req, res) => {
  if (!keyOk(req)) {
    return res.status(403).send('Forbidden');
  }
  // Required here rather than at the top: cron.js requires this file's
  // siblings, and pulling the enrichment steps in at load time would make
  // the requires circular.
  const cron = require('./cron');
  // What he chose on screen: the day, the time, how long it ran, which
  // way, and which ticker. All optional -- with none of them it rehearses
  // the most recent trading day, exactly as before.
  const choices = {
    date: req.body && req.body.date, time: req.body && req.body.time,
    holdMinutes: req.body && req.body.holdMinutes,
    dir: req.body && req.body.dir, ticker: req.body && req.body.ticker,
  };
  const result = await runTestTrade({
    getUnderlyingPriceAt,
    enrichWithUnderlyingPrices: cron.enrichWithUnderlyingPrices,
    enrichWithFtfc: cron.enrichWithFtfc,
    enrichWithReplayData: cron.enrichWithReplayData,
    enrichWithStopRule: cron.enrichWithStopRule,
    // Split in two for the rehearsal: one tells "could not reach the AI"
    // apart from "reached it, no setup at this minute", the other writes
    // the same fields the live sync writes.
    classifyForTest: aiClient.classifyForTest,
    applyClassification: cron.applyClassificationToTrade,
    // Sources the rehearsal from a real, detected setup in recent candles.
    findRecentSetup: require('./backtest').findRecentSetup,
  }, choices);
  res.json(result);
}));

// A BLIND REPLAY of one of his real trades. The app sends only the bare
// facts Schwab itself provides; everything else is worked out here from
// scratch and handed back for the app to mark against what it has on
// file. Nothing is stored -- this never touches his journal.
router.post('/replay-trade', wrap(async (req, res) => {
  if (!keyOk(req)) {
    return res.status(403).send('Forbidden');
  }
  const cron = require('./cron');
  const result = await runReplayCheck({
    enrichWithUnderlyingPrices: cron.enrichWithUnderlyingPrices,
    enrichWithFtfc: cron.enrichWithFtfc,
    enrichWithReplayData: cron.enrichWithReplayData,
    enrichWithStopRule: cron.enrichWithStopRule,
    classifyForTest: aiClient.classifyForTest,
    applyClassification: cron.applyClassificationToTrade,
    alpacaReady: () => alpaca.isReady(),
  }, req.body || {});
  res.json(result);
}));

router.get('/alpaca/status', wrap(async (req, res) => {
  try {
    await alpaca.ensureKeysLoaded();
    // Which feed the key actually turned out to have. A downgrade used to
    // happen silently, so Alpaca could report itself connected while
    // every request was being refused.
    res.json({ ...alpaca.keyStatus(), ...alpaca.feedState() });
  } catch (err) {
    res.status(500).json({ error: 'Could not read the Alpaca connection.' });
  }
}));

router.post('/alpaca/keys', wrap(async (req, res) => {
  if (!keyOk(req)) {
    return res.status(403).json({ error: 'Wrong app key.' });
  }
  try {
    const { keyId, secretKey } = req.body || {};
    if (!keyId || !secretKey) {
      return res.status(400).json({ error: 'Both the API key and the secret are needed.' });
    }
    await alpaca.saveKeys(keyId, secretKey);
    res.json({ ok: true, status: alpaca.keyStatus() });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}));

router.delete('/alpaca/keys', wrap(async (req, res) => {
  if (!keyOk(req)) {
    return res.status(403).json({ error: 'Wrong app key.' });
  }
  try {
    await alpaca.clearKeys();
    res.json({ ok: true, status: alpaca.keyStatus() });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}));

router.get('/stop-rule/settings', wrap(async (req, res) => {
  try {
    const settings = await stopRule.loadSettings();
    res.json({ settings, timeframes: stopRule.TIMEFRAME_CHOICES });
  } catch (err) {
    console.error('stop-rule settings read error:', err.message);
    res.status(500).json({ error: 'Could not read the stop rule settings.' });
  }
}));

router.put('/stop-rule/settings', wrap(async (req, res) => {
  try {
    const body = req.body || {};
    const patch = {};
    if (typeof body.enabled === 'boolean') patch.enabled = body.enabled;
    if (stopRule.TIMEFRAME_CHOICES.includes(body.timeframe)) patch.timeframe = body.timeframe;
    // Guarded rather than trusted at the bottom end: a multiple at or below
    // 1 would call every candle large and silently move every stop to the
    // halfway mark. The top end is left generous on purpose — setting a
    // high multiple is how the trader says "effectively never use the
    // halfway mark, always the full candle", which is a legitimate choice
    // and the only way to express it.
    const mult = Number(body.largeMultiple);
    if (Number.isFinite(mult) && mult > 1 && mult <= 20) patch.largeMultiple = mult;
    const look = parseInt(body.lookback, 10);
    if (Number.isFinite(look) && look >= 5 && look <= 200) patch.lookback = look;
    if (body.perSetup && typeof body.perSetup === 'object') {
      const clean = {};
      for (const [setup, tf] of Object.entries(body.perSetup)) {
        if (stopRule.TIMEFRAME_CHOICES.includes(tf)) clean[setup] = tf;
      }
      patch.perSetup = clean;
    }
    res.json({ settings: await stopRule.saveSettings(patch) });
  } catch (err) {
    console.error('stop-rule settings write error:', err.message);
    res.status(500).json({ error: 'Could not save the stop rule settings.' });
  }
}));

// Works out the stop for one trade on demand — used when the trader picks
// a different timeframe for a trade and wants to see the level move.
router.post('/stop-rule/compute', wrap(async (req, res) => {
  try {
    const { ticker, entryTimestamp, dir, strat, timeframe } = req.body || {};
    if (!ticker || !entryTimestamp) {
      return res.status(400).json({ error: 'ticker and entryTimestamp are required' });
    }
    const settings = await stopRule.loadSettings();
    const token = await getValidAccessToken();
    const result = await stopRule.computeStopForTrade(
      token,
      { ticker, entryTimestamp, dir, strat, stopTimeframe: timeframe || null },
      settings,
    );
    res.json(result);
  } catch (err) {
    console.error('stop-rule compute error:', err.response?.data || err.message);
    res.status(500).json({ error: `Could not work out a stop: ${err.message}` });
  }
}));

// A READ-ONLY copy of everything the server stores, minus his Schwab sign-in
// and Alpaca keys (see backupExport.js). Taken before any phase that changes
// how the server stores things. It never writes; it is safe to call at any
// time. Behind the app key like every route in this file.
let backupRedis = null;
router.get('/backup/export', wrap(async (req, res) => {
  const { exportState } = require('./backupExport');
  if (!backupRedis) {
    if (!process.env.UPSTASH_REDIS_REST_URL) {
      return res.status(503).json({ error: 'This server has no database set up, so there is nothing to copy.' });
    }
    const { Redis } = require('@upstash/redis');
    backupRedis = new Redis({
      url: process.env.UPSTASH_REDIS_REST_URL,
      token: process.env.UPSTASH_REDIS_REST_TOKEN,
    });
  }
  const copy = await exportState(backupRedis);
  const stamp = copy.exportedAt.replace(/[:.]/g, '-');
  res.set('Cache-Control', 'no-store');
  res.set('Content-Disposition', `attachment; filename="server-backup-${stamp}.json"`);
  res.json(copy);
}));

// BLOCKER 2A: a READ-ONLY look at what Schwab actually returns (see
// brokerInspect.js). Writes nothing and never renews the Schwab sign-in.
// Every failure comes back as an answer with its reason, never as a throw.
router.get('/broker/inspect', wrap(async (req, res) => {
  const { inspectOnce } = require('./brokerInspect');
  let report;
  // ?years=N probes further back (1 to 10; default 3). Still read-only.
  const years = Math.min(Math.max(parseInt(req.query.years, 10) || 3, 1), 10);
  try { report = await inspectOnce({ lookbackDays: years * 365 }); }
  catch (e) { report = { readOnly: true, ok: false, reason: 'The inspection itself failed: ' + ((e && e.message) || String(e)).slice(0, 200) }; }
  res.set('Cache-Control', 'no-store');
  res.json(report);
}));

// BLOCKER 2: the immutable broker ledger (brokerLedger.js, ledgerArchive.js).
// Import writes ONLY new ledger entries and archive files; it never pairs
// trades or touches the journal. Status and verify only read.
router.post('/ledger/import', wrap(async (req, res) => {
  const { importOnce } = require('./brokerLedger');
  const years = Math.min(Math.max(parseInt(req.query.years, 10) || 10, 1), 10);
  let summary;
  try { summary = await importOnce({ years }); }
  catch (e) { summary = { status: 'failed', reason: 'The import itself failed: ' + ((e && e.message) || String(e)).slice(0, 200) }; }
  res.set('Cache-Control', 'no-store');
  res.json(summary);
}));
router.get('/ledger/status', wrap(async (req, res) => {
  const { ledgerStatus } = require('./brokerLedger');
  let out;
  try { out = await ledgerStatus(); out.automatic = await require('./ledgerAuto').coverage(); }
  catch (e) { out = { readOnly: true, error: 'Could not read the ledger: ' + ((e && e.message) || String(e)).slice(0, 200) }; }
  res.set('Cache-Control', 'no-store');
  res.json(out);
}));
router.get('/ledger/verify', wrap(async (req, res) => {
  const { verifyLedger } = require('./brokerLedger');
  let out;
  try { out = await verifyLedger(); }
  catch (e) { out = { readOnly: true, error: 'Could not verify the ledger: ' + ((e && e.message) || String(e)).slice(0, 200) }; }
  res.set('Cache-Control', 'no-store');
  res.json(out);
}));

// The daily journal check (owner, 30 Nov 2026): the ledger's option fills,
// exactly as Schwab recorded them, and how far the ledger is known complete.
// Reads only.
router.get('/ledger/option-fills', wrap(async (req, res) => {
  const { readOptionFills } = require('./ledgerFills');
  let out;
  try { out = await readOptionFills({ from: String(req.query.from || '') }); }
  catch (e) { out = { readOnly: true, error: 'Could not read the ledger: ' + ((e && e.message) || String(e)).slice(0, 200) }; }
  res.set('Cache-Control', 'no-store');
  res.status(out.error ? 503 : 200).json(out);
}));

// The journal's permanent change log (owner's audit process, 30 Nov 2026).
// Behind the app key like every route here; append-only.
router.use(require('./journalLog').router);

module.exports = router;

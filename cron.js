const cron = require('node-cron');
const { getValidAccessToken } = require('./auth');
const { getOptionFills } = require('./schwabClient');
const alpaca = require('./alpacaClient');
const { processFills, CLOSE_KINDS, collisionIncident } = require('./matcher');
const tradeStore = require('./tradeStore');
const Q = require('./queueOps');
const { getTokens, setLastCheck } = require('./tokenStore');
const { getUnderlyingPriceAt, getFtfcForTrade } = require('./ftfcCheck');
const { getReplayCandles } = require('./replayData');
const { computeStopForTrade, loadSettings: loadStopSettings } = require('./stopRule');
const { classifyStrategy } = require('./aiClient');
const { notifyTradeClosed, notifyTradeOpened, notifyTradeStillOpen } = require('./pushcut');
const { queueBrowserEvent } = require('./browserEvents');
const { checkSignInAndNotify } = require('./signInWatch');

const SHORT_TRADE_SAFETY_NET_MS = 15 * 60 * 1000; // matches pushcut.js's SHORT_TRADE_MS

// Runs once, 15 minutes after a leg opens: if it's STILL sitting unmatched
// in openLegs at that point, the trade has run past the video-vs-screenshot
// cutoff, so it's time to bail out of recording. If it already closed (and
// so is no longer in openLegs), this is a silent no-op — notifyTradeClosed
// already handled that trade via the normal close path.
// In-memory only (a plain setTimeout, not a durable job) — if the server
// restarts in the middle of this 15-minute window, the check is lost and
// that one trade's recording (if the owner is still mid-trade) won't get
// the automatic "still open" nudge. Acceptable for a personal app at this
// scale; worth revisiting only if it turns out to happen often in practice.
function scheduleStillOpenCheck(leg) {
  setTimeout(async () => {
    try {
      const state = await tradeStore.getState();
      const stillOpen = (state.openLegs || []).some(
        l => l.occ === leg.occ && l.openTimestamp === leg.openTimestamp
      );
      if (stillOpen) {
        await notifyTradeStillOpen(leg);
        // The 15-minute mark, NOT the entry time. Stamped with the entry
        // it would be matched as the ENTRY picture and would replace the
        // real one with a picture taken fifteen minutes later -- a photo
        // labelled "entry" showing something else entirely.
        queueBrowserEvent('stillOpen', {
          ticker: leg.ticker, dir: leg.dir,
          timestamp: leg.openTimestamp + SHORT_TRADE_SAFETY_NET_MS,
        }).catch(() => {});
      }
    } catch (err) {
      console.log('Still-open safety-net check failed:', err.message);
    }
  }, SHORT_TRADE_SAFETY_NET_MS);
}

// Runs the Full Time Frame Continuity check for each newly-matched trade,
// same logic used everywhere else in the app — now run automatically at
// match time instead of waiting for the trade to be manually tagged, since
// the Journal no longer has a separate tagging step.
// 1 = the original rule, which read a bar's FINAL close (hindsight) and
//     built the larger timeframes by grouping candles by position.
// 2 = the price at entry against the open of the bar forming then, with
//     intraday bars anchored to the session and quarters to the calendar.
// 3 = the same, with each intraday bar counted from the start of the
//     fill's MINUTE (11 Oct 2026). Under 2 a fill's seconds shifted every
//     intraday bar's open one minute late, and just after a bar boundary
//     left 3m-1H blank. Owner's words: "Fix the FTFC Time Bug ...
//     re-run the updated FTFC function over the existing trades".
const FTFC_RULE_VERSION = 3;

async function enrichWithFtfc(token, trades) {
  for (const trade of trades) {
    try {
      if (trade.entryTimestamp) {
        // The underlying price is worked out just above this step, so it
        // is available here. Handed over ONLY when it is a real print at
        // the fill second (Alpaca); a reconstructed one is the close of
        // the candle containing the entry, which is hindsight.
        const exactEntryPrice = trade.undEntryExact === true ? trade.undEntry : null;
        const result = await getFtfcForTrade(token, trade.ticker, trade.entryTimestamp, exactEntryPrice);
        trade.ftfc = result.timeframes;
        trade.ftfcRun = result.runLength;
        trade.ftfcConfirmed = result.confirmed;
        trade.ftfcDirection = result.direction;
        trade.ftfcTimeframesInRun = result.timeframesInRun;
        // Which version of the rule produced this reading. Without it,
        // the app has no way to know that a trade measured under the old
        // (hindsight) rule needs measuring again — it has an answer on
        // file, so every "is anything missing?" test says it is finished.
        // That is the same trap that stopped the plays and the exact
        // stock prices ever reaching old trades. Bump this whenever the
        // way a timeframe is read changes.
        trade.ftfcVersion = FTFC_RULE_VERSION;
        trade.ftfcPriceAtEntry = result.priceAtEntry ?? null;
        // Where day/week/month came from, and why any is blank (behind
        // Details only).
        trade.ftfcHigherFrom = result.higherFrom || null;
        trade.ftfcHigherWhy = result.higherWhy && Object.keys(result.higherWhy).length ? result.higherWhy : null;
      }
    } catch (err) {
      console.log(`FTFC enrichment failed for ${trade.ticker}:`, err.message);
    }
  }
  return trades;
}

// Looks up the underlying stock's actual price at entry and exit for each
// newly-matched trade, since Schwab's option data never includes it. Runs
// one at a time (not in parallel) to stay comfortably within Schwab's rate
// limits during a large backfill.
// Where the underlying stock was when the fill went through.
//
// Alpaca first, because it can answer with an actual print at the actual
// second and its minute data goes back years. Schwab second, because it
// is always available but only keeps minute data ~35 days and otherwise
// falls back to a 30-minute or daily close.
//
// Each price is stored with HOW it was obtained, so a reconstruction is
// never displayed as though it were a record. Alpaca failing costs
// accuracy, never correctness -- the Schwab path is unchanged beneath it.
async function priceWithProvenance(token, ticker, timestampMs) {
  // isReady(), never isConfigured(). isConfigured() reads only what is in
  // memory, and memory is empty after every restart, so this gate was
  // closing on a server that had his Alpaca keys in storage the whole
  // time -- silently falling through to a Schwab candle and marking every
  // price "approximate". That is the bug he reported on 30 August.
  const alpacaOn = await alpaca.isReady();
  if (alpacaOn) {
    try {
      const hit = await alpaca.underlyingPriceAt(ticker, timestampMs);
      if (hit) return { ...hit, alpacaChecked: true };
    } catch (err) {
      console.log(`Alpaca lookup failed for ${ticker}, falling back to Schwab:`, err.message);
    }
  }
  const price = await getUnderlyingPriceAt(token, ticker, timestampMs);
  // Records whether Alpaca was actually available when this price was
  // worked out. Without it there is no way to tell a price that Alpaca
  // could not improve from one it was never asked about -- and the app
  // needs that to know which trades are worth looking up again.
  // A Schwab candle close is never improvable by waiting: Schwab has no
  // better record of that second and never will.
  return price == null ? null
    : { price, source: 'schwab-candle', exact: false, feed: null, upgradable: false, alpacaChecked: alpacaOn };
}

async function enrichWithUnderlyingPrices(token, trades) {
  for (const trade of trades) {
    try {
      if (trade.entryTimestamp) {
        const hit = await priceWithProvenance(token, trade.ticker, trade.entryTimestamp);
        trade.undEntry = hit ? hit.price : null;
        trade.undEntrySource = hit ? hit.source : null;
        trade.undEntryExact = hit ? hit.exact : null;
        // Taken from the real-time single-exchange feed while the
        // consolidated tape was still inside its 15-minute delay. Worth
        // asking again once, later, for the all-venues price.
        trade.undEntryUpgradable = hit ? !!hit.upgradable : false;
        trade.undPricedWithAlpaca = hit ? !!hit.alpacaChecked : false;
      }
      if (trade.exitTimestamp) {
        const hit = await priceWithProvenance(token, trade.ticker, trade.exitTimestamp);
        trade.undExit = hit ? hit.price : null;
        trade.undExitSource = hit ? hit.source : null;
        trade.undExitExact = hit ? hit.exact : null;
        trade.undExitUpgradable = hit ? !!hit.upgradable : false;
        trade.undPricedWithAlpaca = trade.undPricedWithAlpaca && (hit ? !!hit.alpacaChecked : false);
      }
    } catch (err) {
      console.log(`Underlying price enrichment failed for ${trade.ticker}:`, err.message);
    }
  }
  return trades;
}

// Pulls the 1-minute candle window around each newly-matched trade for the
// bar-replay feature (a candle-by-candle playback of the trade, used as a
// substitute for video screen recording — see replayData.js). Same
// one-at-a-time approach as the underlying-price enrichment, for the same
// rate-limit reason. Stores null on trades too old for Schwab's minute-data
// retention rather than leaving the field missing, so the frontend can
// tell "no replay available" apart from "not checked yet".
async function enrichWithReplayData(token, trades) {
  for (const trade of trades) {
    try {
      const built = await getReplayCandles(token, trade.ticker, trade.entryTimestamp, trade.exitTimestamp);
      // The bars themselves only get stored when there ARE some, so every
      // "does this trade have a replay?" test in the app keeps working.
      // The reason it is empty is stored beside them either way, so the
      // app can say which part refused instead of guessing at a cause.
      trade.replayData = built.candles.length ? built : null;
      trade.replayNote = built.candles.length ? null : (built.reason || null);
    } catch (err) {
      console.log(`Replay data enrichment failed for ${trade.ticker}:`, err.message);
      trade.replayData = null;
      trade.replayNote = 'Building the replay did not finish.';
    }
  }
  return trades;
}

// Fills in the stop from the trader's own rule, which Schwab cannot supply
// — a Strat stop is a line drawn on the underlying's chart, never an order
// sent to the broker, so an auto-imported trade has always arrived with the
// stop blank and therefore no realized R:R at all.
//
// Runs AFTER enrichWithStrategy, because the timeframe can depend on which
// setup it was, and never overwrites a stop the trader entered himself.
async function enrichWithStopRule(token, trades) {
  let settings;
  try {
    settings = await loadStopSettings();
  } catch (err) {
    console.log('Could not load stop-rule settings; skipping stop enrichment:', err.message);
    return trades;
  }
  if (!settings.enabled) return trades;

  for (const trade of trades) {
    if (trade.stop != null) continue; // his own number always wins
    try {
      const result = await computeStopForTrade(token, trade, settings);
      // Stored even when no level could be worked out, so the app can say
      // WHY a trade has no stop instead of just showing a blank.
      trade.stop = result.stop;
      trade.stopBasis = result.basis || null;
      trade.stopReason = result.reason || null;
      trade.stopTimeframe = result.timeframe || trade.stopTimeframe || null;
      trade.stopSizeRatio = result.sizeRatio ?? null;
      trade.stopAuto = result.stop != null;
    } catch (err) {
      console.log(`Stop-rule enrichment failed for ${trade.ticker}:`, err.message);
      trade.stopReason = `Could not work out a stop: ${err.message}`;
      trade.stopAuto = false;
    }
  }
  return trades;
}

// Auto-tags each newly-matched trade with one of the trader's own defined
// Strat setups, using the FTFC/price data and replay candles gathered by
// the enrichment steps above — must run after those, not before. Left null
// (same as before — shows the "Needs Setup" badge) whenever the model
// isn't confident, rather than force a guess onto a trade the trader will
// see in their Journal.
// Writes a classification onto a trade. Extracted so the live sync and
// the full-test rehearsal set the exact same fields the exact same way --
// a second copy would drift. The result handed in has already cleared the
// confidence bar, so each field is written only when it survived.
function applyClassificationToTrade(trade, result) {
  if (!result) return;
  // Written whether or not anything was confident enough to tag, because
  // the question "was this read with a chart in front of it?" has to be
  // answerable for every trade the reading has touched -- not only the
  // ones it managed to name.
  if (result.sawCandles != null) trade.stratSawCandles = result.sawCandles;
  // Step 1: the reading itself, with its outcome and the measured
  // candidates, so the journal can show his timeframe's combo to confirm.
  if (result.setupReading) trade.setupReading = result.setupReading;
  // The combo (WHAT he saw) and the play (HOW he chose it) are two
  // separate answers. Either can be confident while the other is not.
  if (result.strategy) {
    trade.strat = result.strategy;
    trade.stratConfidence = result.confidence;
    trade.stratReasoning = result.reasoning;
    trade.stratTimeframe = result.stratTimeframe || null;
  }
  if (result.play) {
    trade.play = result.play;
    trade.playConfidence = result.playConfidence;
    trade.playReasoning = result.playReasoning;
  }
  // His own notation for the combo -- what he actually reads.
  if (result.notation && result.notation !== 'unclear') {
    trade.stratNotation = result.notation;
    trade.stratNotationDirection = result.notationDirection || null;
  }
  // What the AI made of the Broadening Formation. Recorded BESIDE his own
  // toggle (offBroadeningFormation), never over it -- his answer is the
  // truth, this is only what the model saw.
  if (result.broadeningFormation && result.broadeningFormation !== 'unclear') {
    trade.broadeningDetected = result.broadeningFormation === 'yes';
    trade.broadeningReasoning = result.broadeningReasoning || null;
  }
}

// Step 1: read only trades from after the switch-on moment, and with his
// own pop-up answer when there is one (he named the timeframe: the AI is
// not asked, the journal asks him to confirm the measured combo). If the
// switch-on moment cannot be read, nothing is read at all.
function purchasesModule() { try { return require('./purchases'); } catch (e) { return null; } }
async function enrichWithStrategy(trades, deps = {}) {
  const switchOnAt = await (deps.switchOnAt || require('./setupSwitch').switchOnAt)();
  if (switchOnAt == null) return trades;
  const purchases = deps.purchases !== undefined ? deps.purchases : purchasesModule();
  let examples = [];
  try { if (purchases) examples = await purchases.recentAnswers(10); } catch (e) { examples = []; }
  for (const trade of trades) {
    try {
      let ownerAnswer = null;
      const fill = Array.isArray(trade.fills) ? trade.fills[0] : null;
      try { if (purchases && fill) ownerAnswer = await purchases.currentAnswer(String(fill)); } catch (e) { ownerAnswer = null; }
      const result = await classifyStrategy(trade, { switchOnAt, ownerAnswer, examples });
      applyClassificationToTrade(trade, result);
    } catch (err) {
      console.log(`Strategy classification failed for ${trade.ticker}:`, err.message);
    }
  }
  return trades;
}

// ---- One sync job at a time; save changes, not copies ---------------------
// (audit Step B: F3, F4, H-3, H-7; authorized by the owner 6 Oct 2026)
//
// The five-minute tick, the streamer, "sync now", a backfill and the reset
// all change the same record. Run side by side, each could save the copy it
// read before the others had finished. Only one runs at a time now: a tick
// that finds another job running is skipped and does NOT move the
// checkpoint, so the next tick simply looks again. A backfill waits for a
// running sync; a second backfill is not started while one is running.
let currentJob = null;
async function runExclusive(kind, fn, { wait = false } = {}) {
  while (currentJob) {
    if (!wait || currentJob.kind === kind) return { ran: false, busyWith: currentJob.kind };
    await currentJob.done;
  }
  let finish;
  const done = new Promise(r => { finish = r; });
  currentJob = { kind, done };
  try {
    return { ran: true, value: await fn() };
  } finally {
    currentJob = null;
    finish();
  }
}
function jobRunning() { return currentJob ? currentJob.kind : null; }

const clone = v => JSON.parse(JSON.stringify(v));
// An open leg is named by the broker fill it came from; a leg saved before
// those references existed falls back to what it is made of.
const legKey = l => (l.openFillId
  ? 'F:' + l.openFillId
  : `S:${l.occ}|${l.openTimestamp}|${l.openPrice}|${l.totalQuantity}`);
// The same trade out of two runs of the matcher over the same fills.
const tradeKey = t => `${(t.fills || []).join('+')}|${t.contracts}|${t.entryTimestamp}|${t.exitTimestamp}`;
// THE EXCEPTION LEDGER (audit H-2; authorized 9 Oct 2026; corrected after
// the auditor's implementation review the same day). What the matcher could
// not pair is kept in `exceptions` on this same record, keyed by kind +
// broker fill id, and written in the SAME change that marks those fills
// processed -- so "processed" and "recorded" are saved together or not at
// all, through the one queue every writer of this record uses (Step B).
//
// The facts a record was first written with never change. Only three things
// are ever added to it, and nothing is deleted:
//   - status 'open' -> 'resolved', with resolvedAt and `resolution` (the
//     evidence), and only when the matcher reports the SAME broker fill --
//     same id AND same contract, date, time, price and size -- as paired in
//     every contract (`fullyPaired`). A record whose id is uncertain, or whose
//     id has been seen on a different fill, is never resolved automatically,
//     and neither is one the same run reports as unpaired.
//   - `observations`: the same key seen again with DIFFERENT facts (an id on
//     a different fill, or a different verdict), or reported unpaired again
//     after it was resolved. Recorded, never applied; `conflicted` is set
//     when the evidence contradicts the record. At most OBS_CAP distinct
//     ones are kept, with a count of any more.
//   - nothing else. The same key seen again with the same facts is a repeat
//     delivery and changes nothing.
// FAIL CLOSED (auditor, second review): an exceptions field that is not an
// object, or a record that is not an object at the very key a fill must be
// recorded under, makes the whole change refuse -- nothing in it is saved, so
// no fill is marked processed while its exception cannot be written, and the
// bad value stays exactly as it is. The refusal reaches the sync's and the
// backfill's existing error paths, and the read-only route counts the bad
// record. A bad record is never resolved either; that path writes nothing.
const OBS_CAP = 20;
const isPlainObject = v => v != null && typeof v === 'object' && !Array.isArray(v);
// M-1 adds four kinds: a sale's remainder can also be "account-mismatch" or
// "account-unknown" (same fields as close-without-open); "pair-unidentified"
// (a pairing with a missing fill id, keyed by its leg, always uncertain,
// never resolved); and "id-collision" (one incident per key, see below).
const isCloseKind = k => CLOSE_KINDS.includes(k);
const sizeOf = e => (isCloseKind(e.kind) ? e.contractsInSale : e.contractsOpened);
const fillFacts = e => (e.kind === 'pair-unidentified'
  ? [e.legKey, e.closeFillId, e.occ, e.entryTimestamp, e.exitTimestamp, e.optEntry, e.optExit]
  : [e.fillId, e.occ, e.date, e.time, e.timestamp, e.price, sizeOf(e)]);
const verdictOf = e => (e.kind === 'pair-unidentified'
  ? [e.contracts, e.entryFeeCents, e.exitFeeCents, e.reason]
  : [isCloseKind(e.kind) ? e.contractsUnmatched : e.contractsRemaining, e.feeCents, e.reason]);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
function withObservation(rec, kind, facts, at, conflict) {
  const obs = rec.observations || [];
  const sig = JSON.stringify([kind, facts]);
  if (obs.some(o => JSON.stringify([o.kind, o.facts]) === sig)) return null; // seen before
  const out = { ...rec, ...(conflict ? { conflicted: true } : {}) };
  if (obs.length >= OBS_CAP) out.observationsNotKept = (rec.observationsNotKept || 0) + 1;
  else out.observations = [...obs, { kind, at, facts }];
  return out;
}
function withExceptions(latest, found, fullyPaired, at, source) {
  const had = latest.exceptions == null ? {} : latest.exceptions;
  if (!isPlainObject(had)) {
    throw new Error('The record of unpaired broker fills is not in the expected form; nothing was saved, so no fill is marked processed.');
  }
  const next = { ...had };
  let changed = false;
  const put = (key, rec) => { if (rec) { next[key] = rec; changed = true; } };
  const reported = new Set();
  for (const e of found || []) {
    reported.add(e.key);
    const rec = next[e.key];
    if (!isPlainObject(rec) && rec !== undefined) {
      throw new Error(`The stored record ${String(e.key).slice(0, 120)} is not in the expected form; nothing was saved, so the fill is not marked processed.`);
    }
    // M-1 collision incident: ONE record per key. A later sighting -- a
    // retry, a later run, another layer -- adds to its count and to the set
    // of layers that saw it; its id and pairs never change.
    if (e.kind === 'id-collision') {
      if (rec === undefined) {
        put(e.key, { ...e, status: 'open', firstSeenAt: at, firstSeenBy: source, lastSeenAt: at, detections: 1 });
      } else {
        put(e.key, { ...rec, lastSeenAt: at, detections: (Number(rec.detections) || 0) + 1,
          detectedBy: [...new Set([...(rec.detectedBy || []), ...(e.detectedBy || [])])].sort() });
      }
      continue;
    }
    if (rec === undefined) { put(e.key, { ...e, status: 'open', firstSeenAt: at, firstSeenBy: source }); continue; }
    const sameFill = same(fillFacts(rec), fillFacts(e));
    const sameVerdict = same(verdictOf(rec), verdictOf(e));
    if (sameFill && sameVerdict && rec.status !== 'resolved') continue; // repeat delivery
    const kind = !sameFill ? 'fill-id-on-a-different-fill'
      : rec.status === 'resolved' ? 'reported-unpaired-after-resolution'
      : 'seen-again-with-a-different-verdict';
    const { key, kind: k, ...facts } = e;
    put(e.key, withObservation(rec, kind, { ...facts, seenBy: source }, at, kind !== 'seen-again-with-a-different-verdict'));
  }
  for (const p of fullyPaired || []) {
    for (const kindToResolve of [].concat(p.resolves)) {
      const key = `${kindToResolve}:${p.fillId}`;
      if (reported.has(key)) continue;            // the same run says unpaired: never resolve
      const rec = next[key];
      if (!isPlainObject(rec) || rec.status !== 'open') continue; // already resolved: no-op
      if (rec.identityUncertain || rec.conflicted) continue;
      if (!same(fillFacts(rec), [p.fillId, p.occ, p.date, p.time, p.timestamp, p.price, p.quantity])) {
        const { resolves, pairedWith, ...facts } = p;
        put(key, withObservation(rec, 'fill-id-on-a-different-fill', { ...facts, seenBy: source }, at, true));
        continue;
      }
      put(key, { ...rec, status: 'resolved', resolvedAt: at,
        resolution: { evidence: 'the matcher paired every contract of this broker fill', by: source, pairedWith: p.pairedWith } });
    }
  }
  return changed ? next : had;
}
// M-1: an arriving trade whose id is already QUEUED with a DIFFERENT fill
// pair is not queued; the queued one is never overwritten, and one
// "id-collision" incident (detected by the queue) holds both pairs. The same
// id with the SAME pair is the same trade arriving again, queued as before.
const queuedPair = t => `${t.accountRef}|${(t.fills || []).join('+')}`;
function withoutQueueCollisions(pending, arriving) {
  const byId = new Map();
  for (const q of pending || []) if (q && q.id != null) {
    if (!byId.has(q.id)) byId.set(q.id, []);
    byId.get(q.id).push(q);
  }
  const keep = [], incidents = [], refusedFills = new Set();
  for (const t of arriving || []) {
    const other = (byId.get(t.id) || []).find(q => queuedPair(q) !== queuedPair(t));
    if (other) { incidents.push(collisionIncident(t.id, [other, t], 'queue')); (t.fills || []).forEach(f => refusedFills.add(f)); }
    else keep.push(t);
  }
  return { keep, incidents, refusedFills };
}
// A fill in a trade that was not queued is not evidence that it was paired.
const evidenceAfter = (fullyPaired, q) => (fullyPaired || []).filter(p => !q.refusedFills.has(p.fillId));
// ONE RULE for the list of fills already handled (H-3): kept whole, each id
// once, in every path. It used to be cut to the last 500 by the sync and kept
// whole by the backfill, so a backfill after the cut re-queued old history.
function unionIds(a, b) {
  const seen = new Set();
  const out = [];
  for (const id of [...(a || []), ...(b || [])]) {
    if (!seen.has(id)) { seen.add(id); out.push(id); }
  }
  return out;
}
// A broker fill is handled once. Asked against the record as it is at the
// moment of saving, so a fill another operation handled meanwhile is skipped
// while the rest of the same batch still goes through.
//
// THE CHANGEOVER (audit Step C). Fills with no activityId used to be recorded
// by their ORDER number; they are recorded by their own "U-..." id now. A
// recorded order number is NOT taken as proof that every execution of that
// order was handled -- that is the very loss Step C removes. It is used only
// to recognise the one fill it can positively be:
//   a. a fill dated at or after `cutoverMs` (the new code's first run) can
//      never have been seen by the old code: only its own id counts;
//   b. a fill dated before it is taken as the old fill only when it is the
//      ONLY record carrying that order number in the data fetched;
//   c. otherwise which execution the old code handled cannot be known, so
//      none is processed and none is guessed at: each goes into `ambiguous`,
//      to be listed with its reason and settled by the rebuild from the
//      ledger, which never uses order numbers.
function notYetProcessed(fills, record, { cutoverMs = Infinity, ambiguous = null } = {}) {
  const seen = new Set(record.lastProcessedIds || []);
  const recordsPerOrder = new Map();
  for (const f of fills) {
    if (!f.identityUncertain || f.legacyId == null || f.timestamp >= cutoverMs) continue;
    if (!recordsPerOrder.has(f.legacyId)) recordsPerOrder.set(f.legacyId, new Set());
    recordsPerOrder.get(f.legacyId).add(f.transactionId);
  }
  return fills.filter(f => {
    if (seen.has(f.transactionId)) return false;
    if (!f.identityUncertain || f.legacyId == null || !seen.has(f.legacyId)) return true;
    if (f.timestamp >= cutoverMs) return true;                                          // a
    if ((recordsPerOrder.get(f.legacyId) || new Set()).size <= 1) return false;         // b
    if (ambiguous && !ambiguous.some(a => a.id === f.transactionId)) {                  // c
      ambiguous.push({
        id: f.transactionId, orderId: f.legacyId, date: f.date, time: f.time,
        reason: 'An older version recorded this order by its order number; which executions it processed cannot be established.',
      });
    }
    return false;
  });
}
const cutoverOf = record => (record.identityCutoverAt ? Date.parse(record.identityCutoverAt) : Infinity);
// What the sync could not use, said in its own words (H-5, Step C).
function syncProblems(report, ambiguous) {
  const out = {};
  if (report.unusable && report.unusable.count) out.unusable = report.unusable;
  if (ambiguous.length) out.legacyAmbiguous = { count: ambiguous.length, examples: ambiguous.slice(0, 5) };
  return out;
}

// The outcomes of protect() after which the change IS in the record.
const SAVED = ['committed', 'unchanged', 'recovered'];

// 4.1 (3): a candidate epoch that collides is refused; a NEW operation with a
// NEW candidate may follow, at most 3 times in a row.
async function withFreshEpoch(run) {
  for (let i = 0; i < 3; i++) {
    const out = await run(require('crypto').randomBytes(16).toString('hex'));
    if (!(out.status === 'refused' && out.why === 'epoch-collision')) return out;
  }
  return { status: 'refused', why: 'epoch-collision-repeated' };
}

// W1, THE LIVE-SYNC LANDING, as a PURE update (queue plan 5.5 PURITY): it
// returns {next, result} and the trades it landed, and reads nothing but the
// record and the inputs fixed before the first run.
function syncLandingUpdate({ fills, report, syncNote, enriched, cutoverIso, cutoverMs, nowIso }) {
  return (latest, fx) => {
    const ambiguous = [];
    const latestCutover = latest.identityCutoverAt ? cutoverOf(latest) : cutoverMs;
    const take = notYetProcessed(fills, latest, { cutoverMs: latestCutover, ambiguous });
    const problems = syncProblems(report, ambiguous);
    const hasProblems = Object.keys(problems).length > 0;
    const prev = latest.lastSync || {};
    const hadProblems = !!(prev.windowsFailed || prev.unusable || prev.legacyAmbiguous);
    if (!take.length && !syncNote && !hasProblems && !hadProblems && latest.identityCutoverAt) return { next: null, result: null };
    const next = { ...latest };
    if (!next.identityCutoverAt) next.identityCutoverAt = cutoverIso;
    let landed = [], opened = [];
    if (take.length) {
      const m = processFills(clone(take), { openLegs: clone(latest.openLegs || []), pending: [] });
      // M-1: a trade whose id is already waiting with another pair stays out.
      // Generation 2: "waiting" includes staged trades (pendingStaged), which
      // will be published into the same list.
      const q = withoutQueueCollisions([...(latest.pending || []), ...(latest.pendingStaged || [])],
        m.newPending.map(t => clone(enriched.get(tradeKey(t)) || t)));
      if (q.keep.length) {
        const ids = Q.issueQids(latest, q.keep.length, fx.candidateEpoch, fx.at);
        if (!ids.ok) return { refuse: ids.reason };
        Object.assign(next, ids.fields);
        landed = q.keep.map((t, i) => ({ ...t, qid: ids.qids[i] }));
      }
      opened = m.newlyOpenedLegs;
      next.openLegs = m.updatedState.openLegs;
      next.pending = [...landed, ...(latest.pending || [])];
      next.lastProcessedIds = unionIds(latest.lastProcessedIds, take.map(f => f.transactionId));
      // H-2: in the same change as "processed" (see withExceptions).
      const ex = withExceptions(latest, [...m.exceptions, ...q.incidents], evidenceAfter(m.fullyPaired, q), nowIso, 'sync');
      if (ex !== latest.exceptions) next.exceptions = ex;
    }
    if (syncNote) next.lastSync = { ...syncNote, ...problems };
    else if (hasProblems || hadProblems) {
      next.lastSync = { at: nowIso, windowsFailed: 0, ...problems,
        ...(prev.windowsFailed ? { recoveredFrom: prev.at || null } : {}) };
    }
    return { next, result: { landed: landed.map(t => ({ id: String(t.id), qid: t.qid })), fillsProcessed: take.length }, landed, opened };
  };
}

async function runSyncCheck() {
  const out = await runExclusive('sync', syncOnce);
  if (!out.ran) {
    console.log(`Auto-sync skipped: a ${out.busyWith} is still running; the next tick will look again.`);
    return { skipped: out.busyWith };
  }
  return out.value;
}

async function syncOnce() {
  try {
    const token = await getValidAccessToken();
    const store = await getTokens();
    const since = store.last_transaction_check
      ? new Date(store.last_transaction_check)
      : new Date(Date.now() - 24 * 60 * 60 * 1000);
    const now = new Date();

    // H-7: a window Schwab refused used to look exactly like a quiet one, and
    // the checkpoint moved past it, so those days were never asked for again.
    // Refused, empty and answered are three different results now.
    const report = {};
    const fills = await getOptionFills(
      token,
      since.toISOString().slice(0, 10),
      now.toISOString().slice(0, 10),
      report
    );
    const refused = (report.windowsFailed || 0) > 0 || report.accountFound === false;
    const syncNote = !refused ? null : {
      at: now.toISOString(),
      windowsAsked: report.windowsAsked ?? null,
      windowsOk: report.windowsOk ?? null,
      windowsFailed: report.windowsFailed ?? null,
      failures: report.failures || [],
      error: report.error || null,
      checkpointKeptAt: store.last_transaction_check || null,
    };

    // Step 1B: the switch-on moment (null = purchase records are not touched).
    let switchOnAt = null;
    try { switchOnAt = await require('./setupSwitch').switchOnAt(); } catch (e) { switchOnAt = null; }

    const state = await tradeStore.getState();
    // The changeover moment is set once, by the first run of this code, and
    // never moved (Step C).
    const cutoverIso = state.identityCutoverAt || now.toISOString();
    const cutoverMs = Date.parse(cutoverIso);
    const freshFills = notYetProcessed(fills, state, { cutoverMs });

    // The slow part -- prices, timeframes, chart, setup, stop -- is done on a
    // private trial match, and nothing is written while it runs.
    const enriched = new Map();
    if (freshFills.length) {
      const trial = processFills(freshFills, { openLegs: clone(state.openLegs || []), pending: [] });
      if (trial.newPending.length) {
        await enrichWithUnderlyingPrices(token, trial.newPending);
        await enrichWithFtfc(token, trial.newPending);
        await enrichWithReplayData(token, trial.newPending);
        await enrichWithStrategy(trial.newPending);
        await enrichWithStopRule(token, trial.newPending);
      }
      for (const t of trial.newPending) enriched.set(tradeKey(t), t);
      // Step 1B, P0: each new purchase gets its record BEFORE the save that
      // makes it collectible, so no journal copy can collect (or delete) a
      // trade whose purchase has no record yet. A failure here never blocks
      // the import.
      if (switchOnAt != null) {
        try { await require('./purchases').beforeSave(trial.newlyOpenedLegs, { switchOnAt }); }
        catch (err) { console.log('Purchase records (before the save) failed:', err.message); }
      }
    }

    // Then the match is made again ON THE RECORD AS IT IS NOW and only the
    // changes are saved: fills already handled meanwhile are skipped, the
    // rest are matched against the open legs as they now stand, and an
    // acknowledgement from the phone made meanwhile stays made. When nothing
    // got in the way this is the same match as the trial, so every trade
    // keeps its details; a trade the trial did not produce is queued without
    // them and the app's catch-up fills them in.
    //
    // Generation 2 (queue plan 5.5, W1): a PURE update saved through THE
    // COMMIT. Everything it needs from outside (the fills, the trial's
    // details, the time) was fixed above, and what it found is RETURNED,
    // never written to an outside variable, so a second run of it after a
    // refused save computes from the record as it then is. Each landed trade
    // gets its qid in the same save (plan 4.1).
    const landing = await withFreshEpoch(candidateEpoch => tradeStore.protect('sync-landing', syncLandingUpdate({
      fills, report, syncNote, enriched, cutoverIso, cutoverMs, nowIso: now.toISOString(),
    }), { candidateEpoch }));
    if (!SAVED.includes(landing.status)) {
      // Not saved, or not known to be: the fills stay unprocessed and the
      // checkpoint stays put, so the next tick takes them again (5.6).
      throw new Error(`the sync's save did not go through (${landing.status}${landing.why ? ': ' + landing.why : ''})`);
    }
    // A save found already made by an earlier attempt of this same change
    // returns its record, not the trades: nothing to announce from here.
    const landed = (landing.out && landing.out.landed) || [];
    const opened = (landing.out && landing.out.opened) || [];

    // Step 1B, P1/P2 then P3: confirm what was saved and send the pop-ups,
    // then repair anything a failed tick left behind. Read-only on the queue.
    if (switchOnAt != null) {
      try {
        const purchases = require('./purchases');
        await purchases.afterSave(opened);
        await purchases.sweep(await tradeStore.getState(), { switchOnAt });
      } catch (err) { console.log('Purchase records (after the save) failed:', err.message); }
    }

    // Only here, in the live 5-minute/streamer-triggered check — never
    // from runBackfill() below, which can surface a hundred-plus
    // historical trades/legs at once and would spam notifications.
    if (opened.length) {
      console.log(`Auto-sync: ${opened.length} newly-opened position(s).`);
      for (const leg of opened) {
        notifyTradeOpened(leg).catch(() => {});
        queueBrowserEvent('opened', { ticker: leg.ticker, dir: leg.dir, timestamp: leg.openTimestamp }).catch(() => {});
        scheduleStillOpenCheck(leg);
      }
    }
    if (landed.length) {
      console.log(`Auto-sync: ${landed.length} closed trade(s) ready for tagging.`);
      for (const trade of landed) {
        notifyTradeClosed(trade).catch(() => {}); // notifyTradeClosed already logs its own failures
        queueBrowserEvent('closed', { ticker: trade.ticker, dir: trade.dir, timestamp: trade.exitTimestamp }).catch(() => {});
      }
    }

    if (refused) {
      console.log(`Auto-sync: Schwab refused ${syncNote.windowsFailed ?? 'the'} window(s); the checkpoint stays at ${syncNote.checkpointKeptAt} so the next tick asks again.`);
    } else {
      await setLastCheck(now.toISOString());
    }
  } catch (err) {
    // Most common cause: not connected yet (no refresh token on file).
    // Read defensively: a rejection carrying something that is not an
    // error would throw again right here, out of the very catch meant to
    // contain it, and end the process.
    console.log('Auto-sync check skipped:', (err && err.message) || err);
  }
}

// Empties the record of what is waiting (see the reset route).
//
// Generation 2 (queue plan 3.8 and 5.9.3): the protected reset, under THE
// COMMIT. requestId is the app's (S-R2), so the SAME request sent again finds
// its own record and resets nothing a second time; an older app sends none,
// and one is made here (S-R7). It NEVER waits behind a running job (S-R3): it
// used to, and a reset could land minutes after the phone had stopped
// waiting. If a sync, an import or another reset is running in this process,
// the answer is "busy" at once. Two processes are settled by THE COMMIT.
// The exception ledger (H-2) survives a reset, as before.
async function resetSyncState({ requestId } = {}) {
  const out = await runExclusive('reset', () => tradeStore.protect('reset', Q.resetUpdate,
    { opId: requestId || undefined, acceptKinds: ['reset', 'reset-cancel'] }));
  if (!out.ran) return { status: 'job-running', busyWith: out.busyWith };
  return out.value;
}

// One-time (or on-demand) wide-range pull for historical backfill.
// Defaults to 90 days (3 months) — enough to study recent trades without
// pulling a full year; increase if you want to look further back.
// 90 days was the old default, and it is why the owner's journal began in
// mid-May while his trading began on 2 January — four months of real
// trades were never fetched, and nothing said so. A year is the sensible
// default for a history import; the caller can ask for more.
// Records where the backfill has got to, so the app can say something
// true while it runs instead of guessing. A year of history takes minutes
// -- fetching a dozen windows from Schwab, then working out the FTFC,
// underlying prices, replay data, setup and stop for every trade found.
// Before this existed the app waited seven seconds and then announced
// "Schwab had nothing new", which was not something it could know.
//
// Generation 2 (W3, kind "progress"): a merge into lastBackfill under THE
// COMMIT. Progress reporting must never be the thing that breaks an import
// (the existing rule): a note that does not go through is said in the log
// and the import carries on; the next note writes the current figures.
async function noteBackfillProgress(patch, update = Q.progressUpdate) {
  try {
    const out = await tradeStore.protect('progress', update, { payload: patch });
    if (!SAVED.includes(out.status)) console.log('Could not record backfill progress:', out.status, out.why || '');
    return out;
  } catch (err) {
    console.log('Could not record backfill progress:', err.message);
    return { status: 'error', why: err.message };
  }
}

// How many trades are enriched before the work so far is saved. Small
// enough that a restart loses little, large enough not to rewrite the
// whole journal on every trade.
const ENRICH_BATCH = 25;

// P2, QUEUE ONLY AFTER MEASUREMENT (queue plan section 3). A history
// import's trades used to be queued BEFORE their details were worked out, and
// then REPLACED in place once they were (refreshWaiting, now deleted). The
// phone could read the first copy, and its removal then deleted the measured
// copy it had never seen -- or collect the first copy so early that the
// measured one was never queued at all. Now a trade waits, hidden, in
// pendingStaged until its batch is measured (or has failed, or run out of
// time), and is then published to the visible list ONCE.

// 3.7 ITEM_WAIT: how long the batch waits for ONE trade's result, counted
// from the start of its enrichment. A timer threshold, not a limit on the
// calls underneath: nothing is cancelled, a late answer is simply not used.
const ITEM_WAIT = { ms: 90 * 1000 };
// Each trade's ONE decision, with its measured wait, is handed to this
// observer when one is set (the checks set it, to report every wait as plan
// test Q-T1 asks and to count decisions in Q-T6; nothing in the service does).
const P2_EVENTS = { observe: null };
const noteDecision = ev => { try { if (P2_EVENTS.observe) P2_EVENTS.observe(ev); } catch (e) { /* reporting only */ } };
async function enrichSteps(token, list) {
  await enrichWithUnderlyingPrices(token, list);
  await enrichWithFtfc(token, list);
  await enrichWithReplayData(token, list);
  await enrichWithStrategy(list);
  await enrichWithStopRule(token, list);
}
// ONE DECISION PER TRADE (3.7): whichever of the result and the timer runs
// first decides, and records which; the other then does nothing. Each
// enrichment works on its OWN copy (the steps change the trades they are
// given), and that copy is read only once the decision is "result" or
// "failed"; a late call can change nothing anyone else uses.
function enrichOne(token, staged) {
  const copy = structuredClone(staged);
  const started = Date.now();
  return new Promise(resolve => {
    let decided = false;
    const decide = out => { decided = true; noteDecision({ qid: staged.qid, decision: out.decision, waitedMs: out.waitedMs }); resolve(out); };
    const timer = setTimeout(() => {
      if (decided) return;
      decide({ decision: 'timed-out', waitedMs: Date.now() - started });
    }, ITEM_WAIT.ms);
    enrichSteps(token, [copy]).then(
      () => { if (decided) return; clearTimeout(timer); decide({ decision: 'result', trade: copy, waitedMs: Date.now() - started }); },
      err => { if (decided) return; clearTimeout(timer); decide({ decision: 'failed', trade: copy, why: (err && err.message) || String(err), waitedMs: Date.now() - started }); });
  });
}

// ONE BATCH of staged trades (3.11 as corrected on 25 Oct 2026; the
// auditor's accepted correction plan): for each trade in turn, ONE guard
// commit saves the previous trade's decision and counts THIS trade only; its
// measurement (3.7, one decision) starts only after that commit is confirmed
// (I4: "committed", "unchanged" or "recovered" -- an outcome still unknown
// throws, so nothing is measured on a count that may not exist). Then ONE
// publication saves the last decision and publishes every decided trade of
// the batch together, from the document (3.3).
// A guard or publication that does not go through throws: the trades stay
// staged with their decisions so far, and the resume takes them again (3.6),
// without measuring or counting a decided one again (I3).
// EVERY decision handed to a commit is checked for having been SAVED (the
// second correction, 25 Oct 2026): "saved" or "already-decided" (another
// process saved one first; that one is kept and published) may continue.
// Anything else stops the batch with nothing more measured, after a note in
// lastBackfill.decisionNotSaved naming the trade and why; the run then ends
// "failed" with the same reason. Decisions already saved stay staged and are
// published by the next run without being measured again.
const DECISION_KEPT = ['saved', 'already-decided'];
// What became of the stop note, in words, from the protected save's answer.
function noteFate(note) {
  const st = note && note.status;
  if (st === 'committed' || st === 'recovered') return 'the reason is recorded in lastBackfill.decisionNotSaved';
  if (st === 'outcome-unknown' || st === 'error' || !st) return `whether the reason was recorded is NOT KNOWN (${st || 'no answer'}${note && note.why ? ': ' + note.why : ''})`;
  return `the reason could NOT be recorded (${st}${note.why ? ': ' + note.why : ''})`;
}
async function stopOnUnsavedDecision(prev, out) {
  const saved = out.result && out.result.saved;
  if (out.status === 'refused' || !saved || saved.qid !== prev.qid || !DECISION_KEPT.includes(saved.outcome)) {
    const outcome = (saved && saved.qid === prev.qid && saved.outcome) || (out.status === 'refused' ? out.why : 'no answer about it');
    // The note is a diagnostic, never a condition of stopping (the third
    // correction, 25-26 Oct 2026): noteBackfillProgress never throws, the
    // stop below always follows, and the message keeps the ORIGINAL reason
    // and says what became of the note -- recorded, not recorded (and why),
    // or not known. The note goes through the protected save like any other
    // change, so it lands whole or not at all; it cannot damage the record.
    const note = await noteBackfillProgress({ qid: prev.qid, outcome }, Q.decisionNotSavedUpdate);
    throw new Error(`the batch stopped: the decision for ${prev.qid} was not saved (${outcome}); ${noteFate(note)}`);
  }
}
async function runStagedBatch(token, entries) {
  const guards = [];
  const waits = [];
  let prev = null;
  for (const e of entries) {
    const guard = await tradeStore.protect('poison-guard', Q.poisonGuardUpdate, { payload: { prev, qid: e.qid } });
    if (prev && (SAVED.includes(guard.status) || guard.status === 'refused')) await stopOnUnsavedDecision(prev, guard);
    if (!SAVED.includes(guard.status)) throw new Error(`this trade's start could not be counted (${guard.status}${guard.why ? ': ' + guard.why : ''})`);
    guards.push(guard);
    prev = null;
    const cur = guard.result && guard.result.current;
    if (!cur || cur.outcome !== 'counted') continue;   // skipped, already decided, or decided "abandoned"
    const r = await enrichOne(token, e);
    waits.push({ qid: e.qid, decision: r.decision, waitedMs: r.waitedMs });
    prev = { qid: e.qid, decided: r.decision, trade: r.decision === 'timed-out' ? structuredClone(e) : r.trade };
  }
  const pub = await tradeStore.protect('publication', Q.publicationUpdate, { payload: { prev, qids: entries.map(e => e.qid) } });
  if (prev && (SAVED.includes(pub.status) || pub.status === 'refused')) await stopOnUnsavedDecision(prev, pub);
  if (!SAVED.includes(pub.status)) throw new Error(`the batch could not be published (${pub.status}${pub.why ? ': ' + pub.why : ''})`);
  // 3.3: a qid no longer staged publishes nothing and is noted once. When
  // NOTHING in the batch was still staged, nothing was saved, so the note is
  // its own small save.
  if (pub.status === 'unchanged' && pub.result && pub.result.notStaged.length) {
    await noteBackfillProgress({ qids: pub.result.notStaged }, (doc, fx) => {
      const lb = Object.assign({}, Q.isObjectish(doc.lastBackfill) ? doc.lastBackfill : {});
      lb.notStaged = Q.notStagedNote(lb.notStaged, fx.payload.qids);
      return { next: Object.assign({}, doc, { lastBackfill: lb }), result: { fields: ['notStaged'] } };
    });
  }
  return { guard: guards[guards.length - 1] || null, guards, publication: pub, waits };
}

// 3.6: take the trades left in staging, in batches. `first`, when given, is
// the list a staging save just returned; after it (or without it) whatever is
// still staged is read and taken too. Each trade is taken at most once per
// run, so this always ends.
async function publishStaged(token, first) {
  const seen = new Set();
  let queue = (first || []).filter(e => Q.isTagged(e));
  for (;;) {
    queue = queue.filter(e => !seen.has(e.qid));
    if (!queue.length) {
      const doc = await tradeStore.getState();
      queue = (doc.pendingStaged || []).filter(e => Q.isTagged(e) && !seen.has(e.qid));
      if (!queue.length) return seen.size;
    }
    const batch = queue.splice(0, ENRICH_BATCH);
    batch.forEach(e => seen.add(e.qid));
    await runStagedBatch(token, batch);
    await noteBackfillProgress({ phase: 'enriching', tradesEnriched: seen.size });
  }
}

// W5, THE HISTORY IMPORT'S STAGING SAVE, as a PURE update (5.5 PURITY; 3.2).
// The clock it used to read twice inside is ONE fixed timestamp now, and the
// staged list is returned rather than written to an outside variable.
function stagingUpdate(fills) {
  return (latest, fx) => {
    const atIso = new Date(fx.at).toISOString();
    const cutoverIso = latest.identityCutoverAt || atIso;
    const ambiguous = [];
    const take = notYetProcessed(fills, latest, { cutoverMs: Date.parse(cutoverIso), ambiguous });
    const m = processFills(clone(take), { openLegs: [], pending: [] });
    // M-1: a trade whose id is already waiting (visible or staged) with
    // another pair stays out.
    const q = withoutQueueCollisions([...(latest.pending || []), ...(latest.pendingStaged || [])], m.newPending);
    let fields = {}, qids = [];
    if (q.keep.length) {
      const ids = Q.issueQids(latest, q.keep.length, fx.candidateEpoch, fx.at);
      if (!ids.ok) return { refuse: ids.reason };
      fields = ids.fields; qids = ids.qids;
    }
    const staged = q.keep.map((t, i) => ({ ...t, qid: qids[i], stagedAt: atIso, stagedTries: 0 }));
    const pendingStaged = [...(latest.pendingStaged || []), ...staged];
    const have = new Set((latest.openLegs || []).map(legKey));
    // H-2: what this run could not pair, in the same change (withExceptions).
    const ex = withExceptions(latest, [...m.exceptions, ...q.incidents], evidenceAfter(m.fullyPaired, q), atIso, 'backfill');
    const next = {
      ...latest,
      ...fields,
      ...(ex !== latest.exceptions ? { exceptions: ex } : {}),
      identityCutoverAt: cutoverIso,
      openLegs: [...(latest.openLegs || []), ...m.updatedState.openLegs.filter(l => !have.has(legKey(l)))],
      pendingStaged,
      lastProcessedIds: unionIds(latest.lastProcessedIds, take.map(f => f.transactionId)),
      lastBackfill: {
        ...(latest.lastBackfill || {}),
        phase: 'enriching',
        tradesMatched: staged.length,
        freshFills: take.length,
        legacyAmbiguous: ambiguous.length ? { count: ambiguous.length, examples: ambiguous.slice(0, 5) } : null,
        stagedCount: pendingStaged.length,
      },
    };
    return { next, result: { staged: staged.map(e => ({ id: String(e.id), qid: e.qid })), fillsProcessed: take.length }, staged };
  };
}

async function runBackfill(daysBack = 365) {
  const out = await runExclusive('backfill', () => backfillOnce(daysBack), { wait: true });
  if (!out.ran) {
    console.log('A backfill is already running; not starting a second one.');
    return [];
  }
  return out.value;
}

async function backfillOnce(daysBack) {
  const start = new Date(Date.now() - daysBack * 24 * 60 * 60 * 1000);
  const now = new Date();
  const requestedFrom = start.toISOString().slice(0, 10);

  // Keep the attempt count across a resume; a run that reaches 'done'
  // clears it, so a later manual import starts from a clean slate.
  const prior = (await tradeStore.getState()).lastBackfill || {};
  await noteBackfillProgress({
    status: 'running', phase: 'asking-schwab',
    startedAt: now.toISOString(), finishedAt: null,
    daysBack, requestedFrom,
    fillsFound: null, tradesMatched: null, error: null,
    windowsAsked: null, windowsOk: null, windowsFailed: null,
    failures: [], oldestWindowWithData: null,
    attempts: prior.attempts || 0,
  });

  try {
    const token = await getValidAccessToken();
    // 3.6: trades an earlier run left staged go FIRST, before Schwab is asked
    // for anything new. Fills already marked processed are never fetched
    // again, so nothing else would ever measure them.
    await publishStaged(token, null);
    const report = {};
    const fills = await getOptionFills(
      token,
      requestedFrom,
      now.toISOString().slice(0, 10),
      report
    );

    await noteBackfillProgress({
      phase: 'matching',
      fillsFound: fills.length,
      windowsAsked: report.windowsAsked ?? null,
      windowsOk: report.windowsOk ?? null,
      windowsFailed: report.windowsFailed ?? null,
      failures: report.failures || [],
      oldestWindowWithData: report.oldestWindowWithData || null,
      unusable: report.unusable || null,
    });

    // Matched on its own, from no open legs, as before -- but SAVED as a
    // change to the record as it is now (F3). The live open legs are kept
    // and this run's still-open legs are added beside them: it used to save
    // its own empty list over them, so a position open at the time lost its
    // purchase and its sale was later thrown away as unmatched. Fills
    // handled meanwhile are skipped; the rest still go through.
    //
    // STAGED, not queued (P2, 3.2): the phone cannot see these until each
    // batch is measured and published. Fills are marked processed in this
    // same save, exactly as before.
    const staging = await withFreshEpoch(candidateEpoch => tradeStore.protect('staging', stagingUpdate(fills), { candidateEpoch }));
    if (!SAVED.includes(staging.status)) {
      // Not saved: the fills are NOT marked processed, so the next run
      // fetches them again (5.6).
      throw new Error(`the import's save did not go through (${staging.status}${staging.why ? ': ' + staging.why : ''})`);
    }
    const newPending = (staging.out && staging.out.staged) || [];

    // Worked through in batches, saving after each one: a restart costs one
    // batch, not the whole run, and the journal fills in steadily. A save
    // found already made by an earlier attempt returns no trades; they are
    // then taken from the record by publishStaged.
    await publishStaged(token, newPending);

    await noteBackfillProgress({
      status: 'done', phase: 'done',
      finishedAt: new Date().toISOString(),
      attempts: 0, resumedAutomatically: false,
    });
    return newPending;
  } catch (err) {
    await noteBackfillProgress({
      status: 'failed', phase: 'done',
      finishedAt: new Date().toISOString(),
      error: String(err.response?.data ? JSON.stringify(err.response.data) : err.message).slice(0, 300),
    });
    throw err;
  }
}

// Carries an unfinished history import on by itself.
//
// The owner should not have to keep tapping a button, and until now he
// did: a backfill that Schwab blocked, or that died when the server
// restarted, simply stopped and waited for a human. Schwab turns requests
// away when too many arrive at once -- which a year-long import can
// trigger -- and that block lifts by itself after a few minutes. There is
// no reason a person needs to be involved in waiting for it.
//
// A backfill still marked "running" long after it started is not running;
// nothing survives a restart mid-job. Both that and an outright failure
// are treated the same way: wait, then carry on.
const RETRY_WAIT_MS = 16 * 60 * 1000;   // Schwab's block lifts in about 15
const STALE_RUN_MS = 25 * 60 * 1000;    // beyond this, a "running" job is dead
const MAX_RETRIES = 8;
let resumeInFlight = false;

async function resumeBackfillIfNeeded() {
  if (resumeInFlight) return;
  const state = await tradeStore.getState();
  const b = state.lastBackfill;
  if (!b || b.status === 'done') return;

  const startedMs = b.startedAt ? Date.parse(b.startedAt) : 0;
  const stalled = b.status === 'running' && Date.now() - startedMs > STALE_RUN_MS;
  if (b.status !== 'failed' && !stalled) return;   // genuinely still working

  const attempts = b.attempts || 0;
  if (attempts >= MAX_RETRIES) return;             // stop pestering Schwab

  const lastTry = Date.parse(b.finishedAt || b.startedAt || 0) || 0;
  if (Date.now() - lastTry < RETRY_WAIT_MS) return;

  resumeInFlight = true;
  console.log(`Resuming unfinished backfill by itself (attempt ${attempts + 1} of ${MAX_RETRIES}).`);
  try {
    await noteBackfillProgress({ attempts: attempts + 1, resumedAutomatically: true });
    await runBackfill(b.daysBack || 365);
  } catch (err) {
    console.log('Automatic resume failed, will try again later:', err.message);
  } finally {
    resumeInFlight = false;
  }
}

// Runs every 5 minutes by default. Change the cron expression to taste —
// Schwab rate limits are generous enough for personal use at this interval.
// One tick of the five-minute job. A named function rather than an inline
// one so it can actually be run in a test, instead of a test reading this
// file and pattern-matching the text of it.
//
// Nothing holds the promise this returns, so nothing here may be allowed
// to escape: an unhandled failure ends the entire server, which is what
// Render's "Exited with status 1" alert means. Each half is wrapped
// separately so a failure in one still lets the other run.
async function runScheduledTick() {
  try {
    await runSyncCheck();
  } catch (err) {
    console.log('Auto-sync tick failed:', (err && err.message) || err);
  }
  // Picking up where an interrupted import left off is part of keeping
  // the journal current, not a separate thing he has to ask for.
  try {
    await resumeBackfillIfNeeded();
  } catch (err) {
    console.log('Backfill resume check failed:', (err && err.message) || err);
  }
  // Anything left waiting to be read -- after a restart, say -- starts
  // moving again without being asked.
  try {
    await require('./classifyQueue').drain();
  } catch (err) {
    console.log('Setup reading tick failed:', (err && err.message) || err);
  }
  // Its own attempt and its own catch: a warning about the sign-in
  // running out must not be skipped because collecting trades failed --
  // least of all when the reason collecting trades failed IS the sign-in
  // having run out.
  try {
    await checkSignInAndNotify();
  } catch (err) {
    console.log('Sign-in reminder tick failed:', (err && err.message) || err);
  }
  // The broker ledger, kept up to date on its own (owner, 30 Nov 2026: "Yes,
  // keep the Schwab copy up to date automatically"). At most every four hours;
  // append-only; its own attempt and its own catch, after the sync has
  // renewed the Schwab pass it needs.
  try {
    const out = await require('./ledgerAuto').maybeAutoImport();
    if (out && out.ran && out.summary && out.summary.status !== 'complete') console.log('Automatic ledger update:', out.summary.status, out.summary.reason);
  } catch (err) {
    console.log('Automatic ledger update tick failed:', (err && err.message) || err);
  }
}

function startAutoSync(intervalCron = '*/5 * * * *') {
  cron.schedule(intervalCron, runScheduledTick);
  console.log(`Auto-sync scheduled: ${intervalCron}`);
}

// enrichWithUnderlyingPrices and priceWithProvenance are exported so a test
// can run them for real, rather than a test reading this file and guessing.
// Every enrichment step is exported so the full rehearsal can run the
// REAL ones. A rehearsal that calls a copy of the pipeline proves only
// that the copy works.
module.exports = { FTFC_RULE_VERSION, startAutoSync, runScheduledTick, runSyncCheck, runBackfill, resumeBackfillIfNeeded,
                   resetSyncState, jobRunning, runExclusive, withExceptions, withoutQueueCollisions,
                   syncLandingUpdate, stagingUpdate, publishStaged, runStagedBatch, enrichOne, ITEM_WAIT, ENRICH_BATCH, P2_EVENTS,
                   noteBackfillProgress,
                   enrichWithUnderlyingPrices, priceWithProvenance,
                   enrichWithFtfc, enrichWithReplayData, enrichWithStopRule, enrichWithStrategy,
                   applyClassificationToTrade };

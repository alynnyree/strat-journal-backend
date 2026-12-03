// FTFC AT THE EXIT (owner, 2-3 Dec 2026; plan A, Gemini PASS 2026-12-03-27).
// The same reading, taken at the moment of the sale, kept BESIDE the entry
// reading. Checked: minute bars from the provider first and Schwab second
// (as for every reading); NONE after the exit -- a bar after it must never
// answer for it; blank, never guessed, when nobody has them; the entry
// reading is untouched; a trade with no sale time gets no reading.
const Module = require('module');
process.env.UPSTASH_REDIS_REST_URL = 'https://fake'; process.env.UPSTASH_REDIS_REST_TOKEN = 'fake';
const DAY = 86400000, MIN = 60000;
const ny = d => Date.parse(d + 'T05:00:00Z');          // New York midnight in winter
const days = [];
for (let t = ny('2025-01-02'); t <= ny('2026-03-06'); t += DAY) { const w = new Date(t).getUTCDay(); if (w !== 0 && w !== 6 && !new Date(t).toISOString().slice(5, 10).startsWith('01-01')) days.push(t); }
const daily = days.map((t, i) => ({ datetime: t, open: 50 + i * 0.01, high: 0, low: 0, close: 50 + i * 0.01 }));
// The exit: 5 Mar 2026, 10:00:30 New York (15:00:30Z). Session opens 14:30Z.
const EXIT = Date.parse('2026-03-05T15:00:30Z');
const PRICE = 103.5;                                   // the exact print at the exit
const minuteBars = () => {
  const out = [];
  for (let m = 0; m <= 40; m++) out.push({ datetime: Date.parse('2026-03-05T14:30:00Z') + m * MIN, open: 100 + m * 0.1, high: 0, low: 0, close: 100 + m * 0.1 + 0.05 });
  return out;                                          // runs to 15:10, past the exit on purpose
};
let schwabMinutes = 'ok', alpacaMode = 'ok', alpacaAsked = [];
let alpacaBars = minuteBars;
const origLoad = Module._load;
Module._load = function (req) {
  if (req === 'axios') return { get: async (url, o) => {
    const p = o.params;
    if (p.frequencyType === 'minute') return { data: { candles: schwabMinutes === 'ok' ? minuteBars().filter(c => c.datetime <= p.endDate) : [] } };
    if (p.frequencyType === 'daily') return { data: { candles: daily.filter(b => b.datetime <= p.endDate) } };
    if (p.frequencyType === 'weekly') return { data: { candles: [{ datetime: ny('2026-03-02'), open: 60 }] } };
    if (p.frequencyType === 'monthly') return { data: { candles: [{ datetime: ny('2026-01-02'), open: 55 }, { datetime: ny('2026-03-02'), open: 60 }] } };
    return { data: { candles: [] } };
  } };
  if (req === './alpacaClient') return {
    isReady: async () => alpacaMode !== 'off',
    fetchBars: async (sym, o) => {
      if (o.daily) return [];
      alpacaAsked.push(o);
      if (alpacaMode === 'empty') return [];
      return alpacaBars();                             // deliberately includes bars AFTER the exit
    },
  };
  return origLoad.apply(this, arguments);
};
const { getFtfcForTrade } = require('../ftfcCheck');
const cron = require('../cron');
let pass = 0, fail = 0;
const check = (l, c, d) => { if (c) { pass++; console.log('PASS:', l); } else { fail++; console.log('FAIL:', l, d === undefined ? '' : JSON.stringify(d).slice(0, 400)); } };
const INTRA = ['4H', '2H', '1H', '30m', '15m', '5m', '3m', '1m'];

(async () => {
  // E1: the provider has the minute bars (asked first, as for every reading).
  schwabMinutes = 'none'; alpacaMode = 'ok'; alpacaAsked = [];
  const a = await getFtfcForTrade('tok', 'SPY', EXIT, PRICE);
  check('E1 minute bars from the provider, asked for two days ending AT the exit', alpacaAsked.length === 1 && alpacaAsked[0].endMs === EXIT && INTRA.every(tf => a.timeframes[tf] === 'bull'), { asked: alpacaAsked, tf: a.timeframes });

  // E2: the provider is not connected -- Schwab's minute bars answer.
  alpacaMode = 'off'; schwabMinutes = 'ok';
  const b = await getFtfcForTrade('tok', 'SPY', EXIT, PRICE);
  check('E2 provider off: Schwab\'s minute bars answer, with the same readings', INTRA.every(tf => b.timeframes[tf] === a.timeframes[tf]), b.timeframes);

  // E3: the exit's own minute is missing and the provider hands back a bar
  // AFTER the exit that opens far above the price. Read from it, 1m would
  // say "bear"; with nothing after the exit, 1m has no bar and stays blank.
  alpacaMode = 'ok';
  alpacaBars = () => minuteBars().filter(c => c.datetime !== Date.parse('2026-03-05T15:00:00Z'))
    .map(c => c.datetime === Date.parse('2026-03-05T15:01:00Z') ? Object.assign({}, c, { open: 200 }) : c);
  const c = await getFtfcForTrade('tok', 'SPY', EXIT, PRICE);
  check('E3 a bar AFTER the moment never answers for it: 1m left blank, not read from 15:01', c.timeframes['1m'] === undefined, c.timeframes);
  alpacaBars = minuteBars;

  // E4: nobody has minute bars -- intraday blank (the app shows "not measured").
  alpacaMode = 'empty'; schwabMinutes = 'none';
  const d = await getFtfcForTrade('tok', 'SPY', EXIT, PRICE);
  check('E4 no minute bars anywhere: every intraday timeframe blank, none guessed', INTRA.every(tf => !d.timeframes[tf]) && d.confirmed === true, d.timeframes);
  alpacaMode = 'ok'; schwabMinutes = 'ok';

  // E6: the step itself. Kept beside the entry reading; no sale time, no reading.
  schwabMinutes = 'ok';
  const entryReading = { ftfc: { '1D': 'bear' }, ftfcRun: 1, ftfcConfirmed: false, ftfcDirection: null };
  const withExit = Object.assign({ ticker: 'SPY', exitTimestamp: EXIT, undExit: PRICE, undExitExact: true }, JSON.parse(JSON.stringify(entryReading)));
  const noExit = Object.assign({ ticker: 'SPY', exitTimestamp: null }, JSON.parse(JSON.stringify(entryReading)));
  await cron.enrichWithFtfcExit('tok', [withExit, noExit]);
  const x = withExit.ftfcExit;
  check('E6 the exit reading is stored as ftfcExit, with its rule version and the exact exit price', x && x.ruleVersion === cron.FTFC_RULE_VERSION && x.priceAtExit === PRICE && x.timeframes && typeof x.confirmed === 'boolean', x);
  check('E6 the entry reading is untouched', JSON.stringify({ ftfc: withExit.ftfc, ftfcRun: withExit.ftfcRun, ftfcConfirmed: withExit.ftfcConfirmed, ftfcDirection: withExit.ftfcDirection }) === JSON.stringify(entryReading));
  check('E6 a trade with no sale time gets no exit reading', !('ftfcExit' in noExit));
  check('E6 a confirmed run at the exit is recorded with its direction', x.confirmed === true && x.direction === 'bull' && x.run >= 4, x);

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.log('FAIL: crashed', e && e.stack); process.exit(1); });

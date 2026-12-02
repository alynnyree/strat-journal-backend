// Day, week and month in the timeframe reading (2 Dec 2026). On his phone 41
// trades came back from a re-measure with 1D, 1W, 1M, 3M and 6M blank, and
// nothing said why: Schwab's answers for those were caught and thrown away.
// Checked: a Schwab failure is kept in its own words (higherWhy); when
// Schwab gives none, the provider's own daily bars answer instead, with a
// week's and month's OPEN taken from its first trading day; and the answers
// are the same as Schwab's own weekly/monthly would give.
const Module = require('module');
process.env.UPSTASH_REDIS_REST_URL = 'https://fake'; process.env.UPSTASH_REDIS_REST_TOKEN = 'fake';
let schwabMode = 'ok', alpacaMode = 'ok', alpacaAsked = 0;
const DAY = 86400000;
// New York midnight of a date (winter: 05:00Z), as Alpaca stamps a daily bar.
const ny = d => Date.parse(d + 'T05:00:00Z');
// Trading days 2 Jan 2025 .. 6 Mar 2026, opens rising 1 a day from 100, so
// every "first trading day" open is known exactly.
const days = [];
for (let t = ny('2025-01-02'); t <= ny('2026-03-06'); t += DAY) { const w = new Date(t).getUTCDay(); if (w !== 0 && w !== 6 && !new Date(t).toISOString().slice(5, 10).startsWith('01-01')) days.push(t); }  // New Year's Day is not a trading day
const bars = days.map((t, i) => ({ datetime: t, open: 100 + i, high: 101 + i, low: 99 + i, close: 100.5 + i }));
const openOn = d => bars.find(b => b.datetime === ny(d)).open;
const origLoad = Module._load;
Module._load = function (req) {
  if (req === 'axios') return { get: async (url, o) => {
    const p = o.params;
    if (schwabMode === 'refuse' && p.frequencyType !== 'minute') { const e = new Error('Request failed with status code 429'); e.response = { status: 429 }; throw e; }
    if (schwabMode === 'empty' && p.frequencyType !== 'minute') return { data: { candles: [] } };
    if (p.frequencyType === 'daily') return { data: { candles: bars.filter(b => b.datetime <= p.endDate) } };
    if (p.frequencyType === 'weekly') return { data: { candles: [{ datetime: ny('2026-03-02'), open: openOn('2026-03-02') }] } };
    if (p.frequencyType === 'monthly') return { data: { candles: [{ datetime: ny('2026-01-02'), open: openOn('2026-01-02') }, { datetime: ny('2026-03-02'), open: openOn('2026-03-02') }] } };
    return { data: { candles: [] } };
  } };
  if (req === './alpacaClient') return {
    isReady: async () => alpacaMode !== 'off',
    fetchBars: async (sym, o) => {
      if (!o.daily) return [];
      alpacaAsked++;
      if (alpacaMode === 'empty') return [];
      return bars.filter(b => b.datetime >= o.startMs && b.datetime <= o.endMs);
    },
  };
  return origLoad.apply(this, arguments);
};
const { getFtfcForTrade } = require('../ftfcCheck');
let pass = 0, fail = 0;
const check = (l, c, d) => { if (c) { pass++; console.log('PASS:', l); } else { fail++; console.log('FAIL:', l, d === undefined ? '' : JSON.stringify(d).slice(0, 300)); } };

(async () => {
  // Entry 5 Mar 2026 15:00Z (10:00 New York), exact price given.
  const at = Date.parse('2026-03-05T15:00:00Z');
  const price = openOn('2026-03-05') + 0.5;   // above the day's open
  schwabMode = 'ok';
  const a = await getFtfcForTrade('tok', 'SPY', at, price);
  check('H1 Schwab answering: day, week, month, 3M, 6M all read, from Schwab', ['1D', '1W', '1M', '3M', '6M'].every(k => a.timeframes[k]) && a.higherFrom === 'schwab' && !Object.keys(a.higherWhy).length, a);
  check('H1 Alpaca not asked when Schwab answered', alpacaAsked === 0);

  schwabMode = 'refuse';
  const b = await getFtfcForTrade('tok', 'SPY', at, price);
  check('H2 Schwab refusing: its own words are kept for each series', /429/.test(b.higherWhy.daily || '') && /429/.test(b.higherWhy.weekly || '') && /429/.test(b.higherWhy.monthly || ''), b.higherWhy);
  check('H3 and the provider\'s daily bars answer instead: all five read', ['1D', '1W', '1M', '3M', '6M'].every(k => b.timeframes[k]) && /alpaca/.test(b.higherFrom), b);
  check('H4 the answers equal what Schwab\'s own series gave', ['1D', '1W', '1M', '3M', '6M'].every(k => a.timeframes[k] === b.timeframes[k]), { a: a.timeframes, b: b.timeframes });

  // A price between the week's open and the month's open: the two disagree,
  // so a wrong grouping would show.
  const mid = (openOn('2026-03-02') + openOn('2026-03-05')) / 2 - 0.25;  // above Mon open? Mon < Thu; choose below Thu open, above Mon open
  const c = await getFtfcForTrade('tok', 'SPY', at, mid);
  check('H5 week bar opens on the Monday (2 Mar), day bar on 5 Mar: bull on the week, bear on the day', c.timeframes['1W'] === 'bull' && c.timeframes['1D'] === 'bear', c.timeframes);
  const q = await getFtfcForTrade('tok', 'SPY', at, openOn('2026-01-02') - 1);
  check('H6 quarter and half-year open on 2 Jan (first trading day): below it is bear on both', q.timeframes['3M'] === 'bear' && q.timeframes['6M'] === 'bear' && q.timeframes['1M'] === 'bear', q.timeframes);

  schwabMode = 'empty'; alpacaMode = 'empty';
  const d = await getFtfcForTrade('tok', 'SPY', at, price);
  check('H7 nothing anywhere: blanks, each with its reason, never a guess', ['1D', '1W', '1M'].every(k => d.timeframes[k] === undefined) && /no candles/.test(d.higherWhy.daily) && /no daily bars/.test(d.higherWhy.alpaca) && d.higherFrom === 'none', d);
  alpacaMode = 'off';
  const e = await getFtfcForTrade('tok', 'SPY', at, price);
  check('H8 Alpaca not connected: said so', /not connected/.test(e.higherWhy.alpaca || ''), e.higherWhy);
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.log('FAIL: crashed', e && e.stack); process.exit(1); });

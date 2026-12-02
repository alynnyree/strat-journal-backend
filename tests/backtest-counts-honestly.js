// Backtesting (his goal list, "Additional A"). Nothing checked it before
// 2 Dec 2026. Hand-made candles with known answers, so every count can be
// worked out by hand:
//   B1-B9  each of his nine setups is found where it is, and only there;
//   S1     a bar that touches both the stop and the target counts as STOPPED
//          (the honest assumption: a candle cannot say which came first);
//   S2-S4  target, stop and running out of bars are scored in R as stated;
//   U1     the summary's counts add up.
const { stratNumber, numberBars, DETECTORS, SETUP_KEYS, simulate, summarise } = require('../backtest');
let pass = 0, fail = 0;
const check = (l, c, d) => { if (c) { pass++; console.log('PASS:', l); } else { fail++; console.log('FAIL:', l, d === undefined ? '' : JSON.stringify(d).slice(0, 300)); } };
const bar = (o, h, l, c, i = 0) => ({ datetime: Date.parse('2026-06-04T14:00:00Z') + i * 300000, open: o, high: h, low: l, close: c });
// Build bars from a compact list of [high, low] (open/close mid unless given).
const seq = list => numberBars(list.map((x, i) => bar(x[2] ?? (x[0] + x[1]) / 2, x[0], x[1], x[3] ?? (x[0] + x[1]) / 2, i)));
const found = (name, b) => { const out = []; for (let i = 2; i < b.length; i++) { const d = DETECTORS[name](b, i); if (d) out.push([i, d]); } return out; };

check('B0 the nine setups, by his names', SETUP_KEYS.length === 9 && ['2-1-2 Continuation', '2-1-2 Reversal', '3-1-2 Reversal', '2-2 Continuation', '2-2 Reversal', '3-2-2 Reversal', '1-2-2 Rev Strat', '1 Bar Rev Strat', 'PMG'].every(k => SETUP_KEYS.includes(k)), SETUP_KEYS);
check('B0 bar numbers: inside 1, one side 2 (up/down), both sides 3', stratNumber(bar(0, 10, 5, 0), bar(0, 11, 4, 0)).n === 1 && stratNumber(bar(0, 12, 5, 0), bar(0, 11, 4, 0)).dir === 'up' && stratNumber(bar(0, 10, 3, 0), bar(0, 11, 4, 0)).dir === 'down' && stratNumber(bar(0, 12, 3, 0), bar(0, 11, 4, 0)).n === 3);
// 2U, 1, 2U  -> 2-1-2 Continuation up at index 3
let b = seq([[10, 9], [11, 9.5], [10.8, 9.8], [11.5, 10]]);
check('B1 2U-1-2U is a 2-1-2 Continuation, long, at the third bar', JSON.stringify(found('2-1-2 Continuation', b)) === '[[3,"up"]]' && !found('2-1-2 Reversal', b).length, found('2-1-2 Continuation', b));
b = seq([[10, 9], [11, 9.5], [10.8, 9.8], [10.5, 9.5]]);
check('B2 2U-1-2D is a 2-1-2 Reversal, short', JSON.stringify(found('2-1-2 Reversal', b)) === '[[3,"down"]]', found('2-1-2 Reversal', b));
b = seq([[10, 9], [11, 8], [10.5, 8.5], [11.2, 9]]);
check('B3 3-1-2U is a 3-1-2 Reversal', JSON.stringify(found('3-1-2 Reversal', b)) === '[[3,"up"]]', found('3-1-2 Reversal', b));
b = seq([[10, 9], [11, 9.5], [12, 10]]);
check('B4 2U-2U is a 2-2 Continuation', JSON.stringify(found('2-2 Continuation', b)) === '[[2,"up"]]', found('2-2 Continuation', b));
b = seq([[10, 9], [11, 9.5], [10.8, 9.2]]);
check('B5 2U-2D is a 2-2 Reversal, short', JSON.stringify(found('2-2 Reversal', b)) === '[[2,"down"]]', found('2-2 Reversal', b));
b = seq([[10, 9], [11, 8], [11.5, 8.5], [11.2, 8.2]]);
check('B6 3-2U-2D is a 3-2-2 Reversal', JSON.stringify(found('3-2-2 Reversal', b)) === '[[3,"down"]]', found('3-2-2 Reversal', b));
b = seq([[10, 9], [9.8, 9.2], [9.7, 9.0], [10.2, 9.3]]);
check('B7 1-2D-2U is a 1-2-2 Rev Strat, long', JSON.stringify(found('1-2-2 Rev Strat', b)) === '[[3,"up"]]', found('1-2-2 Rev Strat', b));
b = seq([[10, 9], [10, 9], [10.5, 9.4]]);
check('B8 1 Bar Rev Strat: trades back to the halfway point, then takes out the high', found('1 Bar Rev Strat', b).some(x => x[0] === 2 && x[1] === 'up'), found('1 Bar Rev Strat', b));
b = seq([[20, 15], [19, 14], [18, 13], [17, 12], [16, 11], [15, 10], [15.5, 10.5]]);
check('B9 PMG: five lower highs, then a higher high, is long', found('PMG', b).some(x => x[0] === 6 && x[1] === 'up'), found('PMG', b));

// Simulation: long from 100, stop 99 (1 R = 1), target 2R = 102.
const bars = [bar(100, 100.5, 99.5, 100, 0)];
let r = simulate([bar(100, 102.5, 98.5, 100, 0)], 0, 'up', 100, 99, 2, 5);
check('S1 one bar touching both stop and target counts as STOPPED (-1R)', r.outcome === 'stop' && r.r === -1, r);
r = simulate([bar(100, 100.5, 99.5, 100, 0), bar(100, 102.2, 99.6, 102, 1)], 0, 'up', 100, 99, 2, 5);
check('S2 the target reached first: +2R', r.outcome === 'target' && r.r === 2 && r.barsHeld === 2, r);
r = simulate([bar(100, 100.5, 99.5, 100, 0), bar(100, 100.4, 98.9, 99, 1)], 0, 'up', 100, 99, 2, 5);
check('S3 the stop reached first: -1R', r.outcome === 'stop' && r.r === -1, r);
r = simulate([bar(100, 100.5, 99.5, 100.3, 0), bar(100, 100.8, 99.6, 100.5, 1)], 0, 'up', 100, 99, 2, 1);
check('S4 running out of bars: scored at the last close (+0.5R), not thrown away', r.outcome === 'timeout' && r.r === 0.5, r);
r = simulate([bar(100, 101, 96.9, 97, 0)], 0, 'down', 100, 101.5, 2, 5);
check('S5 a short: risk 1.5, target 3 below at 97, reached: +2R', r.outcome === 'target' && r.r === 2, r);
check('S6 no risk (stop at entry): not a trade', simulate(bars, 0, 'up', 100, 100, 2, 5) === null);
const s = summarise([{ r: 2, outcome: 'target' }, { r: -1, outcome: 'stop' }, { r: -1, outcome: 'stop' }, { r: 0.5, outcome: 'timeout' }, { r: 0, outcome: 'timeout' }], 2);
check('U1 the summary adds up: 2 wins, 2 losses, 1 scratch, total +0.5R, average +0.1R', s.occurrences === 5 && s.wins === 2 && s.losses === 2 && s.scratches === 1 && s.totalR === 0.5 && s.avgR === 0.1 && s.hitTarget === 1 && s.stoppedOut === 2 && s.ranOut === 2, s);
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

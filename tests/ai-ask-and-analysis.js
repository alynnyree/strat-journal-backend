// "Ask the AI about your journal" and the AI analyst fix (owner, 2 Dec 2026).
// The network is stood in for; the check reads the prompt the model ACTUALLY
// receives. Checked: the analysis is sent the AFTER-FEE money and never the
// before-fee figure, plus the play, timeframe direction and realized R:R;
// /ai/ask answers at once with an id and the answer is collected; a Gemini
// failure is reported in its own words.
const Module = require('module');
process.env.GEMINI_API_KEY = 'test-key'; process.env.APP_SECRET = 'right-key';
process.env.UPSTASH_REDIS_REST_URL = 'https://fake'; process.env.UPSTASH_REDIS_REST_TOKEN = 'fake';
const prompts = [];
let geminiMode = 'ok', delayMs = 0;
const origLoad = Module._load;
Module._load = function (request) {
  if (request === 'axios') {
    const post = async (url, body) => {
      prompts.push(body.contents[0].parts[0].text);
      if (delayMs) await new Promise(r => setTimeout(r, delayMs));
      if (geminiMode === 'fail') { const e = new Error('Request failed with status code 503'); e.response = { status: 503, data: { error: { message: 'overloaded' } } }; throw e; }
      const isAsk = /answer a trader's question/.test(prompts[prompts.length - 1]);
      const obj = isAsk ? { answer: 'FTFC Direction Play made $12.00 after fees over 2 trades.', couldAnswer: true } : { summary: 's', insights: [] };
      return { data: { candidates: [{ content: { parts: [{ text: JSON.stringify(obj) }] }, finishReason: 'STOP' }] } };
    };
    return { post, get: async () => ({ data: {} }), create: () => ({ post, get: async () => ({ data: {} }) }) };
  }
  return origLoad.apply(this, arguments);
};
const { runPortfolioAnalysis } = require('../aiClient');
let pass = 0, fail = 0;
const check = (l, c, d) => { if (c) { pass++; console.log('PASS:', l); } else { fail++; console.log('FAIL:', l, d === undefined ? '' : JSON.stringify(d).slice(0, 300)); } };
const T = (o) => Object.assign({ ticker: 'SPY', dir: 'Long', strat: '2-2 Reversal', play: 'FTFC Direction Play', entryDate: '2026-06-04', exitDate: '2026-06-04',
  optEntry: 1, optExit: 1.2, pnlDollar: 20, pnlNet: 18.68, ftfcDirection: 'bull', ftfcRun: 5, ftfcConfirmed: true, realizedRR: 1.5, winLoss: 'Win' }, o);

(async () => {
  await runPortfolioAnalysis([T({}), T({ pnlNet: null, pnlDollar: 40 }), T({}), T({}), T({ mistakes: ['early'], rulesFollowed: false, feeling: 'rushed' })]);
  const p = prompts[prompts.length - 1];
  const data = JSON.parse(p.slice(p.indexOf('['), p.indexOf('\n\nMoney:')));
  check('A1 the analysis is sent the after-fee money', data[0].afterFees === 18.68);
  check('A2 and never the before-fee figure', !/pnlDollar/.test(p) && data.every(d => !('pnlDollar' in d)));
  check('A3 an unknown after-fee figure is sent as null, and the prompt says to leave it out', data[1].afterFees === null && /null has no known result: leave it out/.test(p));
  check('A4 the play, timeframe direction and realized R:R are sent', data[0].play === 'FTFC Direction Play' && data[0].ftfcDirection === 'bull' && data[0].realizedRR === 1.5);
  check('A5 his own review is sent, and "not answered" stays null', data[4].feeling === 'rushed' && data[4].rulesFollowed === false && data[0].rulesFollowed === null);
  check('A6 it is asked which of his three plays pays', /Which of his three plays pays best/.test(p));

  // /ai/ask through the real router.
  const express = require('express');
  const app = express(); app.use(express.json({ limit: '16mb' })); app.use('/ai', require('../aiRoutes'));
  const srv = app.listen(0); await new Promise(r => srv.once('listening', r));
  const base = `http://127.0.0.1:${srv.address().port}/ai`;
  const H = { 'Content-Type': 'application/json', Authorization: 'Bearer right-key' };
  delayMs = 400;
  let t0 = Date.now();
  let r = await fetch(base + '/ask', { method: 'POST', headers: H, body: JSON.stringify({ question: 'Which play pays?', trades: [{ play: 'FTFC Direction Play', afterFees: 12 }] }) });
  let j = await r.json();
  check('Q1 a question is answered AT ONCE with an id (the AI still thinking)', r.status === 200 && /^[0-9a-f]{18}$/.test(j.id) && Date.now() - t0 < 300, { status: r.status, ms: Date.now() - t0 });
  let s = await (await fetch(base + '/ask/' + j.id, { headers: H })).json();
  check('Q2 while thinking it says so', s.status === 'working');
  await new Promise(r => setTimeout(r, 700));
  s = await (await fetch(base + '/ask/' + j.id, { headers: H })).json();
  check('Q3 then the answer is collected', s.status === 'done' && /\$12\.00/.test(s.answer) && s.couldAnswer === true, s);
  check('Q4 the AI was told to use only the data and after-fee money', /using ONLY the data below/.test(prompts[prompts.length - 1]) && /afterFees/.test(prompts[prompts.length - 1]));
  geminiMode = 'fail'; delayMs = 0;
  j = await (await fetch(base + '/ask', { method: 'POST', headers: H, body: JSON.stringify({ question: 'x', trades: [] }) })).json();
  await new Promise(r => setTimeout(r, 4500));
  s = await (await fetch(base + '/ask/' + j.id, { headers: H })).json();
  check('Q5 a Gemini failure comes back as failed, in its own words', s.status === 'failed' && /503|overloaded/.test(s.reason || ''), s);
  s = await (await fetch(base + '/ask/unknownid123', { headers: H })).json();
  check('Q6 an unknown id says the service no longer has it (a restart), never hangs', s.status === 'failed' && /restarted/.test(s.reason));
  r = await fetch(base + '/ask', { method: 'POST', headers: H, body: JSON.stringify({ question: '', trades: [] }) });
  check('Q7 no question: refused with a reason', r.status === 400 && /no question/.test((await r.json()).reason));
  r = await fetch(base + '/ask', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ question: 'x', trades: [] }) });
  check('Q8 without the app key: refused', r.status === 401 || r.status === 403);
  srv.close();
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.log('FAIL: crashed', e && e.stack); process.exit(1); });

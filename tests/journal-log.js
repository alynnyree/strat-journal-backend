// The journal's permanent change log, against a REAL Redis: every entry kept
// once (a resend is recognised, never stored twice), in order, nothing ever
// edited or removed, bad entries refused with a reason.
const { realRedis, connect } = require('./lib/realRedis');
process.env.APP_SECRET = process.env.APP_SECRET || 'test-secret';
const L = require('../journalLog');
let pass = 0, fail = 0;
const check = (l, c, d) => { if (c) { pass++; console.log('PASS:', l); } else { fail++; console.log('FAIL:', l, d === undefined ? '' : JSON.stringify(d).slice(0, 300)); } };
(async () => {
  let server;
  try { server = await realRedis(); } catch (e) { console.log('FAIL: a real Redis server is required:', e.message); process.exit(1); }
  if (server.skipped) { console.log('SKIPPED: ' + server.skipped); process.exit(0); }
  const r = await connect(server.url);
  await r.flushdb();
  await r.set('trades:state', 'SENTINEL');
  const wrapped = {
    set: (k, v, o) => r.set(k, v, o), rpush: (k, v) => r.rpush(k, v), llen: k => r.cmd('LLEN', k),
    lrange: (k, a, b) => r.lrange(k, a, b), mget: (...ks) => r.cmd('MGET', ...ks),
  };
  L.useStore(wrapped);
  const e = (id, kind = 'changed', extra = {}) => Object.assign({ id, at: '2026-12-02T10:00:00Z', kind, tradeId: 't1', changes: { mistakes: { before: null, after: ['early'] } } }, extra);
  let out = await L.record([e('entry-0001', 'added'), e('entry-0002'), e('entry-0003', 'removed')]);
  check('J1 three entries accepted', out.accepted.length === 3 && !out.already.length && !out.refused.length, out);
  out = await L.record([e('entry-0002'), e('entry-0004')]);
  check('J2 a resent entry is recognised, not stored twice; the new one is kept', JSON.stringify(out.already) === '["entry-0002"]' && JSON.stringify(out.accepted) === '["entry-0004"]', out);
  out = await L.record([e('entry-0002', 'changed', { changes: { pnlNet: { before: 1, after: 999 } } })]);
  const kept = JSON.parse(await r.get(L.ENTRY('entry-0002')));
  check('J3 a resend with different content never rewrites the original', out.already.length === 1 && kept.changes.mistakes && !kept.changes.pnlNet, kept);
  out = await L.record([{ id: 'x', kind: 'changed' }, e('entry-0005', 'deleted-everything'), e('entry-0006', 'changed', { changes: { big: 'x'.repeat(30000) } })]);
  check('J4 a bad id, an unknown kind and an oversized entry are refused with reasons', out.refused.length === 3 && out.refused.every(x => x.why), out);
  const rec = await L.recent(10);
  check('J5 the list holds each entry once, newest first', rec.total === 4 && rec.entries.map(x => x.id).join() === 'entry-0004,entry-0003,entry-0002,entry-0001', rec);
  check('J6 the trade queue is never touched', (await r.get('trades:state')) === 'SENTINEL');
  const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'journalLog.js'), 'utf8');
  check('J7 nothing in it can delete, trim or overwrite', !/\b(del|ltrim|lrem|lset|hdel|getdel|expire|flush)\s*\(/i.test(src) && !/router\.(delete|put|patch)\(/.test(src));
  r.close(); server.stop();
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.log('FAIL: crashed', e && e.stack); process.exit(1); });

// ONE JOURNAL ON ALL HIS DEVICES, the service's shared list (plan B), against
// a REAL Redis: each entry kept once and listed once, in the order received,
// read back from any position, nothing ever edited or removed, bad entries
// refused with a reason, and nothing else in storage touched.
const { realRedis, connect } = require('./lib/realRedis');
process.env.APP_SECRET = process.env.APP_SECRET || 'test-secret';
const S = require('../journalSync');
let pass = 0, fail = 0;
const check = (l, c, d) => { if (c) { pass++; console.log('PASS:', l); } else { fail++; console.log('FAIL:', l, d === undefined ? '' : JSON.stringify(d).slice(0, 300)); } };
(async () => {
  let server;
  try { server = await realRedis(); } catch (e) { console.log('FAIL: a real Redis server is required:', e.message); process.exit(1); }
  if (server.skipped) { console.log('SKIPPED: ' + server.skipped); process.exit(0); }
  const r = await connect(server.url);
  await r.flushdb();
  await r.set('trades:state', 'SENTINEL'); await r.set('journallog:list', 'SENTINEL');
  let lostAppend = false;
  const wrapped = {
    set: (k, v, o) => r.set(k, v, o), get: k => r.get(k), llen: k => r.cmd('LLEN', k),
    rpush: (k, v) => { if (lostAppend) { lostAppend = false; throw new Error('restart in between'); } return r.rpush(k, v); },
    lrange: (k, a, b) => r.lrange(k, a, b), mget: (...ks) => r.cmd('MGET', ...ks),
  };
  S.useStore(wrapped);
  const PHONE = 'device-phone-0001', MAC = 'device-mac-00001';
  const put = (id, tradeId, fields) => ({ id, at: '2026-12-03T10:00:00Z', kind: 'put', tradeId, fields });

  let out = await S.push([put('entry-0001', 't1', { notes: 'a' }), put('entry-0002', 't2', { notes: 'b' })], PHONE);
  check('S1 two entries accepted and listed', out.accepted.length === 2 && out.total === 2, out);
  out = await S.push([put('entry-0002', 't2', { notes: 'CHANGED' }), { id: 'entry-0003', kind: 'remove', tradeId: 't1' }], MAC);
  const kept = JSON.parse(await r.get(S.ENTRY('entry-0002')));
  check('S2 a resend is recognised and never rewrites the original; a removal is an entry, not an erasure', JSON.stringify(out.already) === '["entry-0002"]' && kept.fields.notes === 'b' && out.total === 3, { out, kept });
  let p = await S.pull(0);
  check('S3 read back in the order received, each with its position and device', p.entries.map(e => e.id + '@' + e.seq + ':' + e.device.slice(7, 10)).join() === 'entry-0001@0:pho,entry-0002@1:pho,entry-0003@2:mac' && p.next === 3, p);
  p = await S.pull(2);
  check('S4 asking from a position returns only what came after', p.entries.length === 1 && p.entries[0].id === 'entry-0003' && p.next === 3, p);
  p = await S.pull(3);
  check('S5 nothing new: an empty answer, and the same position back', p.entries.length === 0 && p.next === 3 && p.total === 3, p);
  // A restart between keeping an entry and listing it: the resend lists it.
  lostAppend = true;
  await S.push([put('entry-0004', 't3', { notes: 'c' })], PHONE).catch(() => {});
  check('S6 kept but not listed after a failure part-way', (await S.pull(0)).total === 3);
  out = await S.push([put('entry-0004', 't3', { notes: 'c' })], PHONE);
  p = await S.pull(0);
  check('S7 the resend lists it exactly once', p.total === 4 && p.entries.filter(e => e.id === 'entry-0004').length === 1, p);
  out = await S.push([put('entry-0004', 't3', { notes: 'c' })], PHONE);
  check('S8 a further resend lists nothing more', (await S.pull(0)).total === 4);
  out = await S.push([{ id: 'x', kind: 'put', tradeId: 't', fields: {} }, put('entry-0005', 't', null), { id: 'entry-0006', kind: 'erase-all', tradeId: 't' }, put('entry-0007', 't', { big: 'x'.repeat(30000) })], PHONE);
  check('S9 a bad id, a put without fields, an unknown kind and an oversized entry are refused with reasons', out.refused.length === 4 && out.refused.every(x => x.why), out);
  out = await S.push([put('entry-0008', 't', { a: 1 })], 'bad');
  check('S10 no valid device id: refused', out.refused.length === 1 && /device/.test(out.refused[0].why), out);
  check('S11 the trade queue and the change log are never touched', (await r.get('trades:state')) === 'SENTINEL' && (await r.get('journallog:list')) === 'SENTINEL');
  const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'journalSync.js'), 'utf8');
  check('S12 nothing in it can delete, trim or overwrite', !/\b(del|ltrim|lrem|lset|hdel|getdel|expire|flush)\s*\(/i.test(src) && !/router\.(delete|put|patch)\(/.test(src));
  const api = require('fs').readFileSync(require('path').join(__dirname, '..', 'api.js'), 'utf8');
  check('S13 its routes sit behind the app key (mounted after requireAppKey)', api.indexOf('router.use(requireAppKey)') > -1 && api.indexOf("require('./journalSync').router") > api.indexOf('router.use(requireAppKey)'));
  r.close(); server.stop();
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.log('FAIL: crashed', e && e.stack); process.exit(1); });

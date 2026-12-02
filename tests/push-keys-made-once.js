// The pop-up's notification keys, made by the service itself (owner, 2 Dec
// 2026: work the project through without stopping him for anything that is
// not necessary). Against a REAL Redis: two copies starting at once must end
// with ONE pair; a pair, once made, is never replaced; settings on Render
// still win; and a failure says why.
const { realRedis, connect } = require('./lib/realRedis');
process.env.APP_SECRET = process.env.APP_SECRET || 'test-secret';
delete process.env.VAPID_PUBLIC_KEY; delete process.env.VAPID_PRIVATE_KEY;

let pass = 0, fail = 0;
const check = (l, c, d) => { if (c) { pass++; console.log('PASS:', l); } else { fail++; console.log('FAIL:', l, d === undefined ? '' : JSON.stringify(d).slice(0, 300)); } };
const fresh = () => { delete require.cache[require.resolve('../purchases')]; return require('../purchases'); };

(async () => {
  let server;
  try { server = await realRedis(); } catch (e) { console.log('FAIL: a real Redis server is required:', e.message); process.exit(1); }
  if (server.skipped) { console.log('SKIPPED: ' + server.skipped); process.exit(0); }
  const r = await connect(server.url), r2 = await connect(server.url);
  await r.flushdb();

  // Two copies of the service, starting at the same moment.
  const A = fresh(); A.useStore(r);
  const B = fresh(); B.useStore(r2);
  const [a, b] = await Promise.all([A.loadVapid(), B.loadVapid()]);
  check('K1 with nothing set, the service makes a pair itself', a && a.pub && a.priv && a.from === 'storage', a && { from: a.from });
  check('K2 two copies starting at once end with ONE pair', a && b && a.pub === b.pub && a.priv === b.priv);
  const saved = JSON.parse(await r.get('push:vapid'));
  check('K3 the pair is kept in storage', saved.pub === a.pub);
  check('K4 the subject is a real https address (Apple refuses some others)', /^https:\/\//.test(a.subject));

  const C = fresh(); C.useStore(r);
  const c = await C.loadVapid();
  check('K5 after a restart the SAME pair is read back, never replaced', c.pub === a.pub && c.priv === a.priv);
  check('K6 the details line says where the keys came from', C.stats().notificationsSetUp === true && C.stats().notificationKeysFrom === 'storage');

  process.env.VAPID_PUBLIC_KEY = 'pub-from-render'; process.env.VAPID_PRIVATE_KEY = 'priv-from-render';
  const D = fresh(); D.useStore(r);
  const d = await D.loadVapid();
  check('K7 keys set on Render still win', d.pub === 'pub-from-render' && d.from === 'settings');
  check('K8 and the stored pair is left untouched', JSON.parse(await r.get('push:vapid')).pub === a.pub);
  delete process.env.VAPID_PUBLIC_KEY; delete process.env.VAPID_PRIVATE_KEY;

  await r.set('push:vapid', '{not json');
  const E = fresh(); E.useStore(r);
  const e = await E.loadVapid();
  check('K9 an unreadable stored pair is NOT replaced, and says why', e === null && /could not be read/.test(E.stats().notificationKeysProblem || '') && (await r.get('push:vapid')) === '{not json', E.stats());

  const F = fresh(); F.useStore({ get: async () => { throw new Error('storage hiccup'); }, set: async () => 'OK' });
  const f = await F.loadVapid();
  check('K10 a storage failure is reported in its own words', f === null && /storage hiccup/.test(F.stats().notificationKeysProblem || ''));

  r.close(); r2.close(); server.stop();
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.log('FAIL: crashed', e && e.stack); process.exit(1); });

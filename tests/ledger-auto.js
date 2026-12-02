// THE BROKER LEDGER KEPT UP TO DATE AUTOMATICALLY, AND READ BY THE DAILY
// JOURNAL CHECK (owner, 30 Nov 2026: "Yes, keep the Schwab copy up to date
// automatically"; "I want to continue on with the daily check of the journal
// against Schwab").
//   A  when the automatic update runs, how far back it asks, and how far the
//      ledger is then known to be complete ("covered through");
//   B  the real import asked for only the recent days, and still append-only;
//   C  the fills handed to the app are Schwab's own values, untouched, and
//      reading them writes nothing.
const Module = require('module');
process.env.UPSTASH_REDIS_REST_URL = 'https://fake';
process.env.UPSTASH_REDIS_REST_TOKEN = 'fake';
setTimeout(() => { console.log('FAIL: this check stalled'); process.exit(1); }, 120000).unref();

const DAY = 86400000;
const tick = () => new Promise(r => setImmediate(r));
const globToRe = g => new RegExp('^' + g.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$');
// Create-only SET NX emulated; every write counted.
function fakeRedis() {
  const db = new Map();
  const r = {
    db, writes: [], failGet: false,
    async get(k) { await tick(); if (r.failGet) throw new Error('storage hiccup'); return db.has(k) ? JSON.parse(db.get(k)) : null; },
    async mget(...ks) { await tick(); return ks.map(k => (db.has(k) ? JSON.parse(db.get(k)) : null)); },
    async set(k, v, o) { await tick(); if (o && o.nx && db.has(k)) return null; r.writes.push(k); db.set(k, JSON.stringify(v)); return 'OK'; },
    async lpush(k, v) { await tick(); r.writes.push(k); const l = db.has(k) ? JSON.parse(db.get(k)) : []; l.unshift(v); db.set(k, JSON.stringify(l)); return l.length; },
    async lrange(k, a, b) { await tick(); const l = db.has(k) ? JSON.parse(db.get(k)) : []; return l.slice(a, b === -1 ? undefined : b + 1); },
    async scan(c, o) { await tick(); const re = globToRe(o.match || '*'); return ['0', [...db.keys()].filter(k => re.test(k))]; },
  };
  for (const m of ['del', 'hset', 'hdel', 'rpush', 'rpop', 'ltrim', 'incr', 'expire', 'sadd', 'getdel', 'eval'])
    r[m] = async k => { r.writes.push('UNEXPECTED-' + m + ' ' + k); return 'OK'; };
  return r;
}

// The archive and the Schwab pass, faked; everything else is the real code.
const bucket = new Map();
const origLoad = Module._load;
Module._load = function (request) {
  if (request === './tokenStore') return { getTokens: async () => ({ access_token: 'a', expires_at: Date.now() + 600000 }) };
  if (request === './ledgerArchive') return {
    ready: () => true, BASE: 'broker-ledger-archive/v1/',
    recordKey: (id, fp) => `broker-ledger-archive/v1/records/${id}/${fp}.json`,
    putResponse: async (importId, w) => { const k = `resp/${importId}/${w.from}`; bucket.set(k, 1); return k; },
    putRecord: async (k) => { if (bucket.has(k)) return 'exists'; bucket.set(k, 1); return 'written'; },
    putManifest: async (importId) => 'manifest/' + importId,
    listRecordKeys: async () => new Set([...bucket.keys()].filter(k => k.includes('/records/'))),
  };
  return origLoad.apply(this, arguments);
};

const ledgerAuto = require('../ledgerAuto');
const brokerLedger = require('../brokerLedger');
const { readOptionFills } = require('../ledgerFills');
const { record, entry } = require('./lib/ledgerFixture');

let pass = 0, fail = 0;
const check = (l, c, d) => { if (c) { pass++; console.log('PASS:', l); } else { fail++; console.log('FAIL:', l, d === undefined ? '' : JSON.stringify(d).slice(0, 300)); } };

(async () => {
  // ---------- A: when it runs, and coverage ----------
  {
    const r = fakeRedis();
    const NOW = Date.parse('2026-11-30T15:00:00Z');
    const calls = [];
    let stateSeenByImport = null;
    const okImport = async o => { calls.push(o); stateSeenByImport = JSON.parse(r.db.get(ledgerAuto.STATE_KEY)); return { status: 'complete', importId: 'i' + calls.length, startedAt: new Date(o.now).toISOString(), finishedAt: new Date(o.now + 1000).toISOString(), records: { inserted: 3, revisions: 0 }, windows: { refused: 0 } }; };

    let out = await ledgerAuto.maybeAutoImport({ redis: r, now: NOW, importFn: okImport });
    check('A1 with nothing covered yet, the first run asks for the whole history (3650 days)', out.ran && calls[0].days === 3650 && calls[0].trigger === 'automatic', calls[0]);
    check('A2 the attempt is recorded BEFORE the import runs (a killed run is not retried every 5 minutes)', stateSeenByImport && stateSeenByImport.lastAttemptAt === new Date(NOW).toISOString());
    check('A3 a complete run sets "covered through" to the moment it started', out.state.coveredThrough === new Date(NOW).toISOString(), out.state);

    out = await ledgerAuto.maybeAutoImport({ redis: r, now: NOW + 3 * 3600000, importFn: okImport });
    check('A4 within four hours it does not run again', !out.ran && calls.length === 1 && /4 hours/.test(out.why));

    out = await ledgerAuto.maybeAutoImport({ redis: r, now: NOW + 5 * 3600000, importFn: okImport });
    check('A5 after four hours it runs, re-asking the last 45 days', out.ran && calls[1].days === 45, calls[1]);
    check('A6 and coverage moves forward', out.state.coveredThrough === new Date(NOW + 5 * 3600000).toISOString());

    const LATER = NOW + 5 * 3600000 + 60 * DAY;
    out = await ledgerAuto.maybeAutoImport({ redis: r, now: LATER, importFn: okImport });
    check('A7 after 60 days with nothing run, it reaches back to the last covered moment plus two days (62), leaving no gap', calls[2].days === 62 && out.state.coveredThrough === new Date(LATER).toISOString(), calls[2]);

    const before = out.state.coveredThrough;
    out = await ledgerAuto.maybeAutoImport({ redis: r, now: LATER + 5 * 3600000, importFn: async o => ({ status: 'incomplete', reason: '1 period(s) were refused by Schwab', startedAt: new Date(o.now).toISOString(), windows: { refused: 1 } }) });
    check('A8 an incomplete run does NOT move "covered through"', out.state.coveredThrough === before);
    check('A9 and its reason is recorded in its own words', out.state.lastResult.status === 'incomplete' && /refused by Schwab/.test(out.state.lastResult.reason));

    out = await ledgerAuto.maybeAutoImport({ redis: r, now: LATER + 10 * 3600000, importFn: async () => { throw new Error('Schwab unreachable'); } });
    check('A10 an import that throws is recorded as failed, nothing crashes, coverage unchanged', out.ran && out.state.lastResult.status === 'failed' && /Schwab unreachable/.test(out.state.lastResult.reason) && out.state.coveredThrough === before);

    const onlyKey = r.writes.every(k => k === ledgerAuto.STATE_KEY);
    check('A11 it writes only its own record, nothing in the ledger', onlyKey, r.writes.filter(k => k !== ledgerAuto.STATE_KEY));

    r.failGet = true;
    out = await ledgerAuto.maybeAutoImport({ redis: r, now: LATER + 20 * 3600000, importFn: okImport });
    check('A12 if its record cannot be read, it does not run, and says why', !out.ran && /could not read/.test(out.why));
  }
  {
    // Coverage starts from the last complete MANUAL (full-history) import.
    const r = fakeRedis();
    const MANUAL = '2026-09-30T12:00:00.000Z';
    await r.lpush(brokerLedger.IMPORTS, { status: 'complete', importId: 'm1', startedAt: MANUAL, days: null });
    await r.lpush(brokerLedger.IMPORTS, { status: 'complete', importId: 'auto-ish', startedAt: '2026-10-05T12:00:00.000Z', days: 45 });
    const cov = await ledgerAuto.coverage({ redis: r });
    check('A13 before any automatic run, coverage is the last complete full-history import (30 Sept)', cov.coveredThrough === MANUAL && /manual import m1/.test(cov.basis), cov);
    const calls = [];
    const NOW = Date.parse('2026-11-30T15:00:00Z');
    await ledgerAuto.maybeAutoImport({ redis: r, now: NOW, importFn: async o => { calls.push(o); return { status: 'complete', startedAt: new Date(o.now).toISOString() }; } });
    check('A14 the first automatic run reaches back past 30 Sept (63 days)', calls[0].days === Math.ceil((NOW - Date.parse(MANUAL)) / DAY) + 2, calls[0]);
  }

  // ---------- B: the real import, recent days only ----------
  {
    const r = fakeRedis();
    const NOW = Date.parse('2026-11-30T15:00:00Z');
    const asked = [];
    const recent = record({ id: 777000000001, at: '2026-11-18T15:00:00+0000', buy: true, price: 0.12, und: 'IWM', exp: '2026-11-18' });
    const http = { get: async (url, o) => {
      if (/accountNumbers/.test(url)) return { data: JSON.stringify([{ accountNumber: '12345678', hashValue: 'HASH1' }]) };
      asked.push(o.params);
      const inside = Date.parse(o.params.startDate) <= Date.parse('2026-11-18T15:00:00Z') && Date.parse('2026-11-18T15:00:00Z') < Date.parse(o.params.endDate);
      return { data: JSON.stringify(inside ? [recent] : []) };
    } };
    const s1 = await brokerLedger.importLedger({ redis: r, http, now: NOW, days: 45, noPause: true, trigger: 'automatic' });
    const earliest = Math.min(...asked.map(p => Date.parse(p.startDate)));
    check('B1 asked for only the last 45 days (two windows), not ten years', asked.length === 2 && earliest === NOW - 45 * DAY, asked);
    check('B2 complete, one record added, marked automatic', s1.status === 'complete' && s1.records.inserted === 1 && s1.trigger === 'automatic' && s1.days === 45, s1);
    const s2 = await brokerLedger.importLedger({ redis: r, http, now: NOW + 3600000, days: 45, noPause: true });
    check('B3 a second run adds nothing and changes nothing (append-only)', s2.records.inserted === 0 && s2.records.identical === 1 && s2.records.revisions === 0, s2.records);
    const recKey = brokerLedger.REC('777000000001');
    check('B4 the record was written exactly once', r.writes.filter(k => k === recKey).length === 1);
    asked.length = 0;
    await brokerLedger.importLedger({ redis: r, http, now: NOW, years: 10, noPause: true });
    check('B5 the manual import still asks for the whole ten years', asked.length > 100, asked.length);
  }

  // ---------- C: the fills handed to the app ----------
  {
    const r = fakeRedis();
    const buy = record({ id: 900000000001, at: '2026-11-18T15:00:00+0000', buy: true, price: 0.12, und: 'IWM', exp: '2026-11-18' });
    const sell = record({ id: 900000000002, at: '2026-11-18T15:02:00+0000', buy: false, price: 0.08, und: 'IWM', exp: '2026-11-18' });
    const midnight = record({ id: 900000000003, at: '2026-06-10T04:00:00+0000', buy: false, price: 1.1 });   // New York midnight
    const old = record({ id: 900000000004, at: '2026-04-02T15:00:00+0000', buy: true, price: 2 });
    const cash = { activityId: 900000000005, type: 'CASH_RECEIPT', status: 'VALID', tradeDate: '2026-11-01T15:00:00+0000', netAmount: 100, transferItems: [{ instrument: { assetType: 'CURRENCY' }, amount: 100 }] };
    for (const raw of [buy, sell, midnight, old, cash]) r.db.set(brokerLedger.REC(String(raw.activityId)), JSON.stringify(entry(raw)));
    r.db.set(brokerLedger.REC('broken'), JSON.stringify('{not json'));
    r.db.set(brokerLedger.REV('900000000002', 'abc'), JSON.stringify({ revisionOf: {} }));
    r.db.set(ledgerAuto.STATE_KEY, JSON.stringify({ coveredThrough: '2026-11-30T15:00:00.000Z', lastAttemptAt: '2026-11-30T15:00:00.000Z' }));
    const out = await readOptionFills({ redis: r, from: '2026-05-01' });
    check('C1 reading writes nothing at all', r.writes.length === 0, r.writes);
    const ids = out.fills.map(f => f.id);
    check('C2 only option records on or after the date asked for; cash and April left out', JSON.stringify(ids) === JSON.stringify(['900000000003', '900000000001', '900000000002']), ids);
    const b = out.fills.find(f => f.id === '900000000001');
    check('C3 Schwab\'s own netAmount, price, amount, cost and positionEffect, untouched', b.netAmount === buy.netAmount && b.legs.length === 1
      && b.legs[0].price === 0.12 && b.legs[0].amount === 1 && b.legs[0].cost === buy.transferItems[0].cost && b.legs[0].positionEffect === 'OPENING' && b.legs[0].occ === buy.transferItems[0].instrument.symbol, b);
    check('C4 tradeDate kept exactly; its New York date beside it', b.tradeDate === buy.tradeDate && b.nyDate === '2026-11-18');
    check('C5 a New York-midnight record is dated that day, not the day before', out.fills.find(f => f.id === '900000000003').nyDate === '2026-06-10');
    check('C6 a record Schwab later changed is named (a contradiction to report, not resolve)', JSON.stringify(out.revisedIds) === '["900000000002"]');
    check('C7 an unreadable entry is reported, never skipped in silence', out.unreadable.length === 1 && /unreadable/.test(out.unreadable[0].why));
    check('C8 how far the ledger is known complete travels with the fills', out.coveredThrough === '2026-11-30T15:00:00.000Z' && out.coverageBasis === 'automatic');
    const all = await readOptionFills({ redis: r });
    check('C9 with no date given, every option record is returned', all.fills.length === 4);
    check('C10 a changed copy that cannot be read says so, never "nothing changed"', out.revisions.length === 1 && out.revisions[0].fields === null && /changed copy could not be read/.test(out.revisions[0].why), out.revisions);
    // Schwab hands the buy back later with a different status and one field gone.
    const later = JSON.parse(JSON.stringify(buy)); later.status = 'CANCELED'; delete later.netAmount; later.transferItems[0].price = 0.13;
    r.db.set(brokerLedger.REV('900000000001', 'def'), JSON.stringify(Object.assign(entry(later), { revisionOf: { identity: '900000000001' } })));
    const w0 = r.writes.length;
    const out2 = await readOptionFills({ redis: r, from: '2026-05-01' });
    const rv = out2.revisions.find(x => x.id === '900000000001');
    const f = rv && rv.fields;
    check('C11 what Schwab changed is listed field by field, with both values', f && f.length === 3
      && f.some(x => x.path === 'status' && x.was === buy.status && x.now === 'CANCELED')
      && f.some(x => x.path === 'netAmount' && x.was === buy.netAmount && x.nowPresent === false && x.now === null)
      && f.some(x => x.path === 'transferItems.0.price' && x.was === 0.12 && x.now === 0.13), rv);
    check('C12 the daily check still reads the ORIGINAL copy; reading wrote nothing', out2.fills.find(x => x.id === '900000000001').netAmount === buy.netAmount && r.writes.length === w0);
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.log('FAIL: crashed', e && e.stack); process.exit(1); });

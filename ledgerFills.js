// THE BROKER LEDGER'S OPTION FILLS, READ ONLY, FOR THE DAILY JOURNAL CHECK.
//
// Owner, 30 Nov 2026 (the approved audit process): the app checks his real
// journal against the service's permanent copy of his Schwab fills, "compared
// with the amounts EXACTLY as Schwab recorded them -- never a figure the app
// recomputed with its own formula". So this hands back each record's own
// values untouched -- netAmount, price, amount, positionEffect, cost, the fee
// lines' total as the ledger already normalised it -- and works nothing out
// except the New York date of tradeDate, which is how the journal dates a
// trade. It pairs nothing, rebuilds nothing, and writes nothing.
const { scanKeys } = require('./ledgerAccount');
const { PREFIX } = require('./brokerLedger');
const ledgerAuto = require('./ledgerAuto');

let redis = null;
function store() {
  if (redis) return redis;
  const { Redis } = require('@upstash/redis');
  redis = new Redis({ url: process.env.UPSTASH_REDIS_REST_URL, token: process.env.UPSTASH_REDIS_REST_TOKEN });
  return redis;
}
const asObject = v => (typeof v === 'string' ? JSON.parse(v) : v);
const NY = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' });
const nyDate = iso => { const d = new Date(iso); return Number.isNaN(d.getTime()) ? null : NY.format(d); };

// Every leaf where two copies of one Schwab record differ: its path, what
// the first copy said, what the later one says (absent = undefined -> null
// with present:false, so "missing" is never read as "null").
function changedFields(a, b, path = '', out = []) {
  const isObj = v => v !== null && typeof v === 'object';
  if (isObj(a) && isObj(b)) {
    const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
    for (const k of keys) {
      const p = path ? `${path}.${k}` : k;
      if (!(k in a)) out.push({ path: p, was: null, wasPresent: false, now: shortValue(b[k]), nowPresent: true });
      else if (!(k in b)) out.push({ path: p, was: shortValue(a[k]), wasPresent: true, now: null, nowPresent: false });
      else changedFields(a[k], b[k], p, out);
    }
    return out;
  }
  if (JSON.stringify(a) !== JSON.stringify(b)) out.push({ path: path || '(whole record)', was: shortValue(a), wasPresent: true, now: shortValue(b), nowPresent: true });
  return out;
}
const shortValue = v => {
  if (v === undefined) return null;
  if (v === null || typeof v !== 'object') return typeof v === 'string' && v.length > 120 ? v.slice(0, 117) + '...' : v;
  const t = JSON.stringify(v);
  return t.length > 120 ? t.slice(0, 117) + '...' : t;
};

async function readOptionFills(options = {}) {
  const r = options.redis || store();
  const from = /^\d{4}-\d{2}-\d{2}$/.test(options.from || '') ? options.from : '0000-01-01';
  const keys = (await scanKeys(r, `${PREFIX}rec:*`)).sort();
  const fills = [], unreadable = [];
  let records = 0;
  for (let i = 0; i < keys.length; i += 100) {
    const batch = keys.slice(i, i + 100);
    const vals = await r.mget(...batch);
    vals.forEach((v, j) => {
      records++;
      let e;
      try { e = asObject(v); } catch (err) { e = null; }
      if (!e || !e.raw || !e.identity) { unreadable.push({ key: batch[j], why: 'entry unreadable' }); return; }
      const raw = e.raw;
      const legs = (raw.transferItems || []).filter(ti => ti && ti.instrument && ti.instrument.assetType === 'OPTION' && Number(ti.amount));
      if (!legs.length) return;
      const date = raw.tradeDate ? nyDate(raw.tradeDate) : null;
      if (!date) { unreadable.push({ key: batch[j], id: e.identity.value, why: 'no usable tradeDate' }); return; }
      if (date < from) return;
      fills.push({
        id: String(e.identity.value),
        uncertain: !!e.identity.uncertain,
        type: raw.type ?? null,
        status: raw.status ?? null,
        tradeDate: raw.tradeDate,
        nyDate: date,
        netAmount: raw.netAmount ?? null,
        fee: e.normalized && e.normalized.fees ? e.normalized.fees.normalizedFee : null,
        legs: legs.map(ti => ({
          occ: ti.instrument.symbol, amount: ti.amount, price: ti.price ?? null,
          cost: ti.cost ?? null, positionEffect: ti.positionEffect ?? null,
        })),
      });
    });
  }
  // A revision is Schwab handing back the same record with different
  // content: kept beside the original, never over it. Each is a contradiction
  // the check must report, not resolve.
  const revKeys = (await scanKeys(r, `${PREFIX}rev:*`)).sort();
  const revisedIds = [...new Set(revKeys.map(k => k.slice(`${PREFIX}rev:`.length).split(':')[0]))].sort();
  // What changed, field by field, so a revision can be judged rather than
  // only counted. Read only; neither copy is touched or preferred.
  const revisions = [];
  for (const k of revKeys.slice(0, 50)) {
    const id = k.slice(`${PREFIX}rev:`.length).split(':')[0];
    let rev = null, orig = null;
    try { rev = asObject(await r.get(k)); } catch (e) { rev = null; }
    try { orig = asObject(await r.get(`${PREFIX}rec:${id}`)); } catch (e) { orig = null; }
    if (!rev || !rev.raw || !orig || !orig.raw) {
      revisions.push({ id, fields: null, why: !orig || !orig.raw ? 'the original copy could not be read' : 'the changed copy could not be read' });
      continue;
    }
    const all = changedFields(orig.raw, rev.raw);
    revisions.push({ id, fields: all.slice(0, 30), more: Math.max(0, all.length - 30) });
  }
  const cov = await ledgerAuto.coverage({ redis: r });
  fills.sort((a, b) => (a.tradeDate < b.tradeDate ? -1 : a.tradeDate > b.tradeDate ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return {
    readOnly: true, schema: 'ledger-option-fills/v1', from,
    coveredThrough: cov.coveredThrough, coverageBasis: cov.basis,
    automatic: cov.state ? { lastAttemptAt: cov.state.lastAttemptAt || null, lastResult: cov.state.lastResult || null } : null,
    ledgerRecords: records, revisedIds, revisions, unreadable, fills,
  };
}

module.exports = { readOptionFills, nyDate, changedFields };

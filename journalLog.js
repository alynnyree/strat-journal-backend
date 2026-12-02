// THE JOURNAL'S CHANGE LOG (owner's audit process, 30 Nov 2026: "every
// addition, change or removal to his journal is recorded permanently on the
// service"). The app sends each change it makes; the service keeps it.
// Append-only: an entry is created once (SET NX on its id, so a resend is
// recognised, never stored twice), its id appended to one list, and there is
// no route that edits or removes anything. It never reads or writes the
// trade queue, the broker ledger or anything else.
const express = require('express');
const { wrap } = require('./asyncRoute');

const ENTRY = id => `journallog:e:${id}`;
const LIST = 'journallog:list';
const ID_RE = /^[A-Za-z0-9-]{8,64}$/;
const MAX_ENTRY = 20000, MAX_BATCH = 200;

let store = null;
function redis() {
  if (store) return store;
  if (!process.env.UPSTASH_REDIS_REST_URL) return null;
  const { Redis } = require('@upstash/redis');
  store = new Redis({ url: process.env.UPSTASH_REDIS_REST_URL, token: process.env.UPSTASH_REDIS_REST_TOKEN });
  return store;
}
function useStore(r) { store = r; }

async function record(entries) {
  const r = redis();
  if (!r) return { error: 'the service has no storage set up' };
  const out = { accepted: [], already: [], refused: [] };
  for (const e of entries.slice(0, MAX_BATCH)) {
    const id = e && e.id;
    if (!ID_RE.test(String(id || ''))) { out.refused.push({ id: id ?? null, why: 'no valid entry id' }); continue; }
    if (!['added', 'changed', 'removed'].includes(e.kind)) { out.refused.push({ id, why: 'unknown kind' }); continue; }
    const body = JSON.stringify({ id, at: e.at || null, kind: e.kind, tradeId: e.tradeId == null ? null : String(e.tradeId),
      changes: e.changes ?? null, receivedAt: new Date().toISOString() });
    if (body.length > MAX_ENTRY) { out.refused.push({ id, why: 'entry too large' }); continue; }
    const created = await r.set(ENTRY(id), body, { nx: true });
    if (created === 'OK') { await r.rpush(LIST, id); out.accepted.push(id); }
    else out.already.push(id);
  }
  return out;
}

async function recent(limit) {
  const r = redis();
  if (!r) return { error: 'the service has no storage set up' };
  const n = Math.min(Math.max(Number(limit) || 20, 1), 200);
  const total = await r.llen(LIST);
  const ids = await r.lrange(LIST, -n, -1);
  const vals = ids.length ? await r.mget(...ids.map(ENTRY)) : [];
  return { total, entries: vals.map(v => (typeof v === 'string' ? JSON.parse(v) : v)).reverse() };
}

const router = express.Router();
router.post('/journal-log', wrap(async (req, res) => {
  const entries = Array.isArray((req.body || {}).entries) ? req.body.entries : null;
  if (!entries) return res.status(400).json({ reason: 'no entries were sent' });
  const out = await record(entries);
  res.status(out.error ? 503 : 200).json(out);
}));
router.get('/journal-log', wrap(async (req, res) => {
  const out = await recent(req.query.limit);
  res.set('Cache-Control', 'no-store');
  res.status(out.error ? 503 : 200).json(out);
}));

module.exports = { router, record, recent, useStore, ENTRY, LIST };

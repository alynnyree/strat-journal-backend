// ONE JOURNAL ON ALL HIS DEVICES -- the service's shared copy (owner, 3 Dec
// 2026: "I approve the shared journal plan"; plan B, Gemini PASS
// 2026-12-03-27).
//
// The phone stays the working copy. Each device sends what it changed, and
// fetches what the others changed, from ONE ordered list kept here. It is
// append-only, like the change log: an entry is stored once (SET NX on its
// id), its id appended to the list once, and there is no route that edits
// or removes anything. A removed trade is an entry saying so, never an
// erasure. Order is the LIST's order (the order the service received
// them), never a device's clock (Gemini's note: phone clocks can be wrong).
//
// It never reads or writes the trade queue, the broker ledger or the
// change log. Merging happens on each device, by the rules in the app.
// Free limits (Upstash): about four storage commands per entry sent and
// three per fetch; a device fetches when the app opens or comes back, and
// at most every five minutes while open.
const express = require('express');
const { wrap } = require('./asyncRoute');

const ENTRY = id => `sync:e:${id}`;
const LISTED = id => `sync:l:${id}`;
const LIST = 'sync:list';
const ID_RE = /^[A-Za-z0-9-]{8,64}$/;
const DEVICE_RE = /^[A-Za-z0-9-]{8,64}$/;
const MAX_ENTRY = 20000, MAX_BATCH = 200, MAX_PULL = 200;

let store = null;
function redis() {
  if (store) return store;
  if (!process.env.UPSTASH_REDIS_REST_URL) return null;
  const { Redis } = require('@upstash/redis');
  store = new Redis({ url: process.env.UPSTASH_REDIS_REST_URL, token: process.env.UPSTASH_REDIS_REST_TOKEN });
  return store;
}
function useStore(r) { store = r; }

function checkEntry(e, device) {
  if (!e || typeof e !== 'object') return 'not an entry';
  if (!ID_RE.test(String(e.id || ''))) return 'no valid entry id';
  if (!['put', 'remove'].includes(e.kind)) return 'unknown kind';
  if (e.tradeId == null || String(e.tradeId).length > 120) return 'no trade id';
  if (e.kind === 'put' && (!e.fields || typeof e.fields !== 'object' || Array.isArray(e.fields))) return 'a put carries no fields';
  if (!DEVICE_RE.test(String(device || ''))) return 'no valid device id';
  return null;
}

async function push(entries, device) {
  const r = redis();
  if (!r) return { error: 'the service has no storage set up' };
  const out = { accepted: [], already: [], refused: [] };
  for (const e of (entries || []).slice(0, MAX_BATCH)) {
    const why = checkEntry(e, device);
    if (why) { out.refused.push({ id: (e && e.id) ?? null, why }); continue; }
    const id = String(e.id);
    const body = JSON.stringify({ id, device: String(device), at: e.at || null, kind: e.kind, tradeId: String(e.tradeId),
      fields: e.kind === 'put' ? e.fields : null, his: Array.isArray(e.his) ? e.his.map(String) : [],
      receivedAt: new Date().toISOString() });
    if (body.length > MAX_ENTRY) { out.refused.push({ id, why: 'entry too large' }); continue; }
    const created = await r.set(ENTRY(id), body, { nx: true });
    // Listed once. A store that kept the entry but lost the append (a
    // restart in between) is finished by the resend, never lost.
    const listed = await r.get(LISTED(id));
    if (!listed) { await r.rpush(LIST, id); await r.set(LISTED(id), '1', { nx: true }); }
    (created === 'OK' ? out.accepted : out.already).push(id);
  }
  out.total = await r.llen(LIST);
  return out;
}

// Entries after position `after` (0 = from the start), in the order the
// service received them. `next` is where to ask from next time.
async function pull(after, limit) {
  const r = redis();
  if (!r) return { error: 'the service has no storage set up' };
  const from = Math.max(0, Math.floor(Number(after) || 0));
  const n = Math.min(Math.max(Number(limit) || MAX_PULL, 1), MAX_PULL);
  const total = await r.llen(LIST);
  if (from >= total) return { total, next: from, entries: [] };
  const ids = await r.lrange(LIST, from, from + n - 1);
  const vals = ids.length ? await r.mget(...ids.map(ENTRY)) : [];
  const entries = [], unreadable = [];
  vals.forEach((v, i) => {
    try { const e = typeof v === 'string' ? JSON.parse(v) : v; if (e && e.id) entries.push(Object.assign(e, { seq: from + i })); else unreadable.push(ids[i]); }
    catch (err) { unreadable.push(ids[i]); }
  });
  return { total, next: from + ids.length, entries, unreadable };
}

const router = express.Router();
router.post('/sync/push', wrap(async (req, res) => {
  const b = req.body || {};
  if (!Array.isArray(b.entries)) return res.status(400).json({ reason: 'no entries were sent' });
  const out = await push(b.entries, b.device);
  res.status(out.error ? 503 : 200).json(out);
}));
router.get('/sync/pull', wrap(async (req, res) => {
  const out = await pull(req.query.after, req.query.limit);
  res.set('Cache-Control', 'no-store');
  res.status(out.error ? 503 : 200).json(out);
}));

module.exports = { router, push, pull, useStore, ENTRY, LIST };

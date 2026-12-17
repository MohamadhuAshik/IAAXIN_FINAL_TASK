import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { ValkeySessionStore } from '../src/portal/sessionStore.js';

/** minimal stand-in for a node-redis / iovalkey client */
class FakeValkey { constructor() { this.m = new Map(); this.ttl = new Map(); } async get(k) { return this.m.get(k) ?? null; } async set(k, v, o) { this.m.set(k, v); this.ttl.set(k, o?.EX); } async del(k) { this.m.delete(k); } }

test('ValkeySessionStore: encrypted at rest, TTL set, expiry honoured, tamper detected', async () => {
  const client = new FakeValkey(); const secret = crypto.randomBytes(32);
  const store = new ValkeySessionStore(client, secret);
  const v = { token: 'tok', sek: crypto.randomBytes(32).toString('base64'), expiresAt: Date.now() + 3600e3 };
  await store.set('33AAACI1195H1ZT:nde:e-Invoice', v);
  const raw = [...client.m.values()][0];
  assert.ok(!raw.includes(v.sek) && !raw.includes('tok'), 'nothing readable in Valkey');
  assert.ok(client.ttl.get('gst:nic:session:33AAACI1195H1ZT:nde:e-Invoice') > 3500);
  assert.deepEqual(await store.get('33AAACI1195H1ZT:nde:e-Invoice'), v);
  await store.set('old', { ...v, expiresAt: Date.now() - 1 });
  assert.equal(await store.get('old'), null);
  const k = 'gst:nic:session:33AAACI1195H1ZT:nde:e-Invoice';
  const buf = Buffer.from(client.m.get(k), 'base64'); buf[buf.length - 1] ^= 1; client.m.set(k, buf.toString('base64'));
  await assert.rejects(store.get('33AAACI1195H1ZT:nde:e-Invoice'));
  assert.equal(await new ValkeySessionStore(client, crypto.randomBytes(32)).get('nope'), null);
});

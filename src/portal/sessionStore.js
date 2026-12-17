/**
 * Where NIC session tokens live (upstream stores them on the "GST Credential" row).
 * NIC sessions last 6 hours; caching them avoids a login on every call.
 *
 * MemorySessionStore is for tests/single process. ValkeySessionStore takes any client with
 * get/set (node-redis v4, ioredis or iovalkey all fit), so sessions are shared by all API pods.
 * Session keys are encrypted at rest with a key from your vault (sessionSecret).
 */
import crypto from 'node:crypto';

export class MemorySessionStore {
  constructor() { this.map = new Map(); }
  async get(key) { const v = this.map.get(key); return v && v.expiresAt > Date.now() ? v : null; }
  async set(key, value) { this.map.set(key, value); }
  async delete(key) { this.map.delete(key); }
}

export class ValkeySessionStore {
  /**
   * @param {{get:Function,set:Function,del:Function}} client Valkey/Redis client
   * @param {Buffer} sessionSecret 32-byte key from the vault, used to encrypt session keys at rest
   */
  constructor(client, sessionSecret, { prefix = 'gst:nic:session:' } = {}) {
    this.client = client; this.secret = sessionSecret; this.prefix = prefix;
  }

  #seal(obj) {
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv('aes-256-gcm', this.secret, iv);
    const enc = Buffer.concat([c.update(JSON.stringify(obj)), c.final()]);
    return Buffer.concat([iv, c.getAuthTag(), enc]).toString('base64');
  }

  #open(b64) {
    const buf = Buffer.from(b64, 'base64');
    const d = crypto.createDecipheriv('aes-256-gcm', this.secret, buf.subarray(0, 12));
    d.setAuthTag(buf.subarray(12, 28));
    return JSON.parse(Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString());
  }

  async get(key) {
    const raw = await this.client.get(this.prefix + key);
    if (!raw) return null;
    const v = this.#open(raw);
    return v.expiresAt > Date.now() ? v : null;
  }

  async set(key, value) {
    const ttl = Math.max(1, Math.floor((value.expiresAt - Date.now()) / 1000));
    await this.client.set(this.prefix + key, this.#seal(value), { EX: ttl });
  }

  async delete(key) { await this.client.del(this.prefix + key); }
}

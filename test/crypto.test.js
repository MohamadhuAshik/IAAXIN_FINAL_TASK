import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { aesEncrypt, aesDecrypt, hmacSha256, rsaEncrypt } from '../src/portal/crypto.js';

const V = createRequire(import.meta.url)('./crypto-vectors.json');

test(`AES-256-ECB and HMAC match upstream Python (${V.length} vectors)`, () => {
  for (const v of V) {
    const key = Buffer.from(v.key, 'base64');
    assert.equal(aesEncrypt(v.data, key), v.enc);
    assert.equal(aesDecrypt(v.enc, key).toString('utf8'), v.data);
    assert.equal(hmacSha256(Buffer.from(Buffer.from(v.data).toString('base64')), key), v.hmac);
  }
});

test('RSA PKCS#1 v1.5 public-key encryption round trip', () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = publicKey.export({ type: 'spki', format: 'pem' });
  const enc = rsaEncrypt('hello NIC', pem);
  // Node 22 blocks PKCS#1 v1.5 *decryption* by default (CVE-2023-46809); use the OAEP-free path via raw RSA for the check
  const raw = crypto.privateDecrypt({ key: privateKey, padding: crypto.constants.RSA_NO_PADDING }, Buffer.from(enc, 'base64'));
  assert.ok(raw.toString('latin1').endsWith('hello NIC'));
});

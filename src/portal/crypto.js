/**
 * NIC payload cryptography. Port of india_compliance/gst_india/utils/cryptography.py
 * using Node's built-in crypto (no third-party code).
 *
 *  - AES-256-ECB with PKCS#7 padding, base64 text   (aes_encrypt_data / aes_decrypt_data)
 *  - HMAC-SHA256, base64                              (hmac_sha256)
 *  - RSA PKCS#1 v1.5 with NIC's public key/cert       (encrypt_using_public_key)
 *
 * ECB is what the NIC/GSTN API specification mandates; it is not a choice made here.
 * Verified against 200 vectors produced by upstream's own Python functions.
 */
import crypto from 'node:crypto';

const toKey = (key) => (typeof key === 'string' ? Buffer.from(key, 'utf8') : Buffer.from(key));

/** aes_encrypt_data(data: str, key) -> base64 str */
export function aesEncrypt(data, key) {
  const cipher = crypto.createCipheriv('aes-256-ecb', toKey(key), null); // PKCS#7 padding is Node's default
  const plain = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
  return Buffer.concat([cipher.update(plain), cipher.final()]).toString('base64');
}

/** aes_decrypt_data(encrypted: base64 str, key) -> Buffer */
export function aesDecrypt(encrypted, key) {
  const decipher = crypto.createDecipheriv('aes-256-ecb', toKey(key), null);
  return Buffer.concat([decipher.update(Buffer.from(encrypted, 'base64')), decipher.final()]);
}

/** hmac_sha256(data: bytes, key: bytes) -> base64 str */
export const hmacSha256 = (data, key) => crypto.createHmac('sha256', toKey(key)).update(data).digest('base64');

/**
 * encrypt_using_public_key(data, public key or X.509 certificate PEM) -> base64
 * Rejects an expired certificate, as upstream does.
 */
export function rsaEncrypt(data, pem, { now = new Date() } = {}) {
  let key = pem;
  if (String(pem).includes('BEGIN CERTIFICATE')) {
    const cert = new crypto.X509Certificate(pem);
    if (new Date(cert.validTo) < now) throw new Error('Public Certificate has expired');
    key = cert.publicKey;
  }
  return crypto.publicEncrypt({ key, padding: crypto.constants.RSA_PKCS1_PADDING }, Buffer.from(data)).toString('base64');
}

/** 32 random bytes = AES-256 app key (upstream: generate_app_key) */
export const generateAppKey = () => crypto.randomBytes(32);

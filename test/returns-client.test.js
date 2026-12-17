/**
 * GST Returns API client against a fake GSTN: OTP session, encrypted save/summary/file with EVC,
 * session expiry -> OTP required, refresh token, chunked .tar.gz file downloads with hash check.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startMockGstn, tarGz } from './helpers/mockGstn.js';
import { GstReturnsApi, OtpRequiredError, InvalidOtpError, mergeDicts, tarGzFirstJson } from '../src/portal/returnsClient.js';
import { MemorySessionStore } from '../src/portal/sessionStore.js';

const setup = async () => {
  const g = await startMockGstn();
  const api = new GstReturnsApi({ provider: { baseUrl: g.url }, credentials: { gstin: '33AAACI1195H1ZT', username: 'iaaxin_gst' }, gstnCertificate: g.publicKeyPem, sessionStore: new MemorySessionStore(), publicIp: '203.0.113.7' });
  return { g, api };
};

test('no session -> OTP is requested; wrong OTP rejected; right OTP opens a session', async () => {
  const { g, api } = await setup();
  try {
    await assert.rejects(api.fetchFilingPreference('2026-27'), OtpRequiredError);
    assert.equal(g.state.otpRequests, 1);
    await assert.rejects(api.authenticate('000000'), InvalidOtpError);
    assert.deepEqual(await api.authenticate(g.otp), { authenticated: true, expires_in_minutes: 360 });
    const pref = await api.fetchFilingPreference('2026-27');
    assert.equal(pref.result.response[1].preference, 'Q');
  } finally { await g.close(); }
});

test('GSTR-1: save (encrypted + HMAC), status, summary, proceed, file with EVC signature', async () => {
  const { g, api } = await setup();
  try {
    await assert.rejects(api.getGstr1('RETSUM', '112026'), OtpRequiredError);
    await api.authenticate(g.otp);
    const data = { gstin: '33AAACI1195H1ZT', fp: '112026', b2b: [{ ctin: '29AAFCA7488L1ZW', inv: [{ inum: 'S-1', idt: '10-11-2026', val: 11800 }] }] };
    assert.equal((await api.saveGstr1('112026', data)).result.reference_id, 'REF-1');
    assert.deepEqual(g.state.saved['112026'], data, 'portal decrypted exactly what we sent');
    assert.equal((await api.getReturnStatus('112026', 'REF-1')).result.status_cd, 'P');
    const sum = (await api.getGstr1('RETSUM', '112026')).result;
    assert.equal(sum.sec_sum[0].ttl_rec, 1);
    assert.equal((await api.proceedToFile('GSTR1', '112026')).result.reference_id, 'REF-PTF');
    assert.equal((await api.fileGstr1('112026', sum, 'AAACI1195H', '123456')).result.ack_num, 'AA3311260000001');
    assert.equal(g.state.filed[0].summary.chksum, 'abc');
    const empty = await api.getGstr1('B2B', '102026');
    assert.deepEqual([empty.error_type, empty.error_code], ['no_docs_found', 'RET11416']);
  } finally { await g.close(); }
});

test('expired session on the portal -> OTP requested again; refresh token keeps a live session', async () => {
  const { g, api } = await setup();
  try {
    await assert.rejects(api.fetchFilingPreference(), OtpRequiredError);
    await api.authenticate(g.otp);
    await api.refreshToken();
    assert.ok((await api.fetchFilingPreference()).result);
    g.state.expireNext = true;
    await assert.rejects(api.fetchFilingPreference(), OtpRequiredError);
    assert.equal(g.state.otpRequests, 2);
  } finally { await g.close(); }
});

test('large downloads: encrypted .tar.gz parts are hash-checked, decrypted and merged', async () => {
  const { g, api } = await setup();
  try {
    await assert.rejects(api.fetchFilingPreference(), OtpRequiredError);
    await api.authenticate(g.otp);
    const data = await api.getImsFiles('102026', 'TOKEN-1');
    assert.deepEqual(data.b2b.map((i) => i.inum), ['IMS-1', 'IMS-2']);
    g.state.corruptFiles = true;
    await assert.rejects(api.getImsFiles('102026', 'TOKEN-1'), /Hash of file doesn't match/);
  } finally { await g.close(); }
});

test('merge_dicts and tar.gz helpers', () => {
  assert.deepEqual(mergeDicts({ a: 1, b: { x: 1 }, c: [1], d: 'k', e: 5 }, { a: 2, b: { y: 2 }, c: [2], d: null, f: 'n' }),
    { a: 3, b: { x: 1, y: 2 }, c: [1, 2], d: 'k', e: 5, f: 'n' });
  assert.equal(tarGzFirstJson(tarGz('x/data.json', '{"ok":true}')), '{"ok":true}');
});

test('tar.gz parser reads archives made by Python tarfile (ustar, GNU long names, PAX)', async () => {
  const { readFileSync, existsSync } = await import('node:fs');
  const { fileURLToPath } = await import('node:url');
  const dir = fileURLToPath(new URL('./fixtures/', import.meta.url));
  for (const f of ['gnu', 'pax', 'ustar']) {
    const p = `${dir}py_${f}.tar.gz`;
    assert.ok(existsSync(p), p);
    assert.equal(JSON.parse(tarGzFirstJson(readFileSync(p))).fmt, f);
  }
});

/**
 * Shared portalFor factory for Express (server.js) and Temporal worker (temporal/start-worker.js).
 * Connects to GSP_BASE_URL when configured, or launches Mock NIC when USE_MOCK_NIC=true.
 */
import { createRequire } from 'node:module';
import { EInvoiceApi, EWaybillApi, PROVIDER_TEMPLATE } from './client.js';
import { GstReturnsApi } from './returnsClient.js';
import { MemorySessionStore } from './sessionStore.js';

const requireJson = createRequire(import.meta.url);

export async function buildPortalForFromEnv(repo, { logApi = true } = {}) {
  const sessions = new MemorySessionStore();

  if (process.env.GSP_BASE_URL) {
    const provider = { ...PROVIDER_TEMPLATE, baseUrl: process.env.GSP_BASE_URL };
    return async (orgId) => {
      const cfg = {
        provider,
        credentials: {
          gstin: process.env.GSP_GSTIN || '',
          username: process.env.GSP_USERNAME || '',
          password: process.env.GSP_PASSWORD || '',
        },
        nicPublicKey: process.env.NIC_PUBLIC_KEY_PEM,
        sessionStore: sessions,
        onLog: logApi && repo?.logApi ? (l) => repo.logApi({ orgId, ...l }) : () => {},
      };
      return { einvoice: new EInvoiceApi(cfg), ewaybill: new EWaybillApi(cfg) };
    };
  }

  if (process.env.USE_MOCK_NIC === 'true') {
    const { startMockNic } = await import('../../test/helpers/mockNic.js');
    const nic = await startMockNic({ liveClock: true });
    console.log(`Mock NIC server running at ${nic.url} (dev testing only)`);
    const provider = { ...PROVIDER_TEMPLATE, baseUrl: nic.url };
    return async (orgId) => {
      const cfg = {
        provider,
        credentials: { gstin: '33AAACI1195H1ZT', username: 'nde', password: 'secret' },
        nicPublicKey: nic.publicKeyPem,
        sessionStore: sessions,
        onLog: logApi && repo?.logApi ? (l) => repo.logApi({ orgId, ...l }) : () => {},
      };
      return { einvoice: new EInvoiceApi(cfg), ewaybill: new EWaybillApi(cfg) };
    };
  }

  return undefined;
}

export async function buildReturnsApiForFromEnv(repo, { logApi = true } = {}) {
  const sessions = new MemorySessionStore();
  const baseUrl = process.env.GST_RETURNS_BASE_URL || process.env.GSP_RETURNS_BASE_URL;

  if (baseUrl) {
    return async (orgId, gstin) =>
      new GstReturnsApi({
        provider: { baseUrl },
        credentials: {
          gstin: gstin || process.env.GSP_GSTIN || '',
          username: process.env.GSP_USERNAME || 'nde',
        },
        gstnCertificate: process.env.GSTN_PUBLIC_KEY_PEM || '',
        sessionStore: sessions,
        onLog: logApi && repo?.logApi ? (l) => repo.logApi({ orgId, ...l }) : () => {},
      });
  }

  if (process.env.USE_MOCK_NIC === 'true') {
    const { startMockGstn } = await import('../../test/helpers/mockGstn.js');
    const sample2b = requireJson('../../test/upstream-test_gstr_2b_v4_0.json');
    const gstn = await startMockGstn({ twoB: { docdata: sample2b?.data?.docdata || {} } });
    console.log(`Mock GSTN (Returns) server running at ${gstn.url} (dev testing OTP: ${gstn.otp})`);
    return async (orgId, gstin) =>
      new GstReturnsApi({
        provider: { baseUrl: gstn.url },
        credentials: {
          gstin: gstin || process.env.GSP_GSTIN || '33AAACI1195H1ZT',
          username: process.env.GSP_USERNAME || 'nde',
        },
        gstnCertificate: gstn.publicKeyPem,
        sessionStore: sessions,
        onLog: logApi && repo?.logApi ? (l) => repo.logApi({ orgId, ...l }) : () => {},
      });
  }

  return undefined;
}

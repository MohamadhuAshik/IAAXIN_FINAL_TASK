/**
 * Phase 3 (Build Plan #19 / Gap #34) — Filed-Returns History tests.
 * Covers: GET /returns listing, summary KPIs, lightweight projection (no raw blobs),
 * filters (gstin, return_type, period, status, fiscal_year), chronological ordering,
 * GET /returns/:returnType/:gstin/:period detail inspection, export_formats, and tenant isolation.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { makeRepo } from './helpers/repo.js';
import { createGstRouter } from '../src/service/app.js';

let server;
let base;
const repo = makeRepo();

before(async () => {
  await repo.ready;
  const app = express();
  app.use((req, _res, next) => { req.orgId = req.headers['x-org'] || undefined; next(); });
  app.use('/gst/v1', createGstRouter({ repo, now: () => new Date('2026-12-20T06:00:00Z') }));
  server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}/gst/v1`;
});

after(() => {
  server.close();
});

const call = async (method, path, body, org = 'org-ret-1') => {
  const res = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', 'x-org': org },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
};

test('return history API: list, summary KPIs, filters, sorting, detail payload, tenant isolation', async () => {
  // Seed a sales invoice so GSTR-1 & GSTR-3B have real books data
  await call('POST', '/documents', {
    doc_type: 'sales_invoice',
    name: 'INV-HIST-001',
    posting_date: '2026-11-15',
    company_gstin: '33AAACI1195H1ZT',
    billing_address: { gstin: '29AAFCA7488L1ZW', state: 'Karnataka' },
    items: [{ item_code: 'SVC1', hsn_code: '998314', taxable_value: 25000, tax_rate: 18 }],
  });

  // 1) Generate GSTR-1 for Nov 2026 (Generated) & GSTR-3B for Nov 2026 (mark Filed)
  const g1 = await call('GET', '/returns/gstr1?gstin=33AAACI1195H1ZT&period=112026');
  assert.equal(g1.status, 200);

  const g3 = await call('GET', '/returns/gstr3b?gstin=33AAACI1195H1ZT&period=112026');
  assert.equal(g3.status, 200);
  await call('POST', '/returns/gstr3b/filing-status', {
    gstin: '33AAACI1195H1ZT',
    period: '112026',
    status: 'Filed',
  });

  // 2) Store a filed GSTR-1 log with ack_num for Oct 2026 and an imported GSTR-2B for Dec 2026
  await repo.saveReturn('org-ret-1', {
    return_type: 'GSTR1',
    gstin: '33AAACI1195H1ZT',
    period: '102026',
    filing_preference: 'Monthly',
    filing_status: 'filed',
    ack_num: 'AA3310269999',
    filed_at: new Date('2026-11-11T10:00:00Z'),
    books: { 'B2B Regular': {} },
    json: { gstin: '33AAACI1195H1ZT', fp: '102026' },
  });
  await call('POST', '/returns/gstr2b/import', {
    gstin: '33AAACI1195H1ZT',
    rtnprd: '122026',
    docdata: { b2b: [] },
  });

  // 3) List all returns -> ordered newest period first (122026 -> 112026 -> 102026)
  const all = await call('GET', '/returns');
  assert.equal(all.status, 200);
  assert.equal(all.body.summary.total, 4);
  assert.equal(all.body.summary.filed, 2);
  assert.equal(all.body.summary.imported_2ab, 1);
  assert.equal(all.body.summary.gstr1, 2);
  assert.equal(all.body.summary.gstr3b, 1);
  assert.equal(all.body.items[0].period, '122026');
  assert.equal(all.body.items[0].status, 'Imported');
  assert.deepEqual(all.body.items[0].export_formats, ['gstr2b']);

  // Ensure list strips heavy blobs
  for (const row of all.body.items) {
    assert.equal('books' in row, false);
    assert.equal('json' in row, false);
    assert.equal('raw' in row, false);
  }

  // Filters: return_type, status, fiscal_year
  const filedOnly = await call('GET', '/returns?status=Filed');
  assert.equal(filedOnly.body.items.length, 2);

  const gstr1Nov = await call('GET', '/returns?return_type=GSTR1&period=112026');
  assert.equal(gstr1Nov.body.items.length, 1);
  assert.deepEqual(gstr1Nov.body.items[0].export_formats, ['gov', 'books']);

  const fy26 = await call('GET', '/returns?fiscal_year=2026-27');
  assert.equal(fy26.body.items.length, 4);

  // 4) Detail endpoint retrieves stored payload & ARN
  const detail = await call('GET', '/returns/GSTR1/33AAACI1195H1ZT/102026');
  assert.equal(detail.status, 200);
  assert.equal(detail.body.status, 'Filed');
  assert.equal(detail.body.ack_num, 'AA3310269999');
  assert.equal(detail.body.data.json.fp, '102026');

  // Missing / invalid validation
  const missing = await call('GET', '/returns/GSTR3B/33AAACI1195H1ZT/012026');
  assert.equal(missing.status, 422);
  assert.equal(missing.body.code, 'NOT_FOUND');

  const badType = await call('GET', '/returns?return_type=BAD');
  assert.equal(badType.status, 422);
  assert.equal(badType.body.code, 'RETURN_TYPE_INVALID');

  // Tenant isolation
  const other = await call('GET', '/returns', null, 'org-ret-2');
  assert.equal(other.body.items.length, 0);
});

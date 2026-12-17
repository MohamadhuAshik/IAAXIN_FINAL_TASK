/**
 * Importing upstream's own 2A/2B fixtures into the in-memory repository: idempotent re-import,
 * 2B rows that drop out get their 2B period cleared, rejected rows are deleted, 2A unfiled rows
 * that vanish are deleted, pending IMS declarations survive a re-download.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { importReturn } from '../src/gstr2/importer.js';
import { MemoryRepository } from '../src/service/repository.js';

const req = createRequire(import.meta.url);
const B = req('./upstream-test_gstr_2b_v4_0.json').data;
const A = req('./upstream-test_gstr_2a.json');
const GSTIN = B.gstin;

test('2B import is idempotent and keeps one row per document', async () => {
  const repo = new MemoryRepository();
  const s1 = await importReturn(repo, 'o', '2B', structuredClone(B), { gstin: GSTIN });
  const n = (await repo.listInwardSupplies('o')).length;
  assert.equal(n, s1.created);
  await importReturn(repo, 'o', '2B', structuredClone(B), { gstin: GSTIN });
  assert.equal((await repo.listInwardSupplies('o')).length, n);
  const amended = (await repo.listInwardSupplies('o')).filter((r) => r.classification.endsWith('A'));
  assert.ok(amended.length && amended.every((r) => r.is_amended));
  assert.ok((await repo.listInwardSupplies('o', { classification: 'B2B' }))[0].gstr_1_filled);
});

test('2B: a document missing from the next download is un-linked from the period; rejected is deleted', async () => {
  const repo = new MemoryRepository();
  await importReturn(repo, 'o', '2B', structuredClone(B), { gstin: GSTIN });
  const next = structuredClone(B);
  const dropped = next.docdata.b2b.splice(0, 1)[0];
  next.docdata.cdnr = [];
  next.docRejdata = { cdnr: B.docdata.cdnr };
  const st = await importReturn(repo, 'o', '2B', next, { gstin: GSTIN });
  const b2b = await repo.listInwardSupplies('o', { classification: 'B2B', bill_no: dropped.inv[0].inum });
  assert.equal(b2b[0].return_period_2b, '');
  assert.equal((await repo.listInwardSupplies('o', { classification: 'CDNR' })).length, 0);
  assert.ok(st.cleared >= 1 && st.deleted >= 1);
});

test('2B: pending IMS declaration is not overwritten by stale portal values', async () => {
  const repo = new MemoryRepository();
  await importReturn(repo, 'o', '2B', structuredClone(B), { gstin: GSTIN });
  const [row] = await repo.listInwardSupplies('o', { classification: 'B2B' });
  const key = (await repo.findInwardSupply('o', { bill_no: row.bill_no, classification: 'B2B', supplier_gstin: row.supplier_gstin, company_gstin: GSTIN }))._key;
  await repo.saveInwardSupply('o', { ...row, ims_action: 'Accepted', previous_ims_action: 'No Action', declared_igst: 99 }, key);
  await importReturn(repo, 'o', '2B', structuredClone(B), { gstin: GSTIN });
  const after = (await repo.listInwardSupplies('o', { classification: 'B2B', bill_no: row.bill_no }))[0];
  assert.equal(after.declared_igst, 99);
  assert.equal(after.is_declaration_pending_upload, 1);
});

test('2A: unfiled documents that disappear are deleted; GSTIN mismatch rejected', async () => {
  const repo = new MemoryRepository();
  const a = structuredClone(A);
  // supplier has not filed GSTR-1 yet; filing period = this 2A period (upstream matches on it)
  for (const s of a.b2b) { s.fldtr1 = null; s.flprdr1 = 'Mar-20'; }
  await importReturn(repo, 'o', '2A', a, { gstin: A.gstin });
  assert.equal((await repo.listInwardSupplies('o', { classification: 'B2B' })).length, 1);
  const again = structuredClone(a); again.b2b = [];
  await importReturn(repo, 'o', '2A', again, { gstin: A.gstin });
  assert.equal((await repo.listInwardSupplies('o', { classification: 'B2B' })).length, 0);
  await assert.rejects(importReturn(repo, 'o', '2A', a, { gstin: '29AAFCA7488L1ZW' }), (e) => e.code === 'INVALID_RETURN_DATA');
});

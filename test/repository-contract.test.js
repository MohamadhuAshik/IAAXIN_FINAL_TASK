/**
 * The same storage contract run against MemoryRepository and MongoRepository (on a minimal fake
 * of the driver, see helpers/fakeMongo.js). Then the whole GSTR-2B import + reconciliation +
 * IMS flow is replayed on MongoRepository to exercise its code end to end.
 * A real Percona/MongoDB server run is still pending.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { MemoryRepository, MongoRepository } from '../src/service/repository.js';
import { FakeDb } from './helpers/fakeMongo.js';
import { importReturn } from '../src/gstr2/importer.js';
import { importIms, updateImsAction, getImsUploadData } from '../src/ims/ims.js';

const req = createRequire(import.meta.url);
import { ensureCollections, validatorFor } from '../src/service/collections.js';
import { seedHsnCodes, searchHsn } from '../src/service/hsn.js';
const makers = { memory: () => new MemoryRepository(), mongo: () => { const db = new FakeDb(); const r = new MongoRepository(db); r.ready = ensureCollections(db); r.db = db; return r; } };
const doc = (name, date, over = {}) => ({ doc_type: 'sales_invoice', name, posting_date: date, company_gstin: '33AAACI1195H1ZT', items: [], ...over });

for (const [kind, make] of Object.entries(makers)) {
  test(`[${kind}] documents: upsert by (org, type, number, FY), FY split, list filters, update`, async () => {
    const repo = make(); await repo.ready; await repo.ensureIndexes();
    await repo.saveDocument('o', doc('INV-1', '2026-11-10', { irn: 'ignored-on-save' }));
    await repo.saveDocument('o', doc('INV-1', '2026-11-11'));
    await repo.saveDocument('o', doc('INV-1', '2027-04-02')); // same number, next FY -> separate doc
    await repo.saveDocument('o2', doc('INV-1', '2026-11-10'));
    assert.equal((await repo.listDocuments({ orgId: 'o' })).length, 2);
    assert.equal((await repo.getDocument('o', 'sales_invoice', 'INV-1', '2026-27')).posting_date, '2026-11-11');
    assert.equal((await repo.getDocument('o', 'sales_invoice', 'INV-1')).posting_date, '2027-04-02', 'latest when FY not given');
    assert.equal((await repo.getDocument('o', 'sales_invoice', 'INV-1', '2026-27')).irn, undefined, 'generation results are not taken from the client');
    assert.equal((await repo.listDocuments({ orgId: 'o', fromDate: '2026-11-01', toDate: '2026-11-30' })).length, 1);
    const d = await repo.getDocument('o', 'sales_invoice', 'INV-1', '2026-27');
    await repo.updateDocument('o', d, { irn: 'abc' });
    await repo.saveDocument('o', doc('INV-1', '2026-11-12'));
    assert.equal((await repo.getDocument('o', 'sales_invoice', 'INV-1', '2026-27')).irn, 'abc', 'resend keeps the IRN');
  });

  test(`[${kind}] settings, returns, GSTIN cache`, async () => {
    const repo = make(); await repo.ready; await repo.ensureIndexes();
    await repo.saveSettings('o', { enable_e_invoice: true }); await repo.saveSettings('o', { sandbox_mode: true });
    const s = await repo.getSettings('o'); assert.equal(s.enable_e_invoice, true); assert.equal(s.sandbox_mode, true);
    await repo.saveReturn('o', { return_type: 'GSTR1', gstin: 'G', period: '112026', json: { a: 1 } });
    await repo.saveReturn('o', { return_type: 'GSTR1', gstin: 'G', period: '112026', json: { a: 2 } });
    assert.equal((await repo.getReturn('o', 'GSTR1', 'G', '112026')).json.a, 2);
    await repo.saveGstin({ gstin: '29AAFCA7488L1ZW', legal_name: 'L' }); assert.equal((await repo.getGstin('29AAFCA7488L1ZW')).legal_name, 'L');
    await repo.saveGstinRegistration('o', { gstin: '33AAACI1195H1ZT', branch_name: 'Chennai HQ', filing_frequency: 'Monthly', is_active: true });
    await repo.saveGstinRegistration('o', { gstin: '29AAFCA7488L1ZW', branch_name: 'Bengaluru', filing_frequency: 'Quarterly', is_active: false });
    await repo.saveGstinRegistration('o2', { gstin: '33AAACI1195H1ZT', branch_name: 'Other Org' });
    assert.equal((await repo.listGstinRegistrations('o')).length, 2);
    assert.equal((await repo.listGstinRegistrations('o', { is_active: true })).length, 1);
    assert.equal((await repo.getGstinRegistration('o2', '33AAACI1195H1ZT')).branch_name, 'Other Org');
    assert.equal((await repo.deleteGstinRegistration('o', '29AAFCA7488L1ZW')).deleted, true);
    assert.equal(await repo.getGstinRegistration('o', '29AAFCA7488L1ZW'), null);
    await repo.saveCalendarEntry('o', { gstin: '33AAACI1195H1ZT', return_type: 'GSTR1', period: '112026', due_date: '2026-12-11', statutory_due_date: '2026-12-11', status: 'Pending' });
    await repo.saveCalendarEntry('o', { gstin: '33AAACI1195H1ZT', return_type: 'GSTR3B', period: '112026', due_date: '2026-12-20', statutory_due_date: '2026-12-20', status: 'Pending' });
    await repo.saveCalendarEntry('o2', { gstin: '33AAACI1195H1ZT', return_type: 'GSTR1', period: '112026', due_date: '2026-12-11', statutory_due_date: '2026-12-11', status: 'Pending' });
    assert.equal((await repo.listCalendarEntries('o')).length, 2);
    assert.equal((await repo.getCalendarEntry('o', '33AAACI1195H1ZT', 'GSTR1', '112026')).due_date, '2026-12-11');
    assert.equal((await repo.deleteCalendarEntry('o', '33AAACI1195H1ZT', 'GSTR3B', '112026')).deleted, true);
    assert.equal((await repo.listCalendarEntries('o')).length, 1);
  });

  test(`[${kind}] inward supplies: filters (FY range, "is not set", != key), keys, update, delete`, async () => {
    const repo = make(); await repo.ready; await repo.ensureIndexes();
    const k1 = await repo.saveInwardSupply('o', { bill_no: 'A', bill_date: '2026-05-01 00:00:00', classification: 'ISD', supplier_gstin: 'S', company_gstin: 'C', itc_availability: null });
    const k2 = await repo.saveInwardSupply('o', { bill_no: 'A', bill_date: '2026-05-01 00:00:00', classification: 'ISD', supplier_gstin: 'S', company_gstin: 'C', itc_availability: 'Yes' });
    const f = { bill_no: 'A', bill_date: ['between', ['2026-04-01', '2027-03-31']], classification: 'ISD', supplier_gstin: 'S', company_gstin: 'C' };
    assert.equal((await repo.findInwardSupply('o', { ...f, itc_availability: ['is', 'not set'] }))._key, k1);
    assert.equal((await repo.findInwardSupply('o', { ...f, itc_availability: 'Yes' }))._key, k2);
    assert.equal((await repo.findInwardSupply('o', { ...f, _key: ['!=', k1] }))._key, k2);
    assert.equal(await repo.findInwardSupply('o', { ...f, bill_date: ['between', ['2027-04-01', '2028-03-31']] }), null);
    assert.deepEqual((await repo.listInwardSupplyKeys('o', { classification: 'ISD' })).sort(), [k1, k2].sort());
    await repo.updateInwardSupplies('o', [k1], { match_status: 'Exact Match' });
    assert.equal((await repo.getInwardSupply('o', k1)).match_status, 'Exact Match');
    assert.equal((await repo.listInwardSupplies('o', { match_status: { $in: [null, ''] } })).length, 1);
    await repo.deleteInwardSupply('o', k2);
    assert.equal((await repo.listInwardSupplies('o')).length, 1);
    assert.equal(await repo.getInwardSupply('other-org', k1), null, 'tenant isolation');
  });

  test(`[${kind}] full 2B import + amendment linking + IMS flow`, async () => {
    const repo = make(); await repo.ready; await repo.ensureIndexes();
    const B = structuredClone(req('./upstream-test_gstr_2b_v4_0.json').data);
    const st = await importReturn(repo, 'o', '2B', B, { gstin: B.gstin });
    assert.ok(st.created > 5);
    const [orig] = await repo.listInwardSupplies('o', { classification: 'B2B' });
    assert.equal(orig.match_status, 'Amended');
    await importIms(repo, 'o', { gstin: '24AAQCA8719H1ZC' }, structuredClone(req('./upstream-test_ims.json')));
    const rows = await repo.listInwardSupplies('o', { company_gstin: '24AAQCA8719H1ZC', classification: 'B2B' });
    await updateImsAction(repo, 'o', [rows[0]._key], 'Accepted');
    assert.equal((await getImsUploadData(repo, 'o', '24AAQCA8719H1ZC', 'save')).b2b[0].action, 'A');
  });
}

test('validators reject documents missing the keys queries depend on; HSN seed + search', async () => {
  const db = new FakeDb(); await ensureCollections(db);
  await assert.rejects(db.collection('gst_transactions').insertOne({ org_id: 'o', doc_type: 'sales_invoice', name: 'X' }), /missing posting_date/);
  await assert.rejects(db.collection('gst_return_log').insertOne({ org_id: 'o', return_type: 'GSTR1', gstin: 'G' }), /missing period/);
  await assert.rejects(db.collection('gst_transactions').insertOne({ org_id: 'o', doc_type: 'invoice', name: 'X', posting_date: '2026-01-01', fiscal_year: '2025-26', company_gstin: '33AAACI1195H1ZT' }), /doc_type enum/);
  await assert.rejects(db.collection('gst_gstin_registry').insertOne({ org_id: 'o', gstin: '33AAACI1195H1ZT', filing_frequency: 'Yearly' }), /filing_frequency enum/);
  await assert.rejects(db.collection('gst_calendar').insertOne({ org_id: 'o', gstin: '33AAACI1195H1ZT', return_type: 'GSTR1', period: 'bad', due_date: '2026-12-11' }), /period pattern/);
  assert.deepEqual(validatorFor('gst_inward_supply').$jsonSchema.required, ['org_id', 'company_gstin', 'classification']);
  await ensureCollections(db); // second run: collMod path, still fine
  assert.equal(await seedHsnCodes(db, [{ hsn_code: '61149090', description: 'Garments of other textile materials' }, { hsn_code: 998314, description: 'IT design and development services' }, { hsn_code: '99', description: 'Services' }]), 3);
  assert.deepEqual((await searchHsn(db, '9983')).map((r) => r.hsn_code), ['998314']);
  assert.deepEqual((await searchHsn(db, 'garments')).map((r) => r.hsn_code), ['61149090']);
  assert.deepEqual((await searchHsn(db, '99')).map((r) => r.hsn_code), ['998314'], 'the 2-digit chapter code itself is below the minimum length');
  assert.deepEqual(await searchHsn(db, '9983'), [{ hsn_code: '998314', description: 'IT design and development services' }]);
});

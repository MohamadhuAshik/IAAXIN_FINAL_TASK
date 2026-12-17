import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { ImsCategory, importIms, updateImsAction, getImsUploadData, markImsUploaded } from '../src/ims/ims.js';
import { MemoryRepository } from '../src/service/repository.js';

const req = createRequire(import.meta.url);
const V = req('./ims-vectors.json');
const same = (a, b, m) => assert.equal(JSON.stringify(a), JSON.stringify(b), m);

test(`IMS download and upload mapping match upstream (${V.length} invoices, 6 categories)`, () => {
  for (const [i, v] of V.entries()) {
    const h = new ImsCategory(v.category, { company: 'Company', gstin: '24AAQCA8719H1ZC' });
    same(h.getTransaction(structuredClone(v.raw)), v.tx, `#${i} ${v.category} download`);
    same(h.toGov(structuredClone(v.inv)), v.gov, `#${i} ${v.category} upload`);
  }
});

test('IMS flow: download, reject (unmatched -> Ignore), upload payload, mark uploaded, re-download', async () => {
  const repo = new MemoryRepository();
  const data = structuredClone(req('./upstream-test_ims.json'));
  const st = await importIms(repo, 'o', { gstin: '24AAQCA8719H1ZC' }, data);
  assert.equal(st.created, Object.values(data).flat().length);
  const rows = await repo.listInwardSupplies('o', { classification: 'B2B' });
  // fixture invoice b1 arrives already Rejected on the portal -> unmatched, so reconciliation ignores it
  assert.equal(rows[0].ims_action, 'Rejected'); assert.equal(rows[0].action, 'Ignore');
  await updateImsAction(repo, 'o', [rows[0]._key], 'Accepted');
  assert.equal((await repo.getInwardSupply('o', rows[0]._key)).action, null, 'action restored from previous_action');
  const save = await getImsUploadData(repo, 'o', '24AAQCA8719H1ZC', 'save');
  const b1 = save.b2b.find((x) => x.inum === 'b1');
  assert.equal(b1.action, 'A'); assert.equal(b1.prev_status, 'R'); assert.equal(b1.idt, '23-01-2023');
  await markImsUploaded(repo, 'o', '24AAQCA8719H1ZC', save);
  assert.equal((await repo.getInwardSupply('o', rows[0]._key)).previous_ims_action, 'Accepted');
  assert.equal((await getImsUploadData(repo, 'o', '24AAQCA8719H1ZC', 'save')).b2b, undefined);
  await updateImsAction(repo, 'o', [rows[0]._key], 'Rejected');
  assert.equal((await repo.getInwardSupply('o', rows[0]._key)).action, 'Ignore');
  // re-download without the invoice: IMS-only, supplier not filed -> removed
  const again = structuredClone(data); again.b2b = [];
  await importIms(repo, 'o', { gstin: '24AAQCA8719H1ZC' }, again);
  assert.equal((await repo.listInwardSupplies('o', { classification: 'B2B', doc_type: 'Invoice', is_amended: { $in: [null, false, 0] } })).length, 0);
});

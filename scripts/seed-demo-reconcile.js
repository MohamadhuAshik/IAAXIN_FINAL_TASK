/**
 * Idempotent demo seeder for GSTR-1 vs GSTR-3B Reconciliation & Filed Returns History.
 * Seeds computed sales/RCM purchase documents in `gst_transactions` and sample logs in `gst_return_log`
 * for the first active GSTIN of `org-1` (fallback 24AANFA2641L1ZF):
 *  - Period 112026: Matched GSTR-1 & GSTR-3B (₹18,000 outward tax + ₹500 RCM in 3.1d)
 *  - Period 122026: Mismatch + DRC-01B Risk (GSTR-1 ₹9,000 vs GSTR-3B ₹7,200 -> ₹1,800 diff)
 */
import 'dotenv/config';
import { MongoClient } from 'mongodb';
import {
  MongoRepository,
  computeTaxes,
  buildGstr1,
  buildGstr3b,
  reconcileGstr1Vs3b,
} from '../src/index.js';

const MONGODB_URI = process.env.MONGODB_URI || 'mongodb://localhost:27017';
const MONGODB_DB = process.env.MONGODB_DB || 'ndedb';
const ORG_ID = process.env.DEMO_ORG_ID || 'org-1';

async function main() {
  const client = new MongoClient(MONGODB_URI);
  await client.connect();
  const db = client.db(MONGODB_DB);
  const repo = new MongoRepository(db);
  await repo.ensureIndexes();

  const regs = await repo.listGstinRegistrations(ORG_ID, { is_active: true });
  const primary = regs.find((r) => r.filing_frequency === 'Monthly') || regs[0];
  const gstin = primary?.gstin || '24AANFA2641L1ZF';
  const stateNum = gstin.slice(0, 2);
  const stateName = primary?.state || 'Gujarat';
  const companyAddr = {
    id: 'co-demo',
    address_title: primary?.legal_name || 'Demo Company',
    address_line1: '101 Trade Center',
    city: 'Ahmedabad',
    pincode: '380001',
    state: stateName,
    gst_state_number: stateNum,
    country: 'India',
    gstin,
  };

  const buyerKA = {
    id: 'cust-ka',
    address_title: 'Karnataka Buyer',
    address_line1: '1 MG Road',
    city: 'Bengaluru',
    pincode: '560001',
    state: 'Karnataka',
    gst_state_number: '29',
    country: 'India',
    gstin: '29AAFCA7488L1ZW',
  };
  const buyerTN = {
    id: 'cust-tn',
    address_title: 'Chennai Buyer',
    address_line1: '12 Anna Salai',
    city: 'Chennai',
    pincode: '600002',
    state: 'Tamil Nadu',
    gst_state_number: '33',
    country: 'India',
    gstin: '33AAACI1195H1ZT',
  };
  const localParty = {
    id: 'cust-local',
    address_title: 'Local Customer',
    address_line1: '5 Main Road',
    city: 'Ahmedabad',
    pincode: '380001',
    state: stateName,
    gst_state_number: stateNum,
    country: 'India',
    gstin: null,
  };
  const overseasBuyer = {
    id: 'cust-exp',
    address_title: 'Global Client',
    address_line1: '100 Market St',
    city: 'San Francisco',
    country: 'United States',
    gstin: null,
  };

  const rawDocs = [
    // ---- Nov 2026 (Matched) ----
    {
      doc_type: 'sales_invoice',
      name: 'DEMO/26-27/1101',
      posting_date: '2026-11-08',
      company_name: companyAddr.address_title,
      company_gstin: gstin,
      company_address: companyAddr,
      party_name: buyerKA.address_title,
      gst_category: 'Registered Regular',
      billing_address: buyerKA,
      items: [{ item_code: 'CLOUD-PRO', item_name: 'Cloud License', gst_hsn_code: '998314', qty: 1, rate: 50000, gst_treatment: 'Taxable', gst_rate: 18 }],
    },
    {
      doc_type: 'sales_invoice',
      name: 'DEMO/26-27/1102',
      posting_date: '2026-11-15',
      company_name: companyAddr.address_title,
      company_gstin: gstin,
      company_address: companyAddr,
      party_name: localParty.address_title,
      gst_category: 'Unregistered',
      billing_address: localParty,
      items: [{ item_code: 'SUPPORT', item_name: 'Annual Support', gst_hsn_code: '998314', qty: 1, rate: 20000, gst_treatment: 'Taxable', gst_rate: 18 }],
    },
    {
      doc_type: 'sales_invoice',
      name: 'DEMO/26-27/1103',
      posting_date: '2026-11-20',
      company_name: companyAddr.address_title,
      company_gstin: gstin,
      company_address: companyAddr,
      party_name: overseasBuyer.address_title,
      gst_category: 'Overseas',
      is_export_with_gst: true,
      export: { port_code: 'INBOM4', shipping_bill_number: 'SB1103', shipping_bill_date: '2026-11-20' },
      billing_address: overseasBuyer,
      items: [{ item_code: 'DEV-EXP', item_name: 'Export Software', gst_hsn_code: '998314', qty: 1, rate: 30000, gst_treatment: 'Zero-Rated', gst_rate: 18 }],
    },
    {
      doc_type: 'purchase_invoice',
      name: 'PINV/26-27/1101',
      posting_date: '2026-11-18',
      company_name: companyAddr.address_title,
      company_gstin: gstin,
      company_address: companyAddr,
      party_name: 'Local GTA Freight',
      gst_category: 'Unregistered',
      is_reverse_charge: true,
      billing_address: localParty,
      items: [{ item_code: 'GTA', item_name: 'Transport GTA', gst_hsn_code: '996511', qty: 1, rate: 10000, gst_treatment: 'Taxable', gst_rate: 5 }],
    },
    // ---- Dec 2026 (GSTR-1 ₹9,000 vs GSTR-3B ₹7,200 -> Mismatch + DRC-01B risk) ----
    {
      doc_type: 'sales_invoice',
      name: 'DEMO/26-27/1201',
      posting_date: '2026-12-10',
      company_name: companyAddr.address_title,
      company_gstin: gstin,
      company_address: companyAddr,
      party_name: buyerTN.address_title,
      gst_category: 'Registered Regular',
      billing_address: buyerTN,
      items: [{ item_code: 'CONSULT', item_name: 'GST Consulting', gst_hsn_code: '998314', qty: 1, rate: 40000, gst_treatment: 'Taxable', gst_rate: 18 }],
    },
    {
      doc_type: 'sales_invoice',
      name: 'DEMO/26-27/1202',
      posting_date: '2026-12-16',
      company_name: companyAddr.address_title,
      company_gstin: gstin,
      company_address: companyAddr,
      party_name: localParty.address_title,
      gst_category: 'Unregistered',
      billing_address: localParty,
      items: [{ item_code: 'RETAIL-SVC', item_name: 'Setup Fee', gst_hsn_code: '998314', qty: 1, rate: 10000, gst_treatment: 'Taxable', gst_rate: 18 }],
    },
  ];

  const savedDocs = [];
  for (const raw of rawDocs) {
    const computed = await computeTaxes(raw);
    savedDocs.push(await repo.saveDocument(ORG_ID, computed));
  }

  // Save 112026 GSTR-1 & GSTR-3B (Matched & Filed)
  const novDocs = savedDocs.filter((d) => d.posting_date.startsWith('2026-11'));
  const g1Nov = buildGstr1(novDocs, { companyGstin: gstin, period: '112026', fromDate: '2026-11-01', toDate: '2026-11-30' });
  const g3Nov = buildGstr3b(novDocs, { companyGstin: gstin, period: '112026', fromDate: '2026-11-01', toDate: '2026-11-30' });
  await repo.saveReturn(ORG_ID, {
    return_type: 'GSTR1',
    gstin,
    period: '112026',
    filing_preference: 'Monthly',
    filing_status: 'filed',
    ack_num: `AA${stateNum}1126DEMO1`,
    filed_at: new Date('2026-12-11T10:30:00Z'),
    generated_at: new Date('2026-12-10T10:00:00Z'),
    books: g1Nov.books,
    json: g1Nov.json,
  });
  await repo.saveReturn(ORG_ID, {
    return_type: 'GSTR3B',
    gstin,
    period: '112026',
    portal_status: 'filed',
    filing_status: 'Filed',
    ack_num: `AA${stateNum}1126DEMO3`,
    filed_at: new Date('2026-12-20T11:15:00Z'),
    generated_at: new Date('2026-12-19T11:00:00Z'),
    json: g3Nov,
  });

  // Save 122026 GSTR-1 (full ₹9,000) & GSTR-3B (missing B2C ₹1,800 -> Mismatch + DRC-01B Risk)
  const decDocs = savedDocs.filter((d) => d.posting_date.startsWith('2026-12'));
  const g1Dec = buildGstr1(decDocs, { companyGstin: gstin, period: '122026', fromDate: '2026-12-01', toDate: '2026-12-31' });
  const g3DecOnlyB2B = buildGstr3b([decDocs[0]], { companyGstin: gstin, period: '122026', fromDate: '2026-12-01', toDate: '2026-12-31' });
  await repo.saveReturn(ORG_ID, {
    return_type: 'GSTR1',
    gstin,
    period: '122026',
    filing_preference: 'Monthly',
    filing_status: 'filed',
    ack_num: `AA${stateNum}1226DEMO1`,
    filed_at: new Date('2026-12-22T08:00:00Z'),
    generated_at: new Date('2026-12-21T18:00:00Z'),
    books: g1Dec.books,
    json: g1Dec.json,
  });
  await repo.saveReturn(ORG_ID, {
    return_type: 'GSTR3B',
    gstin,
    period: '122026',
    portal_status: 'saved',
    generated_at: new Date('2026-12-22T08:15:00Z'),
    json: g3DecOnlyB2B,
  });

  const check = await reconcileGstr1Vs3b(repo, ORG_ID, { gstin, from_period: '112026', to_period: '122026' });
  console.log(`Seeded ${savedDocs.length} documents & 4 return logs for org="${ORG_ID}", gstin="${gstin}".`);
  console.log('Reconciliation summary:', JSON.stringify(check.summary));
  await client.close();
}

main().catch((err) => {
  console.error('Demo seed failed:', err);
  process.exit(1);
});

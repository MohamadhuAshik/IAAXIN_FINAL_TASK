/**
 * Section 5 (ITC Management #40-#43) verification:
 * - #41 Statutory Rule 88A ITC set-off engine (cgst_first, sgst_first, equal_split + mandatory RCM cash)
 *       and /portal/gstr3b/offset auto-offset integration with mockGstn
 * - #42 Running Monthly ITC Ledger across multiple periods with purchases, itc_journal reversals/reclaims,
 *       and filed GSTR-3B utilisation
 * - #43 Vendor-wise ITC Risk & Follow-Up Tracker + automatic closure to Resolved when 2B matches
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { makeRepo } from './helpers/repo.js';
import { startMockGstn } from './helpers/mockGstn.js';
import { createGstRouter } from '../src/service/app.js';
import { GstReturnsApi } from '../src/portal/returnsClient.js';
import { MemorySessionStore } from '../src/portal/sessionStore.js';
import { computeStatutoryItcSetOff } from '../src/itc/setOff.js';

const CO_GSTIN = '33AAACI1195H1ZT';
const CUST_KA = '29AAFCA7488L1ZW';
const TN_BUYER_ADDR = {
  id: 'tn-buyer',
  address_title: 'Delta Retail TN',
  address_line1: '55 Mount Road',
  city: 'Chennai',
  pincode: '600006',
  state: 'Tamil Nadu',
  gst_state_number: '33',
  country: 'India',
};

const TN_CO_ADDR = {
  id: 'co-tn',
  address_title: 'Iaaxin TN',
  address_line1: '10 Anna Salai',
  city: 'Chennai',
  pincode: '600002',
  state: 'Tamil Nadu',
  gst_state_number: '33',
  country: 'India',
  gstin: CO_GSTIN,
};

const KA_ADDR = {
  id: 'ka-1',
  address_title: 'Acme KA',
  address_line1: '22 MG Road',
  city: 'Bengaluru',
  pincode: '560001',
  state: 'Karnataka',
  gst_state_number: '29',
  country: 'India',
  gstin: CUST_KA,
};


function startApp(repo, { returnsApiFor = null, now = () => new Date('2026-11-25') } = {}) {
  const app = express();
  app.use((r, _s, n) => { r.orgId = 'org'; n(); });
  app.use('/', createGstRouter({ repo, now, ...(returnsApiFor ? { returnsApiFor } : {}) }));
  const srv = app.listen(0);
  const base = `http://127.0.0.1:${srv.address().port}`;
  const call = async (m, p, b) => {
    const r = await fetch(base + p, {
      method: m,
      headers: { 'content-type': 'application/json' },
      body: b === undefined ? undefined : JSON.stringify(b),
    });
    return { status: r.status, body: await r.json() };
  };
  return { srv, call };
}

test('#41 Rule 88A set-off priorities (cgst_first, sgst_first, equal_split) + mandatory RCM cash', () => {
  // Forward liability: IGST 1000, CGST 1500, SGST 1500, Cess 100
  // RCM liability:     CGST 250, SGST 250 (must always be paid in cash)
  // Available ITC:     IGST 2000 (1000 goes to IGST, remaining 1000 goes to CGST/SGST per priority),
  //                    CGST 800, SGST 900, Cess 150
  const baseInput = {
    forwardLiability: { igst: 1000, cgst: 1500, sgst: 1500, cess: 100 },
    rcmLiability: { igst: 0, cgst: 250, sgst: 250, cess: 0 },
    availableItc: { igst: 2000, cgst: 800, sgst: 900, cess: 150 },
  };

  // 1. cgst_first: remaining 1000 IGST goes to CGST (CGST rem 500 -> paid by CGST 500, leaving CGST ITC 300;
  //    SGST rem 1500 -> paid by SGST 900, leaving SGST cash 600)
  const cgstFirst = computeStatutoryItcSetOff({ ...baseInput, priority: 'cgst_first' });
  assert.equal(cgstFirst.pditc.i_pdi, 1000);
  assert.equal(cgstFirst.pditc.i_pdc, 1000);
  assert.equal(cgstFirst.pditc.i_pds, 0);
  assert.equal(cgstFirst.pditc.c_pdc, 500);
  assert.equal(cgstFirst.pditc.s_pds, 900);
  assert.equal(cgstFirst.pditc.cs_pdcs, 100);
  assert.equal(cgstFirst.closing_itc.igst, 0);
  assert.equal(cgstFirst.closing_itc.cgst, 300);
  assert.equal(cgstFirst.closing_itc.sgst, 0);
  assert.equal(cgstFirst.closing_itc.cess, 50);
  // Cash payable includes forward shortfall (SGST 600) + mandatory RCM (CGST 250 + SGST 250)
  assert.equal(cgstFirst.cash_payable.cgst, 250);
  assert.equal(cgstFirst.cash_payable.sgst, 850);

  // 2. sgst_first: remaining 1000 IGST goes to SGST
  const sgstFirst = computeStatutoryItcSetOff({ ...baseInput, priority: 'sgst_first' });
  assert.equal(sgstFirst.pditc.i_pds, 1000);
  assert.equal(sgstFirst.pditc.i_pdc, 0);
  assert.equal(sgstFirst.pditc.s_pds, 500);
  assert.equal(sgstFirst.pditc.c_pdc, 800);
  assert.equal(sgstFirst.closing_itc.sgst, 400);
  assert.equal(sgstFirst.closing_itc.cgst, 0);
  assert.equal(sgstFirst.cash_payable.cgst, 950); // 700 fwd + 250 RCM
  assert.equal(sgstFirst.cash_payable.sgst, 250); // 0 fwd + 250 RCM

  // 3. equal_split: remaining 1000 IGST split 500 CGST / 500 SGST
  const eq = computeStatutoryItcSetOff({ ...baseInput, priority: 'equal_split' });
  assert.equal(eq.pditc.i_pdc, 500);
  assert.equal(eq.pditc.i_pds, 500);
  assert.equal(eq.pditc.c_pdc, 800);
  assert.equal(eq.pditc.s_pds, 900);
  assert.equal(eq.cash_payable.cgst, 450); // 200 fwd + 250 RCM
  assert.equal(eq.cash_payable.sgst, 350); // 100 fwd + 250 RCM
});

test('#41 + #42: GET /itc/set-off, /portal/gstr3b/offset auto-offset, and multi-month Running ITC Ledger', async () => {
  const repo = makeRepo();
  await repo.ready;
  const g = await startMockGstn();
  const sessions = new MemorySessionStore();
  const { srv, call } = startApp(repo, {
    returnsApiFor: async (_o, gstin) => new GstReturnsApi({
      provider: { baseUrl: g.url },
      credentials: { gstin, username: 'iaaxin' },
      gstnCertificate: g.publicKeyPem,
      sessionStore: sessions,
    }),
  });

  try {
    // October 2026: Purchase 10,000 @ 18% IGST (1800 ITC) + Reversal Of ITC 200 IGST -> available 1600 IGST
    //               Sales 5,000 @ 18% CGST/SGST (450 CGST + 450 SGST = 900 tax)
    assert.equal((await call('POST', '/documents', {
      doc_type: 'purchase_invoice',
      name: 'PI-OCT-1',
      bill_no: 'B-OCT-1',
      bill_date: '2026-10-05',
      posting_date: '2026-10-05',
      company_name: 'Iaaxin',
      company_gstin: CO_GSTIN,
      company_address: TN_CO_ADDR,
      party_name: 'Acme KA',
      gst_category: 'Registered Regular',
      billing_address: KA_ADDR,
      items: [{ item_code: 'S', item_name: 'Cloud', gst_hsn_code: '998315', qty: 1, rate: 10000, gst_treatment: 'Taxable', gst_rate: 18 }],
    })).status, 201);

    assert.equal((await call('POST', '/adjustments', {
      doc_type: 'itc_journal',
      name: 'JV-OCT-REV',
      posting_date: '2026-10-20',
      company_gstin: CO_GSTIN,
      voucher_type: 'Reversal Of ITC',
      ineligibility_reason: 'Others',
      igst: 200,
    })).status, 201);

    assert.equal((await call('POST', '/documents', {
      doc_type: 'sales_invoice',
      name: 'SI-OCT-1',
      posting_date: '2026-10-12',
      company_name: 'Iaaxin',
      company_gstin: CO_GSTIN,
      company_address: TN_CO_ADDR,
      party_name: 'Delta Retail TN',
      gst_category: 'Unregistered',
      billing_address: TN_BUYER_ADDR,
      items: [{ item_code: 'S', item_name: 'Design', gst_hsn_code: '998315', qty: 1, rate: 5000, gst_treatment: 'Taxable', gst_rate: 18 }],
    })).status, 201);

    // Check Rule 88A preview endpoint with equal_split priority: IGST 1600 covers CGST 450 & SGST 450 -> closing IGST 700
    const so = await call('GET', `/itc/set-off?gstin=${CO_GSTIN}&period=102026&priority=equal_split`);
    assert.equal(so.status, 200);
    assert.equal(so.body.utilised_itc.igst, 900);
    assert.equal(so.body.pditc.i_pdc, 450);
    assert.equal(so.body.pditc.i_pds, 450);
    assert.equal(so.body.closing_itc.igst, 700);
    assert.equal(so.body.cash_payable.total, 0);

    // Portal GSTR-3B offset WITHOUT supplying `offset` -> auto-computes Rule 88A offset and posts to GSTN
    assert.equal((await call('POST', '/portal/otp/verify', { gstin: CO_GSTIN, otp: g.otp })).status, 200);
    assert.equal((await call('POST', '/books-check', {
      gstin: CO_GSTIN,
      period: '102026',
      ledger: [
        { doc_type: 'sales_invoice', name: 'SI-OCT-1', taxable_value: 5000, igst: 0, cgst: 450, sgst: 450, cess: 0 },
        { doc_type: 'purchase_invoice', name: 'PI-OCT-1', taxable_value: 10000, igst: 1800, cgst: 0, sgst: 0, cess: 0 },
        { doc_type: 'itc_journal', name: 'JV-OCT-REV', taxable_value: 0, igst: 200, cgst: 0, sgst: 0, cess: 0 },
      ],
    })).status, 200);
    assert.equal((await call('POST', '/portal/gstr3b/save', { gstin: CO_GSTIN, period: '102026' })).status, 200);
    assert.equal((await call('POST', '/portal/gstr3b/submit', { gstin: CO_GSTIN, period: '102026' })).status, 200);
    const offRes = await call('POST', '/portal/gstr3b/offset', { gstin: CO_GSTIN, period: '102026', priority: 'cgst_first' });
    assert.equal(offRes.status, 200);
    assert.equal(offRes.body.status, 'offset');
    assert.equal(g.state.offset3b.pditc.i_pdc, 450);
    assert.equal(g.state.offset3b.pditc.i_pds, 450);
    assert.equal((await call('POST', '/portal/gstr3b/file', { gstin: CO_GSTIN, period: '102026', pan: 'AAACI1195H', evc_otp: '123456' })).status, 200);

    // November 2026: Reclaim 150 IGST via itc_journal
    assert.equal((await call('POST', '/adjustments', {
      doc_type: 'itc_journal',
      name: 'JV-NOV-REC',
      posting_date: '2026-11-10',
      company_gstin: CO_GSTIN,
      voucher_type: 'Reclaim of ITC Reversal',
      igst: 150,
    })).status, 201);

    // Running Monthly ITC Ledger: Oct closing 700 becomes Nov opening 700, Nov reclaim +150 -> Nov closing 850
    const ledger = await call('GET', `/itc/ledger?gstin=${CO_GSTIN}`);
    assert.equal(ledger.status, 200);
    assert.equal(ledger.body.items.length, 2);
    const [oct, nov] = ledger.body.items;
    assert.equal(oct.period, '102026');
    assert.equal(oct.gstr3b_status, 'Filed');
    assert.equal(oct.claimed.igst, 1800);
    assert.equal(oct.reversed.igst, 200);
    assert.equal(oct.utilised.igst, 900);
    assert.equal(oct.closing.igst, 700);

    assert.equal(nov.period, '112026');
    assert.equal(nov.opening.igst, 700);
    assert.equal(nov.claimed.igst, 0);
    assert.equal(nov.reclaimed.igst, 150);
    assert.equal(nov.closing.igst, 850);
    assert.equal(ledger.body.summary.closing_balance.total, 850);
  } finally {
    srv.close();
    await g.close();
  }
});

test('#43 Vendor ITC Risk & Follow-Up Tracker: alert persistence + auto-close to Resolved when 2B matches', async () => {
  const repo = makeRepo();
  await repo.ready;
  const { srv, call } = startApp(repo);

  try {
    // 1. Purchase recorded in books with no matching GSTR-2B row yet
    assert.equal((await call('POST', '/documents', {
      doc_type: 'purchase_invoice',
      name: 'PI-RISK-1',
      bill_no: 'KA-501',
      bill_date: '2026-10-08',
      posting_date: '2026-10-08',
      company_name: 'Iaaxin',
      company_gstin: CO_GSTIN,
      company_address: TN_CO_ADDR,
      party_name: 'Acme KA',
      gst_category: 'Registered Regular',
      billing_address: KA_ADDR,
      items: [{ item_code: 'S', item_name: 'Consulting', gst_hsn_code: '998315', qty: 1, rate: 20000, gst_treatment: 'Taxable', gst_rate: 18 }],
    })).status, 201);

    // 2. Vendor summary shows Acme KA with ITC at risk = 3600 (Only in Books)
    let vs = await call('GET', `/itc/vendor-summary?company_gstin=${CO_GSTIN}&from_date=2026-10-01&to_date=2026-10-31`);
    assert.equal(vs.status, 200);
    assert.equal(vs.body.summary.at_risk_vendors, 1);
    assert.equal(vs.body.summary.total_itc_at_risk, 3600);
    assert.equal(vs.body.items[0].supplier_gstin, CUST_KA);
    assert.equal(vs.body.items[0].only_in_books_count, 1);
    assert.equal(vs.body.items[0].itc_at_risk, 3600);

    // 3. Log follow-up + emit reminder notification
    const fu = await call('POST', '/itc/vendor-followups', {
      company_gstin: CO_GSTIN,
      supplier_gstin: CUST_KA,
      supplier_name: 'Acme KA',
      email: 'ap@acmeka.example',
      status: 'Follow-up Sent',
      notes: 'Requested GSTR-1 upload',
      next_followup_date: '2026-11-30',
      emit_alert: true,
    });
    assert.equal(fu.status, 200);
    assert.equal(fu.body.status, 'Follow-up Sent');

    const alerts = await repo.listNotifications('org', {});
    assert.ok(alerts.some((a) => a.category === 'general' && a.title.includes('Acme KA')));

    // 4. Import matching GSTR-2B JSON & run reconciliation -> vendor follow-up auto-closes to Resolved
    const twoB = {
      data: {
        gstin: CO_GSTIN,
        rtnprd: '102026',
        gendt: '14-11-2026',
        docdata: {
          b2b: [{
            ctin: CUST_KA,
            trdnm: 'Acme KA',
            supfildt: '11-11-2026',
            supprd: '102026',
            inv: [{
              inum: 'KA-501',
              typ: 'R',
              dt: '08-10-2026',
              val: 23600,
              pos: '33',
              rev: 'N',
              itcavl: 'Y',
              txval: 20000,
              igst: 3600,
              cgst: 0,
              sgst: 0,
              cess: 0,
            }],
          }],
        },
      },
    };
    assert.equal((await call('POST', '/returns/gstr2b/import', twoB)).status, 200);
    const recon = await call('POST', '/reconciliation/run', {
      company_gstin: CO_GSTIN,
      from_date: '2026-10-01',
      to_date: '2026-10-31',
    });
    assert.equal(recon.status, 200);
    assert.equal(recon.body.matched, 1);

    vs = await call('GET', `/itc/vendor-summary?company_gstin=${CO_GSTIN}&from_date=2026-10-01&to_date=2026-10-31`);
    assert.equal(vs.status, 200);
    assert.equal(vs.body.summary.at_risk_vendors, 0);
    assert.equal(vs.body.summary.total_itc_at_risk, 0);
    assert.equal(vs.body.items[0].matched_count, 1);
    assert.equal(vs.body.items[0].itc_at_risk, 0);
    assert.equal(vs.body.items[0].followup.status, 'Resolved');
    assert.ok(vs.body.items[0].followup.auto_closed_at);
  } finally {
    srv.close();
  }
});

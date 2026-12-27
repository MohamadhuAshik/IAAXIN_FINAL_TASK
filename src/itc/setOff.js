/**
 * Statutory GST ITC Utilisation & Set-Off Engine (Section 5 #41 — CGST Rule 88A).
 *
 * Rules implemented:
 *   1. Reverse Charge (RCM) liabilities MUST be paid in Cash (ITC cannot offset RCM).
 *   2. IGST credit MUST be exhausted completely before utilising CGST or SGST credits:
 *      IGST credit -> IGST liability -> CGST & SGST liabilities (user preference: 'cgst_first', 'sgst_first', or 'equal_split').
 *   3. CGST credit -> remaining CGST liability -> remaining IGST liability (cannot pay SGST).
 *   4. SGST credit -> remaining SGST liability -> remaining IGST liability (cannot pay CGST).
 *   5. Cess credit -> Cess liability only.
 */
import { bankersRoundingLegacy } from '../util/rounding.js';
import { GstValidationError } from '../errors.js';

const r2 = (v) => bankersRoundingLegacy(Math.max(0, Number(v) || 0), 2);
export const SETOFF_PRIORITIES = ['cgst_first', 'sgst_first', 'equal_split'];

function emptyHeads() {
  return { igst: 0, cgst: 0, sgst: 0, cess: 0 };
}

function sumHeads(h) {
  return r2((h.igst || 0) + (h.cgst || 0) + (h.sgst || 0) + (h.cess || 0));
}

export function extractGstr3bLiabilityAndItc(gstr3bJson = {}) {
  const sup = gstr3bJson.sup_details || {};
  const eco = gstr3bJson.eco_dtls || {};
  const outNodes = [sup.osup_det, sup.osup_zero, eco.eco_reg_sup];
  const rcmNode = sup.isup_rev || {};
  const itcNet = gstr3bJson.itc_elg?.itc_net || {};

  const forward = emptyHeads();
  for (const n of outNodes) {
    if (!n) continue;
    forward.igst = r2(forward.igst + (Number(n.iamt) || 0));
    forward.cgst = r2(forward.cgst + (Number(n.camt) || 0));
    forward.sgst = r2(forward.sgst + (Number(n.samt) || 0));
    forward.cess = r2(forward.cess + (Number(n.csamt) || 0));
  }

  const rcm = {
    igst: r2(rcmNode.iamt),
    cgst: r2(rcmNode.camt),
    sgst: r2(rcmNode.samt),
    cess: r2(rcmNode.csamt),
  };

  const itc = {
    igst: r2(itcNet.iamt),
    cgst: r2(itcNet.camt),
    sgst: r2(itcNet.sgst ?? itcNet.samt),
    cess: r2(itcNet.csamt),
  };

  return { forward, rcm, itc };
}

export function computeStatutoryItcSetOff({
  forwardLiability = emptyHeads(),
  rcmLiability = emptyHeads(),
  availableItc = emptyHeads(),
  priority = 'cgst_first',
} = {}) {
  if (!SETOFF_PRIORITIES.includes(priority)) {
    throw new GstValidationError('SETOFF_PRIORITY_INVALID', `priority must be one of ${SETOFF_PRIORITIES.join(', ')}`);
  }

  const remLiab = {
    igst: r2(forwardLiability.igst),
    cgst: r2(forwardLiability.cgst),
    sgst: r2(forwardLiability.sgst),
    cess: r2(forwardLiability.cess),
  };
  const remItc = {
    igst: r2(availableItc.igst),
    cgst: r2(availableItc.cgst),
    sgst: r2(availableItc.sgst),
    cess: r2(availableItc.cess),
  };

  const pditc = {
    i_pdi: 0, i_pdc: 0, i_pds: 0,
    c_pdi: 0, c_pdc: 0,
    s_pdi: 0, s_pds: 0,
    cs_pdcs: 0,
  };

  const take = (itcHead, liabHead, maxAmt = Infinity) => {
    const used = r2(Math.min(remItc[itcHead], remLiab[liabHead], maxAmt));
    remItc[itcHead] = r2(remItc[itcHead] - used);
    remLiab[liabHead] = r2(remLiab[liabHead] - used);
    return used;
  };

  // Rule 88A Step 1: IGST ITC -> IGST first
  pditc.i_pdi = take('igst', 'igst');

  // Step 2: Remaining IGST ITC -> CGST / SGST per priority
  if (priority === 'cgst_first') {
    pditc.i_pdc = take('igst', 'cgst');
    pditc.i_pds = take('igst', 'sgst');
  } else if (priority === 'sgst_first') {
    pditc.i_pds = take('igst', 'sgst');
    pditc.i_pdc = take('igst', 'cgst');
  } else {
    const half = r2(remItc.igst / 2);
    pditc.i_pdc = take('igst', 'cgst', half);
    pditc.i_pds = take('igst', 'sgst', half);
    pditc.i_pdc = r2(pditc.i_pdc + take('igst', 'cgst'));
    pditc.i_pds = r2(pditc.i_pds + take('igst', 'sgst'));
  }

  // Rule 88A Step 3: CGST ITC -> CGST, then IGST (never SGST)
  pditc.c_pdc = take('cgst', 'cgst');
  pditc.c_pdi = take('cgst', 'igst');

  // Rule 88A Step 4: SGST ITC -> SGST, then IGST (never CGST)
  pditc.s_pds = take('sgst', 'sgst');
  pditc.s_pdi = take('sgst', 'igst');

  // Step 5: Cess ITC -> Cess
  pditc.cs_pdcs = take('cess', 'cess');

  const pdcash = {
    igst: r2(remLiab.igst + r2(rcmLiability.igst)),
    cgst: r2(remLiab.cgst + r2(rcmLiability.cgst)),
    sgst: r2(remLiab.sgst + r2(rcmLiability.sgst)),
    cess: r2(remLiab.cess + r2(rcmLiability.cess)),
  };

  const itcUtilised = {
    igst: r2(pditc.i_pdi + pditc.i_pdc + pditc.i_pds),
    cgst: r2(pditc.c_pdc + pditc.c_pdi),
    sgst: r2(pditc.s_pds + pditc.s_pdi),
    cess: pditc.cs_pdcs,
  };

  const portalOffset = {
    pditc: {
      liab_ldg_id: 0,
      trans_typ: 30002,
      i_pdi: pditc.i_pdi,
      i_pdc: pditc.i_pdc,
      i_pds: pditc.i_pds,
      c_pdi: pditc.c_pdi,
      c_pdc: pditc.c_pdc,
      s_pdi: pditc.s_pdi,
      s_pds: pditc.s_pds,
      cs_pdcs: pditc.cs_pdcs,
    },
    pdcash: [
      { liab_ldg_id: 0, trans_typ: 30002, ipd: pdcash.igst, cpd: pdcash.cgst, spd: pdcash.sgst, cspd: pdcash.cess },
      { liab_ldg_id: 0, trans_typ: 30003, ipd: r2(rcmLiability.igst), cpd: r2(rcmLiability.cgst), spd: r2(rcmLiability.sgst), cspd: r2(rcmLiability.cess) },
    ],
  };

  return {
    priority,
    forward_liability: { ...forwardLiability, total: sumHeads(forwardLiability) },
    rcm_cash_liability: { ...rcmLiability, total: sumHeads(rcmLiability) },
    available_itc: { ...availableItc, total: sumHeads(availableItc) },
    utilised_itc: { ...itcUtilised, total: sumHeads(itcUtilised) },
    cash_payable: { ...pdcash, total: sumHeads(pdcash) },
    closing_itc: { ...remItc, total: sumHeads(remItc) },
    pditc,
    portal_offset: portalOffset,
  };
}

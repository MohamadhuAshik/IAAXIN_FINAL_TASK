/**
 * A4 PDF 1.4 Acknowledgement Receipt generator for Filed GST Returns (Gap #69 — ARN PDF).
 * Reuses PdfDoc from invoicePdf.js (zero native dependencies).
 */
import { PdfDoc, MARGIN, CONTENT_W, money, wrapLine } from './invoicePdf.js';

function periodDisplay(period) {
  if (!/^\d{6}$/.test(period || '')) return period || 'N/A';
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return `${months[Number(period.slice(0, 2)) - 1] || period.slice(0, 2)} ${period.slice(2)} (${period})`;
}

function summarizeReturnFinancials(log) {
  const json = log.json || {};
  if (log.return_type === 'GSTR3B') {
    const sup = json.sup_details || {};
    const rows = [
      ['3.1(a) Taxable Outward Supplies', sup.osup_det || {}],
      ['3.1(b) Zero-Rated Supplies', sup.osup_zero || {}],
      ['3.1(d) Inward Reverse Charge (RCM)', sup.isup_rev || {}],
    ];
    const itc = json.itc_elg?.itc_net || {};
    return {
      mode: 'gstr3b',
      rows: rows.map(([label, n]) => ({
        label,
        taxable: Number(n.txval) || 0,
        igst: Number(n.iamt) || 0,
        cgst: Number(n.camt) || 0,
        sgst: Number(n.samt) || 0,
        cess: Number(n.csamt) || 0,
      })),
      itcNet: {
        igst: Number(itc.iamt) || 0,
        cgst: Number(itc.camt) || 0,
        sgst: Number(itc.samt ?? itc.sgst) || 0,
        cess: Number(itc.csamt) || 0,
      },
    };
  }

  // GSTR1 / GSTR1A
  const sectionCounts = [
    ['B2B Invoices', (json.b2b || []).reduce((s, x) => s + (x.inv?.length || 0), 0)],
    ['B2C Large', (json.b2cl || []).reduce((s, x) => s + (x.inv?.length || 0), 0)],
    ['B2C Small', (json.b2cs || []).length],
    ['Credit/Debit Notes (CDNR)', (json.cdnr || []).reduce((s, x) => s + (x.nt?.length || 0), 0)],
    ['Exports (EXP)', (json.exp || []).reduce((s, x) => s + (x.inv?.length || 0), 0)],
  ].filter(([, count]) => count > 0);

  return {
    mode: 'gstr1',
    sectionCounts,
  };
}

/** Render an A4 PDF Buffer for a filed GST return's ARN acknowledgement. */
export function buildReturnAckPdfBuffer(returnLog, { registration = null } = {}) {
  const pdf = new PdfDoc();

  // Banner
  pdf.rect(MARGIN, pdf.y, CONTENT_W, 56, { fillRgb: '0.09 0.14 0.25', strokeRgb: '0.09 0.14 0.25' });
  pdf.text('GST RETURN FILING ACKNOWLEDGEMENT', MARGIN + 14, pdf.y - 22, { bold: true, size: 14, rgb: '1 1 1' });
  pdf.text(`Form ${returnLog.return_type}  |  Tax Period: ${periodDisplay(returnLog.period)}`, MARGIN + 14, pdf.y - 39, {
    size: 9.5,
    rgb: '0.82 0.87 0.96',
  });
  pdf.text(`GSTIN: ${returnLog.gstin}`, MARGIN + 300, pdf.y - 22, {
    bold: true,
    size: 10.5,
    rgb: '1 1 1',
    align: 'right',
    colWidth: 208,
  });
  pdf.text(`Status: ${returnLog.filing_status ? String(returnLog.filing_status).toUpperCase() : 'GENERATED'}`, MARGIN + 300, pdf.y - 39, {
    size: 8.5,
    rgb: '0.65 0.93 0.74',
    align: 'right',
    colWidth: 208,
  });
  pdf.y -= 68;

  // ARN Highlights Box
  const arn = returnLog.ack_num || returnLog.upload_reference || 'PENDING_ARN';
  const filedAt = returnLog.filed_at ? new Date(returnLog.filed_at).toISOString().replace('T', ' ').slice(0, 19) + ' UTC' : 'Pending';
  const via = returnLog.filed_via || 'NDE GST Portal Integration';
  const legalName = registration?.legal_name || registration?.branch_name || returnLog.gstin;
  const branchText = [registration?.branch_name, registration?.state].filter(Boolean).join(', ') || 'Registered Office';

  pdf.rect(MARGIN, pdf.y, CONTENT_W, 88, { fillRgb: '0.94 0.98 0.95', strokeRgb: '0.68 0.85 0.72' });
  pdf.text('ACKNOWLEDGEMENT REFERENCE NUMBER (ARN)', MARGIN + 12, pdf.y - 18, { bold: true, size: 8.5, rgb: '0.09 0.45 0.22' });
  pdf.text(String(arn), MARGIN + 12, pdf.y - 34, { bold: true, size: 13.5, rgb: '0.05 0.10 0.16' });
  pdf.text(`Taxpayer: ${legalName}`, MARGIN + 12, pdf.y - 52, { size: 9 });
  pdf.text(`Branch / State: ${branchText}   |   Filing Frequency: ${registration?.filing_frequency || returnLog.filing_preference || 'Monthly'}`, MARGIN + 12, pdf.y - 66, { size: 8.5, rgb: '0.32 0.37 0.45' });
  pdf.text(`Filed On: ${filedAt}   |   Channel: ${via}`, MARGIN + 12, pdf.y - 79, { size: 8.5, rgb: '0.32 0.37 0.45' });
  pdf.y -= 102;

  // Summary Section
  const fin = summarizeReturnFinancials(returnLog);
  pdf.text('RETURN SUMMARY SNAPSHOT', MARGIN, pdf.y, { bold: true, size: 10 });
  pdf.y -= 14;

  if (fin.mode === 'gstr3b') {
    pdf.rect(MARGIN, pdf.y, CONTENT_W, 20, { fillRgb: '0.95 0.96 0.98', strokeRgb: '0.82 0.85 0.90' });
    pdf.text('Table Section', MARGIN + 8, pdf.y - 13, { bold: true, size: 8.5 });
    pdf.text('Taxable Value', MARGIN + 205, pdf.y - 13, { bold: true, size: 8.5, align: 'right', colWidth: 72 });
    pdf.text('IGST', MARGIN + 280, pdf.y - 13, { bold: true, size: 8.5, align: 'right', colWidth: 60 });
    pdf.text('CGST', MARGIN + 345, pdf.y - 13, { bold: true, size: 8.5, align: 'right', colWidth: 55 });
    pdf.text('SGST', MARGIN + 405, pdf.y - 13, { bold: true, size: 8.5, align: 'right', colWidth: 55 });
    pdf.text('Cess', MARGIN + 465, pdf.y - 13, { bold: true, size: 8.5, align: 'right', colWidth: 50 });
    pdf.y -= 20;

    for (const r of fin.rows) {
      pdf.rect(MARGIN, pdf.y, CONTENT_W, 20);
      pdf.text(wrapLine(r.label, 38)[0] || r.label, MARGIN + 8, pdf.y - 13, { size: 8.2 });
      pdf.text(money(r.taxable), MARGIN + 205, pdf.y - 13, { size: 8.2, align: 'right', colWidth: 72 });
      pdf.text(money(r.igst), MARGIN + 280, pdf.y - 13, { size: 8.2, align: 'right', colWidth: 60 });
      pdf.text(money(r.cgst), MARGIN + 345, pdf.y - 13, { size: 8.2, align: 'right', colWidth: 55 });
      pdf.text(money(r.sgst), MARGIN + 405, pdf.y - 13, { size: 8.2, align: 'right', colWidth: 55 });
      pdf.text(money(r.cess), MARGIN + 465, pdf.y - 13, { size: 8.2, align: 'right', colWidth: 50 });
      pdf.y -= 20;
    }

    pdf.rect(MARGIN, pdf.y, CONTENT_W, 22, { fillRgb: '0.94 0.98 0.95', strokeRgb: '0.68 0.85 0.72' });
    pdf.text('4(C) Net Eligible ITC Claimed', MARGIN + 8, pdf.y - 14, { bold: true, size: 8.5, rgb: '0.09 0.45 0.22' });
    pdf.text('-', MARGIN + 205, pdf.y - 14, { size: 8.5, align: 'right', colWidth: 72 });
    pdf.text(money(fin.itcNet.igst), MARGIN + 280, pdf.y - 14, { bold: true, size: 8.2, align: 'right', colWidth: 60 });
    pdf.text(money(fin.itcNet.cgst), MARGIN + 345, pdf.y - 14, { bold: true, size: 8.2, align: 'right', colWidth: 55 });
    pdf.text(money(fin.itcNet.sgst), MARGIN + 405, pdf.y - 14, { bold: true, size: 8.2, align: 'right', colWidth: 55 });
    pdf.text(money(fin.itcNet.cess), MARGIN + 465, pdf.y - 14, { bold: true, size: 8.2, align: 'right', colWidth: 50 });
    pdf.y -= 30;
  } else {
    pdf.rect(MARGIN, pdf.y, CONTENT_W, 20, { fillRgb: '0.95 0.96 0.98', strokeRgb: '0.82 0.85 0.90' });
    pdf.text('Return Section', MARGIN + 10, pdf.y - 13, { bold: true, size: 8.5 });
    pdf.text('Document Count', MARGIN + 380, pdf.y - 13, { bold: true, size: 8.5, align: 'right', colWidth: 130 });
    pdf.y -= 20;

    if (!fin.sectionCounts.length) {
      pdf.rect(MARGIN, pdf.y, CONTENT_W, 22);
      pdf.text('Nil / No outward records in uploaded return payload', MARGIN + 10, pdf.y - 14, { size: 8.5, rgb: '0.4 0.45 0.52' });
      pdf.y -= 22;
    } else {
      for (const [sec, count] of fin.sectionCounts) {
        pdf.rect(MARGIN, pdf.y, CONTENT_W, 20);
        pdf.text(sec, MARGIN + 10, pdf.y - 13, { size: 8.5 });
        pdf.text(String(count), MARGIN + 380, pdf.y - 13, { bold: true, size: 8.5, align: 'right', colWidth: 130 });
        pdf.y -= 20;
      }
    }
    pdf.y -= 10;
  }

  pdf.text(
    'Note: System-generated acknowledgement receipt matching GST return filing record in gst_return_log.',
    MARGIN,
    pdf.y - 8,
    { size: 8, rgb: '0.45 0.50 0.58' },
  );

  return pdf.buildBuffer();
}

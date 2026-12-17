/**
 * Purchase reconciliation workbook: summary by match status, then one row per pair with books and
 * 2A/2B side by side and the differences. Not a port: upstream's purchase reconciliation export is
 * tied to its Frappe UI; this lays out the same information from getReconciliationData().
 */
import ExcelJS from 'exceljs';

const AMOUNTS = ['taxable_value', 'igst', 'cgst', 'sgst', 'cess'];
const HEAD = ['Match Status', 'Action', 'Classification', 'Supplier GSTIN', 'Bill No', 'Bill Date', 'Purchase Invoice',
  ...AMOUNTS.map((a) => `Books ${a.replace('_', ' ')}`), ...AMOUNTS.map((a) => `2A/2B ${a.replace('_', ' ')}`), ...AMOUNTS.map((a) => `Difference ${a.replace('_', ' ')}`)];

export async function exportReconciliationExcel({ rows, gstin, fromDate, toDate }) {
  const wb = new ExcelJS.Workbook();
  const sum = wb.addWorksheet('Summary');
  sum.addRow(['GSTIN', gstin]); sum.addRow(['Period', `${fromDate} to ${toDate}`]); sum.addRow([]);
  sum.addRow(['Match Status', 'Count', 'Books taxable value', '2A/2B taxable value', 'Books tax', '2A/2B tax']).font = { bold: true };
  const by = {};
  for (const r of rows) {
    const s = (by[r.match_status] ||= { n: 0, bt: 0, gt: 0, btax: 0, gtax: 0 });
    s.n++; s.bt += r.books?.taxable_value || 0; s.gt += r.inward?.taxable_value || 0;
    s.btax += ['igst', 'cgst', 'sgst', 'cess'].reduce((a, k) => a + (r.books?.[k] || 0), 0);
    s.gtax += ['igst', 'cgst', 'sgst', 'cess'].reduce((a, k) => a + (r.inward?.[k] || 0), 0);
  }
  for (const [k, s] of Object.entries(by)) sum.addRow([k, s.n, s.bt, s.gt, s.btax, s.gtax]);
  sum.columns.forEach((c, i) => { c.width = i === 0 ? 22 : 18; });

  const ws = wb.addWorksheet('Reconciliation');
  ws.addRow(HEAD).font = { bold: true };
  for (const r of rows) {
    ws.addRow([r.match_status, r.action, r.classification ?? '', r.supplier_gstin ?? '', r.bill_no ?? '', r.bill_date ?? '', r.purchase_invoice ?? '',
      ...AMOUNTS.map((a) => r.books?.[a] ?? null), ...AMOUNTS.map((a) => r.inward?.[a] ?? null), ...AMOUNTS.map((a) => r.differences?.[a] ?? null)]);
  }
  ws.views = [{ state: 'frozen', ySplit: 1 }];
  ws.autoFilter = { from: 'A1', to: { row: 1, column: HEAD.length } };
  for (let c = 8; c <= HEAD.length; c++) ws.getColumn(c).numFmt = '#,##0.00';
  return { name: `Purchase-Reconciliation-${gstin}-${fromDate}_${toDate}.xlsx`, buffer: Buffer.from(await wb.xlsx.writeBuffer()) };
}

/**
 * Portal flows on top of GstReturnsApi + storage. Port of the orchestration parts of
 * utils/gstr_2/__init__.py (download_gstr_2a / download_gstr_2b / download_ims_invoices),
 * doctype/gst_invoice_management_system (upload) and doctype/gst_return_log/generate_gstr_1.py
 * (upload / proceed to file / file GSTR-1). Long waits (portal "queued", status polling) are
 * returned to the caller, so a Temporal workflow can sleep and resume them.
 */
import { importReturn } from '../gstr2/importer.js';
import { importIms, getImsUploadData, markImsUploaded } from '../ims/ims.js';
import { GstValidationError } from '../errors.js';
import { convertToInternalDataFormat } from '../gstr1/json.js';
import { reconcileGstr1 } from '../gstr1/reconcile.js';
import { summarizeFiledGstr1 } from '../gstr1/filedSummary.js';

const res = (r) => r?.result ?? r;
export const GSTR_2A_ACTIONS = { B2B: 'B2B', B2BA: 'B2BA', CDN: 'CDNR', CDNA: 'CDNRA', ISD: 'ISD', IMPG: 'IMPG', IMPGSEZ: 'IMPGSEZ', ECOM: 'ECOM', ECOMA: 'ECOMA', TDS: 'TDS', TCS: 'TCS' };
export const IMS_ACTIONS = { B2B: 'B2B', B2BA: 'B2BA', CN: 'B2BCN', CNA: 'B2BCNA', DN: 'B2BDN', DNA: 'B2BDNA' };

/** download_gstr_2b for one period -> gst_inward_supply */
export async function downloadGstr2b(api, repo, orgId, { gstin, period }) {
  const r = await api.getGstr2b(period);
  if (r.error_type) return { status: r.error_type, message: r.message };
  const out = res(r);
  if (out.token) return { status: 'queued', token: out.token, retry_after_mins: Number(out.est || 0) };
  let data = out.data ?? out;
  // 2B split into files: fetch the remaining parts (file_num) and merge
  for (let n = 2; data.fc && n <= Number(data.fc); n++) {
    const part = res(await api.getGstr2b(period, n));
    for (const [k, v] of Object.entries((part.data ?? part).docdata || {})) (data.docdata[k] ||= []).push(...v);
  }
  if (!data || data.gstin !== gstin) throw new GstValidationError('INVALID_RETURN_DATA', 'Data received seems to be invalid from the GST Portal.');
  return { status: 'imported', ...(await importReturn(repo, orgId, '2B', data, { gstin })) };
}

/** download_gstr_2a for one period: one request per section */
export async function downloadGstr2a(api, repo, orgId, { gstin, period }) {
  const json = { gstin, fp: period }; const queued = []; const notFound = [];
  for (const [action, category] of Object.entries(GSTR_2A_ACTIONS)) {
    const r = await api.getGstr2a(action, period);
    if (r.error_type === 'no_docs_found') { notFound.push(category); continue; }
    if (r.error_type === 'not_applicable') continue;
    if (r.error_type) throw new GstValidationError('PORTAL_DOWNLOAD_FAILED', `Could not download GSTR-2A ${category} data for GSTIN ${gstin} and return period ${period} from the GST Portal. Please try again.`);
    const out = res(r);
    if (out.token) { queued.push({ category, token: out.token, retry_after_mins: Number(out.est || 0) }); continue; }
    const data = out[action.toLowerCase()];
    if (!data) throw new GstValidationError('INVALID_RETURN_DATA', 'Data received seems to be invalid from the GST Portal.');
    json[action.toLowerCase()] = data;
  }
  const stats = await importReturn(repo, orgId, '2A', json, { gstin });
  return { status: queued.length ? 'partly_queued' : 'imported', queued, not_found: notFound, ...stats };
}

/** download_ims_invoices */
export async function downloadIms(api, repo, orgId, { gstin }) {
  const json = {}; const queued = [];
  for (const [action, category] of Object.entries(IMS_ACTIONS)) {
    const r = await api.getIms(action);
    if (r.error_type === 'no_docs_found') continue;
    if (r.error_type) throw new GstValidationError('PORTAL_DOWNLOAD_FAILED', `Could not download IMS ${category} for ${gstin}: ${r.message || r.error_type}`);
    const out = res(r);
    if (out.token) { queued.push({ category, token: out.token, retry_after_mins: Number(out.est || 0) }); continue; }
    json[category.toLowerCase()] = out[category.toLowerCase()] || [];
  }
  const stats = await importIms(repo, orgId, { gstin }, json);
  return { status: queued.length ? 'partly_queued' : 'imported', queued, ...stats };
}

/** Finish a queued IMS download once the portal has prepared the files */
export async function completeQueuedIms(api, repo, orgId, { gstin, token, period = 'ALL' }) {
  const data = await api.getImsFiles(period, token);
  if (data.error_type === 'queued') return { status: 'queued' };
  return { status: 'imported', ...(await importIms(repo, orgId, { gstin }, data)) };
}

/** Upload IMS actions (save) and remember the request so its status can be polled */
export async function uploadIms(api, repo, orgId, { gstin, requestType = 'save' }) {
  const invdata = await getImsUploadData(repo, orgId, gstin, requestType);
  if (!Object.keys(invdata).length) return { status: 'nothing_to_upload' };
  const r = requestType === 'save' ? await api.saveIms(invdata) : await api.resetIms(invdata);
  if (r.error_type) return { status: r.error_type, message: r.message };
  const out = res(r);
  await repo.saveReturn(orgId, { return_type: 'IMS_UPLOAD', gstin, period: String(out.int_tran_id || out.reference_id), invdata, reference_id: out.reference_id, transaction_id: out.int_tran_id, status: 'submitted' });
  return { status: 'submitted', transaction_id: out.int_tran_id, reference_id: out.reference_id };
}

/** Poll IMS upload: when processed, previous_ims_action := ims_action */
export async function checkImsUpload(api, repo, orgId, { gstin, transactionId }) {
  const log = await repo.getReturn(orgId, 'IMS_UPLOAD', gstin, String(transactionId));
  if (!log) throw new GstValidationError('NOT_FOUND', `No IMS upload ${transactionId}`);
  const st = res(await api.imsRequestStatus(transactionId));
  if (st.st === 'P' || st.st === 'PE') {
    await markImsUploaded(repo, orgId, gstin, log.invdata, st.error_report?.data || []);
    await repo.saveReturn(orgId, { ...log, status: st.st === 'P' ? 'processed' : 'processed_with_errors' });
  }
  return { status: { P: 'processed', PE: 'processed_with_errors', IP: 'in_progress', ER: 'error' }[st.st] ?? st.st, details: st };
}

/** GSTR-1 upload: save the JSON built from books on the portal (generate_gstr_1.upload_gstr1) */
export async function uploadGstr1(api, repo, orgId, { gstin, period, json }) {
  const r = await api.saveGstr1(period, json);
  if (r.error_type) return { status: r.error_type, message: r.message };
  const ref = res(r).reference_id;
  await repo.saveReturn(orgId, { ...(await repo.getReturn(orgId, 'GSTR1', gstin, period) || { return_type: 'GSTR1', gstin, period }), upload_reference: ref, upload_status: 'submitted', uploaded_at: new Date() });
  return { status: 'submitted', reference_id: ref };
}

/** RETSTATUS for the last upload */
export async function gstr1UploadStatus(api, repo, orgId, { gstin, period }) {
  const log = await repo.getReturn(orgId, 'GSTR1', gstin, period);
  if (!log?.upload_reference) throw new GstValidationError('NOT_FOUND', 'Upload GSTR-1 first');
  const st = res(await api.getReturnStatus(period, log.upload_reference));
  const status = { P: 'processed', PE: 'processed_with_errors', IP: 'in_progress', ER: 'error', REC: 'received' }[st.status_cd] ?? st.status_cd;
  await repo.saveReturn(orgId, { ...log, upload_status: status, upload_error_report: st.error_report ?? null });
  return { status, error_report: st.error_report ?? null };
}

/** Proceed to file + fetch the summary the taxpayer must confirm before filing */
export async function proceedGstr1(api, repo, orgId, { gstin, period, isNil = false }) {
  const r = await api.proceedToFile('GSTR1', period, isNil);
  if (r.error_type && r.error_code !== 'RET00003') return { status: r.error_type, message: r.message };
  const summary = res(await api.getGstr1('RETSUM', period));
  const log = await repo.getReturn(orgId, 'GSTR1', gstin, period) || { return_type: 'GSTR1', gstin, period };
  await repo.saveReturn(orgId, { ...log, summary, filing_status: 'ready_to_file' });
  return { status: 'ready_to_file', summary };
}

/** File with EVC: uses the summary saved by proceedGstr1 */
export async function fileGstr1(api, repo, orgId, { gstin, period, pan, evcOtp }) {
  const log = await repo.getReturn(orgId, 'GSTR1', gstin, period);
  if (!log?.summary) throw new GstValidationError('NOT_READY', 'Proceed to file first to get the summary');
  if (!pan || !evcOtp) throw new GstValidationError('EVC_REQUIRED', 'PAN and the EVC OTP are required to file');
  const r = await api.fileGstr1(period, log.summary, pan, evcOtp);
  if (r.error_type) return { status: r.error_type, message: r.message };
  const ack = res(r).ack_num;
  await repo.saveReturn(orgId, { ...log, filing_status: 'filed', ack_num: ack, filed_at: new Date() });
  return { status: 'filed', ack_num: ack };
}

export const GSTR1_ACTIONS = ['B2B', 'B2CL', 'B2CS', 'CDNR', 'CDNUR', 'EXP', 'NIL', 'AT', 'TXP', 'SUPECO', 'HSNSUM', 'DOCISS'];
const SECTION_ACTION_MAP = { B2B: 'B2B', B2CL: 'B2CL', B2CS: 'B2CS', CDNR: 'CDNR', CDNUR: 'CDNUR', EXP: 'EXP', NIL: 'NIL', AT: 'AT', TXPD: 'TXP', HSN: 'HSNSUM', DOC_ISSUE: 'DOCISS' };

/**
 * download_gstr1_json_data + get_reconcile_gstr1_data: fetch what is on the portal for the period
 * (filed: only sections in the summary), convert it to internal rows and compare with the books.
 */
export async function compareGstr1WithPortal(api, repo, orgId, { gstin, period }) {
  const log = await repo.getReturn(orgId, 'GSTR1', gstin, period);
  if (!log?.books) throw new GstValidationError('NOT_FOUND', 'Generate GSTR-1 for this period first');
  const filed = log.filing_status === 'filed';
  let actions = GSTR1_ACTIONS; const json = {}; const queued = [];
  if (filed) {
    const summary = res(await api.getGstr1('RETSUM', period));
    Object.assign(json, summary);
    actions = summary.isnil ? [] : [...new Set((summary.sec_sum || []).filter((r) => r.ttl_rec !== 0 && SECTION_ACTION_MAP[r.sec_nm]).map((r) => SECTION_ACTION_MAP[r.sec_nm]))];
  }
  for (const action of actions) {
    const r = await api.getGstr1(action, period);
    if (r.error_type) continue;
    const out = res(r);
    if (out.token) { queued.push({ action, token: out.token, retry_after_mins: Number(out.est || 0) }); continue; }
    Object.assign(json, out);
  }
  const portal = convertToInternalDataFormat(json);
  const filedSummary = filed ? summarizeFiledGstr1(json.sec_sum || []) : null;
  const books = structuredClone(log.books);
  const reconcile = reconcileGstr1(portal, books, { filingStatus: filed ? 'Filed' : 'Not Filed' });
  await repo.saveReturn(orgId, { ...log, books, [filed ? 'filed' : 'unfiled']: portal, reconcile, is_nil: json.isnil === 'Y', compared_at: new Date(), ...(filed && { filed_summary: filedSummary }) });
  const counts = {};
  for (const rows of Object.values(reconcile)) for (const x of Object.values(rows)) { const s = (Array.isArray(x) ? x[0] : x).match_status; counts[s] = (counts[s] || 0) + 1; }
  return { status: queued.length ? 'partly_queued' : 'compared', queued, differences: counts, reconcile, ...(filed && { filed_summary: filedSummary }) };
}

// ---------------- GSTR-3B (upstream ships the API calls but no filing flow; this follows the
// GSTN sequence: save -> validate -> submit -> offset liability -> file with EVC) ----------------

/** Save the GSTR-3B built from books on the portal */
export async function saveGstr3bToPortal(api, repo, orgId, { gstin, period, json }) {
  const r = await api.saveGstr3b(period, json);
  if (r.error_type) return { status: r.error_type, message: r.message };
  const log = await repo.getReturn(orgId, 'GSTR3B', gstin, period) || { return_type: 'GSTR3B', gstin, period };
  await repo.saveReturn(orgId, { ...log, json, portal_status: 'saved', save_reference: res(r).reference_id ?? null });
  return { status: 'saved', reference_id: res(r).reference_id ?? null };
}

/** Portal's own summary, the auto-computed liability/ITC (AUTOLIAB) and a check of our figures against it */
export async function gstr3bPortalView(api, repo, orgId, { gstin, period }) {
  const summary = res(await api.getGstr3b(period));
  const auto = await api.getItcLiability(period);
  const log = await repo.getReturn(orgId, 'GSTR3B', gstin, period) || { return_type: 'GSTR3B', gstin, period };
  await repo.saveReturn(orgId, { ...log, portal_summary: summary, portal_auto: auto.error_type ? null : res(auto) });
  return { summary, auto_calculated: auto.error_type ? null : res(auto) };
}

export async function submitGstr3b(api, repo, orgId, { gstin, period }) {
  const log = await repo.getReturn(orgId, 'GSTR3B', gstin, period);
  if (log?.portal_status !== 'saved') throw new GstValidationError('NOT_READY', 'Save GSTR-3B on the portal first');
  const r = await api.submitGstr3b(period, { gstin, ret_period: period });
  if (r.error_type) return { status: r.error_type, message: r.message };
  await repo.saveReturn(orgId, { ...log, portal_status: 'submitted' });
  return { status: 'submitted' };
}

/** Offset liability: the user decides how ITC / cash pay each tax head; we pass it through */
export async function offsetGstr3bLiability(api, repo, orgId, { gstin, period, offset }) {
  const log = await repo.getReturn(orgId, 'GSTR3B', gstin, period);
  if (log?.portal_status !== 'submitted') throw new GstValidationError('NOT_READY', 'Submit GSTR-3B before offsetting liability');
  if (!offset || typeof offset !== 'object') throw new GstValidationError('OFFSET_REQUIRED', 'Offset details (pdcash / pditc) are required');
  const r = await api.offsetLiabilityGstr3b(period, offset);
  if (r.error_type) return { status: r.error_type, message: r.message };
  await repo.saveReturn(orgId, { ...log, portal_status: 'offset', offset });
  return { status: 'offset' };
}

export async function fileGstr3b(api, repo, orgId, { gstin, period, pan, evcOtp }) {
  const log = await repo.getReturn(orgId, 'GSTR3B', gstin, period);
  if (log?.portal_status !== 'offset') throw new GstValidationError('NOT_READY', 'Offset the liability before filing GSTR-3B');
  if (!pan || !evcOtp) throw new GstValidationError('EVC_REQUIRED', 'PAN and the EVC OTP are required to file');
  const summary = res(await api.getGstr3b(period));
  const r = await api.fileGstr3b(period, summary, pan, evcOtp);
  if (r.error_type) return { status: r.error_type, message: r.message };
  const ack = res(r).ack_num;
  // filing_status 'Filed' is what freezes ITC claim periods for this month
  await repo.saveReturn(orgId, { ...log, portal_status: 'filed', filing_status: 'Filed', ack_num: ack, filed_at: new Date() });
  return { status: 'filed', ack_num: ack };
}

// ---------------- queued 2A / 2B downloads and 2B regeneration ----------------

/** Portal answered "queued" with a token: fetch the prepared files and import them */
export async function completeQueuedReturn(api, repo, orgId, { gstin, type, period, token }) {
  const endpoint = type === '2B' ? 'returns/gstr2b' : 'returns/gstr2a';
  const data = await api.getFiles(endpoint, period, token);
  if (data.error_type) return { status: data.error_type };
  const json = type === '2B' ? (data.data ?? data) : { gstin, fp: period, ...data };
  return { status: 'imported', ...(await importReturn(repo, orgId, type, json, { gstin })) };
}

/** Ask the portal to regenerate 2B (after IMS actions), then poll gstr2bRegenerationStatus */
export async function regenerateGstr2b(api, { period }) {
  const r = await api.regenerateGstr2b(period);
  if (r.error_type) return { status: r.error_type, message: r.message };
  return { status: 'requested', transaction_id: res(r).int_tran_id ?? res(r).reference_id };
}
export async function gstr2bRegenerationStatus(api, { transactionId }) {
  const st = res(await api.gstr2bGenerationStatus(transactionId));
  return { status: { P: 'processed', PE: 'processed_with_errors', IP: 'in_progress', ER: 'error' }[st.sts ?? st.st] ?? (st.sts ?? st.st), details: st };
}

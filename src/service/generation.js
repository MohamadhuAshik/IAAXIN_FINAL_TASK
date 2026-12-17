/**
 * e-Invoice / e-Waybill generation shared by the API and the auto-retry job.
 * Port of utils/e_invoice.py generate_e_invoice + log, e_waybill.py generate_e_waybill, and
 * utils/__init__.py handle_server_errors / retry_e_invoice_e_waybill_generation: when the IRP or
 * e-Waybill system is down, a sales invoice is marked "Auto-Retry" and a job retries it every
 * 5 minutes (if enable_retry_einv_ewb_generation is on and not in sandbox).
 */
import { buildEInvoicePayload } from '../einvoice/payload.js';
import { EWaybillData } from '../ewaybill/payload.js';
import { GstApiError, GstServerError } from '../portal/client.js';
import { withDefaults } from '../settings.js';

export async function generateEInvoice({ repo, orgId, doc, settings, api, today }) {
  const result = await api.einvoice.generateIrn(buildEInvoicePayload(doc, settings, { today }));
  if (!result.Irn && result.error_code !== '2150') throw new GstApiError(result.error_message || 'IRN not returned', { api: 'e-Invoice', codes: result.error_code ? [result.error_code] : [], response: result });
  const irn = result.Irn ?? result.Desc?.Irn;
  const patch = { irn, einvoice_status: 'Generated', ...(result.EwbNo && { ewaybill: String(result.EwbNo), e_waybill_status: 'Generated' }), ...(result.distance && { transport: { ...(doc.transport || {}), distance: result.distance } }) };
  await repo.updateDocument(orgId, doc, patch);
  await repo.logEInvoice(orgId, {
    irn, reference_doctype: doc.doc_type, reference_name: doc.name, acknowledgement_number: result.AckNo ?? result.Desc?.AckNo,
    acknowledged_on: result.AckDt ?? result.Desc?.AckDt, signed_invoice: result.SignedInvoice, signed_qr_code: result.SignedQRCode,
    is_generated_in_sandbox_mode: Boolean(settings.sandbox_mode), duplicate: result.error_code === '2150',
  });
  if (result.EwbNo) await repo.logEWaybill(orgId, { e_waybill_number: String(result.EwbNo), e_waybill_date: result.EwbDt, valid_upto: result.EwbValidTill, reference_name: doc.name, with_irn: true });
  return { irn, ack_no: result.AckNo ?? result.Desc?.AckNo, signed_qr_code: result.SignedQRCode, ewaybill: result.EwbNo ?? null, duplicate: result.error_code === '2150' };
}

export async function generateEWaybill({ repo, orgId, doc, settings, api, today }) {
  const result = doc.irn
    ? await api.einvoice.generateEWaybill(new EWaybillData(doc, settings, { today }).getData({ withIrn: true }))
    : await api.ewaybill.generateEWaybill(new EWaybillData(doc, settings, { today }).getData());
  const no = result.ewayBillNo ?? result.EwbNo;
  // ignored portal codes (e.g. 604: already generated for this document number) come back without a number
  if (!no) throw new GstApiError(result.error_message || 'e-Waybill number not returned', { api: 'e-Waybill', codes: result.error_code ? [result.error_code] : [], response: result });
  await repo.updateDocument(orgId, doc, { ewaybill: String(no), e_waybill_status: 'Generated' });
  await repo.logEWaybill(orgId, { e_waybill_number: String(no), e_waybill_date: result.ewayBillDate ?? result.EwbDt, valid_upto: result.validUpto ?? result.EwbValidTill, reference_name: doc.name });
  return { ewaybill: String(no), valid_upto: result.validUpto ?? result.EwbValidTill ?? null, distance: result.distance ?? null };
}

/** handle_server_errors: mark Auto-Retry (or Failed) and flag the org's settings as pending */
export async function handleServerError({ repo, orgId, doc, settings, kind }) {
  const canRetry = doc.doc_type === 'sales_invoice' && settings.enable_retry_einv_ewb_generation && !settings.sandbox_mode;
  const field = kind === 'e-Invoice' ? 'einvoice_status' : 'e_waybill_status';
  await repo.updateDocument(orgId, doc, { [field]: canRetry ? 'Auto-Retry' : 'Failed' });
  if (canRetry) await repo.saveSettings(orgId, { is_retry_einv_ewb_generation_pending: true });
  return canRetry;
}

/** Run a generation; on portal downtime mark the document and rethrow with `autoRetry` set */
export async function generateWithRetry(kind, ctx) {
  try {
    return await (kind === 'e-Invoice' ? generateEInvoice(ctx) : generateEWaybill(ctx));
  } catch (e) {
    if (!(e instanceof GstServerError)) throw e;
    e.autoRetry = await handleServerError({ ...ctx, kind });
    e.message += e.autoRetry ? ` Your ${kind} generation will be automatically retried every 5 minutes.` : ' Please try again after some time.';
    throw e;
  }
}

/**
 * retry_e_invoice_e_waybill_generation for every org (schedule every 5 minutes).
 * @param {{repo, orgIds:string[], portalFor:(orgId, settings)=>Promise<{einvoice, ewaybill}>, now?:()=>Date}} o
 */
export async function retryPendingGenerations({ repo, orgIds, portalFor, now = () => new Date() }) {
  const out = [];
  for (const orgId of orgIds) {
    const settings = withDefaults(await repo.getSettings(orgId) || {});
    if (settings.sandbox_mode || !(settings.enable_retry_einv_ewb_generation && settings.is_retry_einv_ewb_generation_pending)) continue;
    await repo.saveSettings(orgId, { is_retry_einv_ewb_generation_pending: false });
    const api = await portalFor(orgId, settings);
    const docs = (await repo.listDocuments({ orgId, docType: 'sales_invoice' })).filter((d) => (d.docstatus ?? 1) === 1);
    for (const [kind, field] of [['e-Invoice', 'einvoice_status'], ['e-Waybill', 'e_waybill_status']]) {
      for (const d of docs.filter((x) => x[field] === 'Auto-Retry')) {
        const doc = await repo.getDocument(orgId, d.doc_type, d.name, d.fiscal_year); // fresh (an IRN may have just been set)
        try {
          const r = await generateWithRetry(kind, { repo, orgId, doc, settings, api, today: now() });
          out.push({ orgId, kind, name: d.name, status: 'Generated', ...r });
        } catch (e) {
          if (!(e instanceof GstServerError)) await repo.updateDocument(orgId, doc, { [field]: 'Failed', [`${field}_error`]: e.message });
          out.push({ orgId, kind, name: d.name, status: e instanceof GstServerError ? 'Auto-Retry' : 'Failed', error: e.message });
        }
      }
    }
  }
  return out;
}

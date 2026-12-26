/**
 * Filed-Returns History & Historical Return Access (Phase 3, Build Plan #19 / Gap #34).
 * Lists `gst_return_log` records with normalized status/export metadata and retrieves full stored return payloads.
 */
import { GstValidationError } from '../errors.js';
import { validateGstin } from '../gstin.js';
import { assertPeriod } from './calendar.js';
import { fiscalYear } from './repository.js';

export const RETURN_LOG_TYPES = ['GSTR1', 'GSTR1A', 'GSTR3B', 'GSTR2A', 'GSTR2B', 'IMS_UPLOAD', 'BOOKS_CHECK'];

/** Convert "MMYYYY" -> "YYYYMM" for chronological sorting; non-period IDs sort last. */
export function periodSortKey(period) {
  if (/^(0[1-9]|1[0-2])\d{4}$/.test(period || '')) {
    return `${period.slice(2)}${period.slice(0, 2)}`;
  }
  return `000000${String(period || '')}`;
}

export function normalizeReturnStatus(log = {}) {
  if (/^filed$/i.test(log.filing_status || '') || /^filed$/i.test(log.portal_status || '')) {
    return 'Filed';
  }
  if (log.filing_status === 'ready_to_file') return 'Ready to File';
  if (log.portal_status === 'offset') return 'Offset';
  if (
    log.portal_status === 'submitted'
    || log.upload_status === 'submitted'
    || log.status === 'submitted'
  ) {
    return 'Submitted';
  }
  if (log.upload_status === 'processed' || log.status === 'processed') return 'Processed';
  if (log.upload_status === 'processed_with_errors' || log.status === 'processed_with_errors') {
    return 'Processed with Errors';
  }
  if (log.portal_status === 'saved') return 'Saved on Portal';
  if (log.return_type === 'GSTR2A' || log.return_type === 'GSTR2B') return 'Imported';
  return 'Generated';
}

function availableExports(log) {
  if ((log.return_type === 'GSTR1' || log.return_type === 'GSTR1A') && log.books) {
    const out = ['gov', 'books'];
    if (log.reconcile) out.push('reconcile');
    return out;
  }
  if (log.return_type === 'GSTR2B' && log.raw) return ['gstr2b'];
  if (log.return_type === 'GSTR2A' && log.raw) return ['gstr2a'];
  return [];
}

function returnFiscalYear(log) {
  if (log.fiscal_year) return log.fiscal_year;
  if (/^(0[1-9]|1[0-2])\d{4}$/.test(log.period || '')) {
    return fiscalYear(`${log.period.slice(2)}-${log.period.slice(0, 2)}-01`);
  }
  return null;
}

export function summarizeReturnEntry(log) {
  return {
    return_type: log.return_type,
    gstin: log.gstin,
    period: log.period,
    fiscal_year: returnFiscalYear(log),
    filing_preference: log.filing_preference ?? null,
    status: normalizeReturnStatus(log),
    filing_status: log.filing_status ?? null,
    portal_status: log.portal_status ?? null,
    upload_status: log.upload_status ?? log.status ?? null,
    ack_num: log.ack_num ?? null,
    filed_at: log.filed_at ?? null,
    generated_at: log.generated_at ?? null,
    uploaded_at: log.uploaded_at ?? null,
    modified: log.modified ?? null,
    upload_reference: log.upload_reference ?? log.save_reference ?? log.reference_id ?? null,
    is_nil: Boolean(log.is_nil),
    has_json: Boolean(log.json),
    has_books: Boolean(log.books),
    has_raw: Boolean(log.raw),
    has_summary: Boolean(log.summary || log.filed_summary || log.portal_summary),
    has_reconcile: Boolean(log.reconcile),
    export_formats: availableExports(log),
  };
}

export async function listReturnHistory(repo, orgId, filters = {}) {
  const query = {};
  if (filters.gstin) query.gstin = validateGstin(filters.gstin, { label: 'GSTIN' });
  if (filters.return_type) {
    if (!RETURN_LOG_TYPES.includes(filters.return_type)) {
      throw new GstValidationError('RETURN_TYPE_INVALID', `return_type must be one of ${RETURN_LOG_TYPES.join(', ')}`, { field: 'return_type' });
    }
    query.return_type = filters.return_type;
  }
  if (filters.period) {
    query.period = assertPeriod(filters.period);
  }

  let items = (await repo.listReturns(orgId, query)).map(summarizeReturnEntry);

  if (filters.status) {
    const target = String(filters.status).trim().toLowerCase();
    items = items.filter((item) => item.status.toLowerCase() === target);
  }
  if (filters.fiscal_year) {
    items = items.filter((item) => item.fiscal_year === filters.fiscal_year);
  }

  items.sort((a, b) => {
    const pa = periodSortKey(a.period);
    const pb = periodSortKey(b.period);
    if (pa !== pb) return pb.localeCompare(pa);
    const ta = new Date(a.filed_at || a.modified || a.generated_at || 0).getTime();
    const tb = new Date(b.filed_at || b.modified || b.generated_at || 0).getTime();
    if (ta !== tb) return tb - ta;
    return String(a.gstin).localeCompare(String(b.gstin)) || String(a.return_type).localeCompare(String(b.return_type));
  });

  const summary = {
    total: items.length,
    filed: items.filter((i) => i.status === 'Filed').length,
    in_progress: items.filter((i) => ['Ready to File', 'Submitted', 'Offset', 'Saved on Portal', 'Generated', 'Processed', 'Processed with Errors'].includes(i.status)).length,
    imported_2ab: items.filter((i) => i.return_type === 'GSTR2A' || i.return_type === 'GSTR2B').length,
    gstr1: items.filter((i) => i.return_type === 'GSTR1').length,
    gstr1a: items.filter((i) => i.return_type === 'GSTR1A').length,
    gstr3b: items.filter((i) => i.return_type === 'GSTR3B').length,
  };

  return { summary, items };
}

export async function getReturnHistoryDetail(repo, orgId, { returnType, gstin, period }) {
  if (!RETURN_LOG_TYPES.includes(returnType)) {
    throw new GstValidationError('RETURN_TYPE_INVALID', `return_type must be one of ${RETURN_LOG_TYPES.join(', ')}`, { field: 'return_type' });
  }
  const cleanGstin = validateGstin(gstin, { label: 'GSTIN' });
  if (returnType !== 'IMS_UPLOAD') assertPeriod(period);

  const log = await repo.getReturn(orgId, returnType, cleanGstin, String(period));
  if (!log) {
    throw new GstValidationError('NOT_FOUND', `Return record for ${returnType} ${cleanGstin} (${period}) not found`);
  }

  return {
    ...summarizeReturnEntry(log),
    data: log,
  };
}

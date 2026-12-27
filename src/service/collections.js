/**
 * MongoDB collections GST core writes, with validators that match what the code stores.
 * (The earlier schemas/ folder was generated from upstream's Frappe doctypes and required fields
 * this service never writes, e.g. `name` on inward supplies; it has been retired to tools/.)
 *
 * Validators are deliberately narrow: they pin the keys every query relies on (tenant, identity,
 * period) and their types, and leave the rest of the document open (validationLevel "moderate").
 */
import { MongoRepository } from './repository.js';

const str = { bsonType: 'string' };
const strOrNull = { bsonType: ['string', 'null'] };
const tenant = { bsonType: ['string', 'objectId'] };
const date = { bsonType: 'date' };
const ISO_DATE = '^\\d{4}-\\d{2}-\\d{2}$';
const DOC_TYPES = ['sales_invoice', 'purchase_invoice', 'delivery_note', 'purchase_receipt', 'bill_of_entry', 'isd_recipient_invoice', 'itc_journal'];

export const COLLECTIONS = {
  gst_transactions: {
    required: ['org_id', 'doc_type', 'name', 'posting_date', 'fiscal_year', 'company_gstin'],
    properties: {
      org_id: tenant, doc_type: { enum: DOC_TYPES }, name: str, posting_date: { bsonType: 'string', pattern: ISO_DATE },
      fiscal_year: { bsonType: 'string', pattern: '^\\d{4}-\\d{2}$' }, company_gstin: { bsonType: 'string', minLength: 15, maxLength: 15 },
      docstatus: { enum: [0, 1, 2] }, irn: strOrNull, ewaybill: strOrNull, items: { bsonType: 'array' },
      itc_claim_period: strOrNull, reconciliation_status: strOrNull,
    },
  },
  gst_inward_supply: {
    required: ['org_id', 'company_gstin', 'classification'],
    properties: {
      org_id: tenant, company_gstin: str, classification: str, supplier_gstin: strOrNull, bill_no: strOrNull, bill_date: strOrNull,
      doc_type: strOrNull, match_status: strOrNull, link_doctype: strOrNull, link_name: strOrNull, return_period_2b: strOrNull,
    },
  },
  gst_settings: { required: ['org_id'], properties: { org_id: tenant } },
  gst_e_invoice_log: { required: ['org_id', 'irn'], properties: { org_id: tenant, irn: str } },
  gst_e_waybill_log: { required: ['org_id', 'e_waybill_number'], properties: { org_id: tenant, e_waybill_number: str } },
  gst_return_log: {
    required: ['org_id', 'return_type', 'gstin', 'period'],
    // period is MMYYYY for returns; IMS upload logs use the portal's transaction id
    properties: { org_id: tenant, return_type: str, gstin: str, period: str },
  },
  gst_api_log: { required: ['created_at'], properties: { created_at: date } },
  gst_gstin: { required: ['gstin'], properties: { gstin: { bsonType: 'string', minLength: 15, maxLength: 15 } } },
  gst_gstin_registry: {
    required: ['org_id', 'gstin'],
    properties: {
      org_id: tenant,
      gstin: { bsonType: 'string', minLength: 15, maxLength: 15 },
      pan: strOrNull,
      state_number: strOrNull,
      state: strOrNull,
      legal_name: strOrNull,
      trade_name: strOrNull,
      branch_name: strOrNull,
      registration_type: strOrNull,
      filing_frequency: { enum: ['Monthly', 'Quarterly'] },
      e_invoice_applicable: { bsonType: 'bool' },
      is_active: { bsonType: 'bool' },
      addresses: { bsonType: 'array' },
      contacts: { bsonType: 'array' },
      signatories: { bsonType: 'array' },
      settings: { bsonType: 'object' },
    },
  },
  gst_calendar: {
    required: ['org_id', 'gstin', 'return_type', 'period', 'due_date'],
    properties: {
      org_id: tenant,
      gstin: { bsonType: 'string', minLength: 15, maxLength: 15 },
      return_type: { enum: ['GSTR1', 'IFF', 'GSTR3B', 'GSTR2B', 'GSTR6', 'CMP08', 'GSTR4', 'GSTR9'] },
      period: { bsonType: 'string', pattern: '^\\d{6}$' },
      due_date: { bsonType: 'string', pattern: ISO_DATE },
      statutory_due_date: { bsonType: 'string', pattern: ISO_DATE },
      extended_due_date: strOrNull,
      extension_reason: strOrNull,
      filing_frequency: { enum: ['Monthly', 'Quarterly'] },
      status: { enum: ['Pending', 'Filed', 'Overdue', 'Not Applicable'] },
      filed_on: strOrNull,
      ack_num: strOrNull,
    },
  },
  gst_notices: {
    required: ['org_id', 'notice_id', 'gstin', 'notice_type', 'due_date', 'status'],
    properties: {
      org_id: tenant,
      notice_id: str,
      gstin: { bsonType: 'string', minLength: 15, maxLength: 15 },
      legal_name: strOrNull,
      notice_type: { enum: ['ASMT-10', 'ASMT-14', 'DRC-01', 'DRC-01A', 'DRC-01B', 'DRC-01C', 'SCN', 'GSTR-3A', 'REG-03', 'REG-17', 'REG-18', 'RFD-08', 'RFD-09', 'ADT-01', 'ADT-03', 'Other'] },
      reference_no: strOrNull,
      return_type: strOrNull,
      act: strOrNull,
      section: strOrNull,
      tax_period: strOrNull,
      issue_date: strOrNull,
      due_date: { bsonType: 'string', pattern: ISO_DATE },
      tax_amount: { bsonType: ['int', 'long', 'double', 'decimal'] },
      interest_amount: { bsonType: ['int', 'long', 'double', 'decimal'] },
      penalty_amount: { bsonType: ['int', 'long', 'double', 'decimal'] },
      demand_amount: { bsonType: ['int', 'long', 'double', 'decimal'] },
      owner: strOrNull,
      status: { enum: ['Open', 'In Progress', 'Replied', 'Closed', 'Appealed'] },
      summary: strOrNull,
      reason: strOrNull,
      required_action: strOrNull,
      notes: strOrNull,
      reply_date: strOrNull,
      reply_ack_num: strOrNull,
      attachments: { bsonType: 'array' },
    },
  },
  notifications: {
    required: ['org_id', 'notification_id', 'category', 'severity', 'title', 'message', 'is_read'],
    properties: {
      org_id: tenant,
      notification_id: str,
      dedup_key: strOrNull,
      category: { enum: ['calendar_due', 'notice_due', 'books_mismatch', 'einvoice_failed', 'ewb_expiring', 'month_end', 'general'] },
      severity: { enum: ['info', 'warning', 'critical'] },
      title: str,
      message: str,
      gstin: strOrNull,
      entity_type: strOrNull,
      entity_id: strOrNull,
      due_date: strOrNull,
      channel: { enum: ['in_app', 'email'] },
      is_read: { bsonType: 'bool' },
      read_at: { bsonType: ['date', 'null'] },
      created_at: date,
    },
  },
  gst_hsn_code: { required: ['hsn_code'], properties: { hsn_code: str, description: strOrNull } },
  gst_approvals: {
    required: ['org_id', 'gstin', 'period', 'status'],
    properties: {
      org_id: tenant,
      gstin: { bsonType: 'string', minLength: 15, maxLength: 15 },
      period: { bsonType: 'string', pattern: '^\\d{6}$' },
      workflow_id: strOrNull,
      step: str,
      status: { enum: ['Running', 'Pending', 'Approved', 'Rejected', 'OtpRequired', 'EvcRequired', 'Completed', 'Failed'] },
      requested_by: strOrNull,
      approver: strOrNull,
      decision_comment: strOrNull,
      decided_at: strOrNull,
      started_at: strOrNull,
      completed_at: strOrNull,
      gstr1_ack_num: strOrNull,
      gstr3b_ack_num: strOrNull,
      creation: date,
      modified: date,
    },
  },
  gst_challans: {
    required: ['org_id', 'challan_id', 'gstin', 'cpin', 'status'],
    properties: {
      org_id: tenant,
      challan_id: str,
      gstin: { bsonType: 'string', minLength: 15, maxLength: 15 },
      period: strOrNull,
      cpin: str,
      cin: strOrNull,
      reason: { enum: ['Monthly Payment', 'On Demand', 'QRMP', 'Notice / SCN', 'Other'] },
      payment_mode: { enum: ['E-Payment', 'NEFT / RTGS', 'Over the Counter'] },
      bank_name: strOrNull,
      bank_ref_no: strOrNull,
      cpin_date: { bsonType: 'string', pattern: ISO_DATE },
      cpin_expiry_date: { bsonType: 'string', pattern: ISO_DATE },
      paid_on: strOrNull,
      status: { enum: ['Generated', 'Paid', 'Expired', 'Cancelled'] },
      total_amount: { bsonType: ['int', 'long', 'double', 'decimal'] },
      creation: date,
      modified: date,
    },
  },
  gst_bulk_jobs: {
    required: ['org_id', 'job_id', 'kind', 'status'],
    properties: {
      org_id: tenant,
      job_id: str,
      kind: { enum: ['e-Invoice', 'e-Waybill'] },
      status: { enum: ['Queued', 'Running', 'Completed', 'Completed with Errors'] },
      execution_mode: strOrNull,
      workflow_id: strOrNull,
      items: { bsonType: 'array' },
      created_at: date,
      creation: date,
      modified: date,
    },
  },
  gst_transporters: {
    required: ['org_id', 'transporter_id'],
    properties: {
      org_id: tenant,
      transporter_id: { bsonType: 'string', minLength: 15, maxLength: 15 },
      transporter_name: strOrNull,
      legal_name: strOrNull,
      trade_name: strOrNull,
      state: strOrNull,
      state_number: strOrNull,
      address: strOrNull,
      phone: strOrNull,
      default_mode: strOrNull,
      default_vehicle_no: strOrNull,
      is_active: { bsonType: 'bool' },
      portal_status: strOrNull,
      portal_synced_at: { bsonType: ['date', 'string', 'null'] },
      creation: date,
      modified: date,
    },
  },
  gst_vendor_followups: {
    required: ['org_id', 'company_gstin', 'supplier_gstin', 'status'],
    properties: {
      org_id: tenant,
      company_gstin: { bsonType: 'string', minLength: 15, maxLength: 15 },
      supplier_gstin: str,
      supplier_name: strOrNull,
      email: strOrNull,
      status: { enum: ['Open', 'Follow-up Sent', 'Promise to File', 'Resolved'] },
      notes: strOrNull,
      next_followup_date: strOrNull,
      last_followed_up_at: { bsonType: ['date', 'string', 'null'] },
      auto_closed_at: { bsonType: ['date', 'string', 'null'] },
      creation: date,
      modified: date,
    },
  },
  users: {
    required: ['email', 'org_id'],
    properties: {
      email: str,
      name: strOrNull,
      password: strOrNull,
      password_hash: strOrNull,
      org_id: tenant,
      role: strOrNull,
      is_active: { bsonType: 'bool' },
      creation: date,
      modified: date,
    },
  },
};

export const validatorFor = (name) => ({ $jsonSchema: { bsonType: 'object', ...COLLECTIONS[name] } });

/**
 * Create or update every collection (validator via collMod) and its indexes. Idempotent.
 * @param {import('mongodb').Db} db
 */
export async function ensureCollections(db, { log = () => {} } = {}) {
  const existing = new Set((await db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name));
  for (const name of Object.keys(COLLECTIONS)) {
    const opts = { validator: validatorFor(name), validationLevel: 'moderate', validationAction: 'error' };
    if (existing.has(name)) await db.command({ collMod: name, ...opts });
    else await db.createCollection(name, opts);
    log(`${existing.has(name) ? 'updated' : 'created'} ${name}`);
  }
  await new MongoRepository(db).ensureIndexes();
  await db.collection('gst_hsn_code').createIndexes([{ key: { hsn_code: 1 }, unique: true, name: 'hsn_unique' }, { key: { hsn_len: 1, hsn_code: 1 }, name: 'by_len' }]);
}

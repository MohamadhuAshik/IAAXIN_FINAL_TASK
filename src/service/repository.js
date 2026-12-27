/**
 * Storage for GST core. Two implementations with the same async interface:
 *  - MongoRepository: production, on `ndedb` (collections from schemas/ plus gst_transactions)
 *  - MemoryRepository: tests / local dev
 *
 * gst_transactions holds every computed GST document; GSTR-1/3B are built from it, not from
 * the NDE Books ledger (see risk R9: reconcile totals nightly).
 */
import { filtersToMongo } from '../gstr2/importer.js';
import { ObjectId } from 'mongodb';
import { randomUUID } from 'node:crypto';

/** Keys come from API callers too: an invalid id is "not found", never a driver crash */
const toId = (k) => (ObjectId.isValid(String(k)) && String(k).length === 24 ? new ObjectId(String(k)) : null);

export const fiscalYear = (iso) => { const [y, m] = iso.split('-').map(Number); return m >= 4 ? `${y}-${String(y + 1).slice(2)}` : `${y - 1}-${String(y).slice(2)}`; };
const docKey = (orgId, d) => ({ org_id: orgId, doc_type: d.doc_type, name: d.name, fiscal_year: fiscalYear(d.posting_date) });

export class MongoRepository {
  /** @param {import('mongodb').Db} db */
  constructor(db) {
    this.db = db;
    this.tx = db.collection('gst_transactions');
    this.settings = db.collection('gst_settings');
    this.einv = db.collection('gst_e_invoice_log');
    this.ewb = db.collection('gst_e_waybill_log');
    this.returns = db.collection('gst_return_log');
    this.apiLog = db.collection('gst_api_log');
    this.gstin = db.collection('gst_gstin');
    this.gstinRegistry = db.collection('gst_gstin_registry');
    // this.gstHsnCode = db.collection('gst_hsn_code');
    this.calendar = db.collection('gst_calendar');
    this.notices = db.collection('gst_notices');
    this.notifications = db.collection('notifications');
    this.approvals = db.collection('gst_approvals');
    this.challans = db.collection('gst_challans');
    this.bulkJobs = db.collection('gst_bulk_jobs');
    this.transporters = db.collection('gst_transporters');
    this.vendorFollowups = db.collection('gst_vendor_followups');
    this.users = db.collection('users');
    this.inward = db.collection('gst_inward_supply');
  }

  /** Create indexes. Idempotent; call at boot or from scripts/ensure-collections.js */
  async ensureIndexes() {
    await this.tx.createIndexes([
      { key: { org_id: 1, doc_type: 1, name: 1, fiscal_year: 1 }, unique: true, name: 'doc_unique' },
      { key: { org_id: 1, company_gstin: 1, posting_date: 1 }, name: 'period' },
      { key: { org_id: 1, irn: 1 }, unique: true, partialFilterExpression: { irn: { $type: 'string' } }, name: 'irn_unique' },
    ]);
    await this.settings.createIndex({ org_id: 1 }, { unique: true });
    await this.einv.createIndex({ org_id: 1, irn: 1 });
    await this.ewb.createIndex({ org_id: 1, e_waybill_number: 1 });
    await this.returns.createIndex({ org_id: 1, return_type: 1, gstin: 1, period: 1 }, { unique: true });
    await this.apiLog.createIndex({ created_at: 1 }, { expireAfterSeconds: 60 * 60 * 24 * 180 }); // keep 180 days
    await this.gstin.createIndex({ gstin: 1 }, { unique: true });
    await this.gstinRegistry.createIndex({ org_id: 1, gstin: 1 }, { unique: true, name: 'org_gstin_unique' });
    await this.calendar.createIndexes([
      { key: { org_id: 1, gstin: 1, return_type: 1, period: 1 }, unique: true, name: 'calendar_unique' },
      { key: { org_id: 1, due_date: 1 }, name: 'calendar_due' },
    ]);
    await this.notices.createIndexes([
      { key: { org_id: 1, notice_id: 1 }, unique: true, name: 'notice_unique' },
      { key: { org_id: 1, gstin: 1, due_date: 1 }, name: 'notice_gstin_due' },
    ]);
    await this.notifications.createIndexes([
      { key: { org_id: 1, notification_id: 1 }, unique: true, name: 'notif_unique' },
      { key: { org_id: 1, dedup_key: 1 }, unique: true, partialFilterExpression: { dedup_key: { $type: 'string' } }, name: 'notif_dedup_unique' },
      { key: { org_id: 1, is_read: 1, created_at: -1 }, name: 'notif_unread' },
    ]);
    await this.approvals.createIndexes([
      { key: { org_id: 1, gstin: 1, period: 1 }, unique: true, name: 'approval_unique' },
      { key: { org_id: 1, status: 1, modified: -1 }, name: 'approval_status' },
    ]);
    await this.challans.createIndexes([
      { key: { org_id: 1, challan_id: 1 }, unique: true, name: 'challan_unique' },
      { key: { org_id: 1, cpin: 1 }, unique: true, name: 'challan_cpin_unique' },
      { key: { org_id: 1, gstin: 1, period: 1, status: 1 }, name: 'challan_gstin_period' },
    ]);
    await this.bulkJobs.createIndexes([
      { key: { org_id: 1, job_id: 1 }, unique: true, name: 'bulk_job_unique' },
      { key: { org_id: 1, created_at: -1 }, name: 'bulk_job_recent' },
    ]);
    await this.transporters.createIndexes([
      { key: { org_id: 1, transporter_id: 1 }, unique: true, name: 'transporter_unique' },
      { key: { org_id: 1, is_active: 1, transporter_name: 1 }, name: 'transporter_active' },
    ]);
    await this.vendorFollowups.createIndex({ org_id: 1, company_gstin: 1, supplier_gstin: 1 }, { unique: true, name: 'vendor_followup_unique' });
    await this.users.createIndex({ email: 1 }, { unique: true, name: 'user_email_unique' });
    await this.inward.createIndexes([
      { key: { org_id: 1, company_gstin: 1, supplier_gstin: 1, bill_no: 1, classification: 1 }, name: 'identity' },
      { key: { org_id: 1, company_gstin: 1, classification: 1, return_period_2b: 1 }, name: 'by_2b_period' },
      { key: { org_id: 1, company_gstin: 1, classification: 1, sup_return_period: 1 }, name: 'by_sup_period' },
    ]);
  }

  // ---- GST Inward Supply (2A/2B) ----
  async findInwardSupply(orgId, filters) {
    const { _key: notKey, ...rest } = filters;
    const q = { org_id: orgId, ...filtersToMongo(rest), ...(notKey && notKey[0] === '!=' && toId(notKey[1]) && { _id: { $ne: toId(notKey[1]) } }) };
    const d = await this.inward.findOne(q);
    return d && { ...d, _key: String(d._id) };
  }
  newInwardSupplyKey() { return String(new ObjectId()); }
  async saveInwardSupply(orgId, row, key) {
    const { _id, _key, creation, modified, ...data } = row;
    const k = key || this.newInwardSupplyKey();
    await this.inward.updateOne({ _id: toId(k), org_id: orgId },
      { $set: { ...data, org_id: orgId, modified: new Date() }, $setOnInsert: { creation: new Date() } }, { upsert: true });
    return k;
  }
  async getInwardSupply(orgId, key) {
    const id = toId(key);
    if (!id) return null;
    const d = await this.inward.findOne({ org_id: orgId, _id: id });
    return d && { ...d, _key: String(d._id) };
  }
  async listInwardSupplyKeys(orgId, query) {
    return (await this.inward.find({ org_id: orgId, ...query }, { projection: { _id: 1 } }).toArray()).map((d) => String(d._id));
  }
  async updateInwardSupplies(orgId, keys, patch) {
    await this.inward.updateMany({ org_id: orgId, _id: { $in: keys.map(toId).filter(Boolean) } }, { $set: { ...patch, modified: new Date() } });
  }
  async deleteInwardSupply(orgId, key) { const id = toId(key); if (id) await this.inward.deleteOne({ org_id: orgId, _id: id }); }
  async listInwardSupplies(orgId, query = {}) {
    return (await this.inward.find({ org_id: orgId, ...query }).sort({ _id: 1 }).toArray()).map((d) => ({ ...d, _key: String(d._id) }));
  }

  async getSettings(orgId) { return this.settings.findOne({ org_id: orgId }, { projection: { _id: 0 } }); }
  async saveSettings(orgId, s) { await this.settings.updateOne({ org_id: orgId }, { $set: { ...s, org_id: orgId, modified: new Date() } }, { upsert: true }); }

  /** Upsert; keeps generation results (irn, ewaybill) if the caller resends the document */
  async saveDocument(orgId, d) {
    const key = docKey(orgId, d);
    const { _id, irn, ewaybill, einvoice_status, creation, modified, ...rest } = d;
    await this.tx.updateOne(key, { $set: { ...rest, ...key, modified: new Date() }, $setOnInsert: { creation: new Date() } }, { upsert: true });
    return this.getDocument(orgId, d.doc_type, d.name, key.fiscal_year);
  }

  async getDocument(orgId, docType, name, fy) {
    const q = { org_id: orgId, doc_type: docType, name, ...(fy && { fiscal_year: fy }) };
    return this.tx.findOne(q, { sort: { posting_date: -1 }, projection: { _id: 0 } });
  }

  async updateDocument(orgId, d, patch) { await this.tx.updateOne(docKey(orgId, d), { $set: { ...patch, modified: new Date() } }); }

  async listDocuments({ orgId, companyGstin, fromDate, toDate, docType }) {
    const q = { org_id: orgId, ...(companyGstin && { company_gstin: companyGstin }), ...(docType && { doc_type: docType }) };
    if (fromDate || toDate) q.posting_date = { ...(fromDate && { $gte: fromDate }), ...(toDate && { $lte: toDate }) };
    return this.tx.find(q, { projection: { _id: 0 } }).toArray();
  }

  async logEInvoice(orgId, entry) { await this.einv.updateOne({ org_id: orgId, irn: entry.irn }, { $set: { ...entry, org_id: orgId, modified: new Date() } }, { upsert: true }); }
  async getEInvoice(orgId, irn) { return this.einv.findOne({ org_id: orgId, irn }, { projection: { _id: 0 } }); }
  async logEWaybill(orgId, entry) { await this.ewb.updateOne({ org_id: orgId, e_waybill_number: entry.e_waybill_number }, { $set: { ...entry, org_id: orgId, modified: new Date() } }, { upsert: true }); }
  async listEWaybills(orgId, query = {}) { return this.ewb.find({ org_id: orgId, ...query }, { projection: { _id: 0 } }).toArray(); }
  async saveReturn(orgId, r) { await this.returns.updateOne({ org_id: orgId, return_type: r.return_type, gstin: r.gstin, period: r.period }, { $set: { ...r, org_id: orgId, modified: new Date() } }, { upsert: true }); }
  async listReturns(orgId, query = {}) { return this.returns.find({ org_id: orgId, ...query }, { projection: { _id: 0 } }).toArray(); }
  async getReturn(orgId, returnType, gstin, period) { return this.returns.findOne({ org_id: orgId, return_type: returnType, gstin, period }, { projection: { _id: 0 } }); }
  async logApi(entry) { await this.apiLog.insertOne({ ...entry, created_at: new Date() }); }
  async listApiLogs(orgId, query = {}, limit = 200) {
    return this.apiLog.find({ orgId, ...query }, { projection: { _id: 0 } }).sort({ created_at: -1 }).limit(limit).toArray();
  }
  async getGstin(gstin) { return this.gstin.findOne({ gstin }, { projection: { _id: 0 } }); }
  async saveGstin(info) { await this.gstin.updateOne({ gstin: info.gstin }, { $set: { ...info, modified: new Date() } }, { upsert: true }); }
  async getGstinRegistration(orgId, gstin) { return this.gstinRegistry.findOne({ org_id: orgId, gstin }, { projection: { _id: 0 } }); }
  async listGstinRegistrations(orgId, query = {}) {
    return this.gstinRegistry.find({ org_id: orgId, ...query }, { projection: { _id: 0 } }).sort({ gstin: 1 }).toArray();
  }
  async saveGstinRegistration(orgId, entry) {
    const { _id, creation, modified, ...data } = entry;
    await this.gstinRegistry.updateOne(
      { org_id: orgId, gstin: data.gstin },
      { $set: { ...data, org_id: orgId, modified: new Date() }, $setOnInsert: { creation: new Date() } },
      { upsert: true },
    );
    return this.getGstinRegistration(orgId, data.gstin);
  }
  async deleteGstinRegistration(orgId, gstin) {
    const r = await this.gstinRegistry.deleteOne({ org_id: orgId, gstin });
    return { deleted: r.deletedCount > 0 };
  }

  // ---- GST Compliance Calendar ----
  async getCalendarEntry(orgId, gstin, returnType, period) {
    return this.calendar.findOne({ org_id: orgId, gstin, return_type: returnType, period }, { projection: { _id: 0 } });
  }
  async listCalendarEntries(orgId, query = {}) {
    return this.calendar.find({ org_id: orgId, ...query }, { projection: { _id: 0 } }).sort({ due_date: 1, gstin: 1 }).toArray();
  }
  async saveCalendarEntry(orgId, entry) {
    const { _id, creation, modified, ...data } = entry;
    await this.calendar.updateOne(
      { org_id: orgId, gstin: data.gstin, return_type: data.return_type, period: data.period },
      { $set: { ...data, org_id: orgId, modified: new Date() }, $setOnInsert: { creation: new Date() } },
      { upsert: true },
    );
    return this.getCalendarEntry(orgId, data.gstin, data.return_type, data.period);
  }
  async deleteCalendarEntry(orgId, gstin, returnType, period) {
    const r = await this.calendar.deleteOne({ org_id: orgId, gstin, return_type: returnType, period });
    return { deleted: r.deletedCount > 0 };
  }

  // ---- GST Notices Register ----
  async getNotice(orgId, noticeId) {
    return this.notices.findOne({ org_id: orgId, notice_id: noticeId }, { projection: { _id: 0 } });
  }
  async listNotices(orgId, query = {}) {
    return this.notices.find({ org_id: orgId, ...query }, { projection: { _id: 0 } }).sort({ due_date: 1, notice_id: 1 }).toArray();
  }
  async saveNotice(orgId, notice) {
    const { _id, creation, modified, ...data } = notice;
    const noticeId = data.notice_id || randomUUID();
    await this.notices.updateOne(
      { org_id: orgId, notice_id: noticeId },
      { $set: { ...data, org_id: orgId, notice_id: noticeId, modified: new Date() }, $setOnInsert: { creation: new Date() } },
      { upsert: true },
    );
    return this.getNotice(orgId, noticeId);
  }
  async deleteNotice(orgId, noticeId) {
    const r = await this.notices.deleteOne({ org_id: orgId, notice_id: noticeId });
    return { deleted: r.deletedCount > 0 };
  }

  // ---- Notifications / Alerts ----
  async getNotification(orgId, notificationId) {
    return this.notifications.findOne({ org_id: orgId, notification_id: notificationId }, { projection: { _id: 0 } });
  }
  async listNotifications(orgId, query = {}) {
    return this.notifications.find({ org_id: orgId, ...query }, { projection: { _id: 0 } }).sort({ created_at: -1, notification_id: -1 }).toArray();
  }
  async saveNotification(orgId, notif) {
    const { _id, creation, modified, notification_id, is_read, read_at, created_at, dedup_key, ...data } = notif;
    const now = new Date();
    const id = notification_id || randomUUID();
    const filter = dedup_key ? { org_id: orgId, dedup_key } : { org_id: orgId, notification_id: id };
    const setFields = { ...data, org_id: orgId, modified: now };
    if (dedup_key) setFields.dedup_key = dedup_key;
    await this.notifications.updateOne(
      filter,
      {
        $set: setFields,
        $setOnInsert: {
          notification_id: id,
          is_read: Boolean(is_read),
          read_at: read_at ?? null,
          created_at: created_at instanceof Date ? created_at : now,
          creation: now,
        },
      },
      { upsert: true },
    );
    return dedup_key
      ? this.notifications.findOne({ org_id: orgId, dedup_key }, { projection: { _id: 0 } })
      : this.getNotification(orgId, id);
  }
  async markNotificationRead(orgId, notificationId, read = true) {
    const r = await this.notifications.updateOne(
      { org_id: orgId, notification_id: notificationId },
      { $set: { is_read: Boolean(read), read_at: read ? new Date() : null, modified: new Date() } },
    );
    if (!r.matchedCount) return null;
    return this.getNotification(orgId, notificationId);
  }
  async markAllNotificationsRead(orgId, query = {}) {
    const r = await this.notifications.updateMany(
      { org_id: orgId, ...query, is_read: false },
      { $set: { is_read: true, read_at: new Date(), modified: new Date() } },
    );
    return { updated: r.modifiedCount ?? 0 };
  }

  // ---- Month-End Approvals ----
  async getApproval(orgId, gstin, period) {
    return this.approvals.findOne({ org_id: orgId, gstin, period }, { projection: { _id: 0 } });
  }
  async listApprovals(orgId, query = {}) {
    return this.approvals.find({ org_id: orgId, ...query }, { projection: { _id: 0 } }).sort({ modified: -1, period: -1 }).toArray();
  }
  async saveApproval(orgId, entry) {
    const { _id, creation, modified, ...data } = entry;
    await this.approvals.updateOne(
      { org_id: orgId, gstin: data.gstin, period: data.period },
      { $set: { ...data, org_id: orgId, modified: new Date() }, $setOnInsert: { creation: new Date() } },
      { upsert: true },
    );
    return this.getApproval(orgId, data.gstin, data.period);
  }
  async deleteApproval(orgId, gstin, period) {
    const r = await this.approvals.deleteOne({ org_id: orgId, gstin, period });
    return { deleted: r.deletedCount > 0 };
  }

  // ---- GST PMT-06 Challans ----
  async getChallan(orgId, challanId) {
    return this.challans.findOne({ org_id: orgId, challan_id: challanId }, { projection: { _id: 0 } });
  }
  async listChallans(orgId, query = {}) {
    return this.challans.find({ org_id: orgId, ...query }, { projection: { _id: 0 } }).sort({ cpin_date: -1, challan_id: -1 }).toArray();
  }
  async saveChallan(orgId, challan) {
    const { _id, creation, modified, ...data } = challan;
    const challanId = data.challan_id || randomUUID();
    await this.challans.updateOne(
      { org_id: orgId, challan_id: challanId },
      { $set: { ...data, org_id: orgId, challan_id: challanId, modified: new Date() }, $setOnInsert: { creation: new Date() } },
      { upsert: true },
    );
    return this.getChallan(orgId, challanId);
  }
  async deleteChallan(orgId, challanId) {
    const r = await this.challans.deleteOne({ org_id: orgId, challan_id: challanId });
    return { deleted: r.deletedCount > 0 };
  }

  // ---- Bulk e-Invoice / e-Waybill Jobs ----
  async getBulkJob(orgId, jobId) {
    return this.bulkJobs.findOne({ org_id: orgId, job_id: jobId }, { projection: { _id: 0 } });
  }
  async listBulkJobs(orgId, query = {}) {
    return this.bulkJobs.find({ org_id: orgId, ...query }, { projection: { _id: 0 } }).sort({ created_at: -1, job_id: -1 }).limit(50).toArray();
  }
  async saveBulkJob(orgId, job) {
    const { _id, creation, modified, created_at: createdAt, ...data } = job;
    const jobId = data.job_id || randomUUID();
    const now = new Date();
    await this.bulkJobs.updateOne(
      { org_id: orgId, job_id: jobId },
      { $set: { ...data, org_id: orgId, job_id: jobId, modified: now }, $setOnInsert: { creation: now, created_at: createdAt || now } },
      { upsert: true },
    );
    return this.getBulkJob(orgId, jobId);
  }

  // ---- Transporters Master ----
  async getTransporter(orgId, transporterId) {
    return this.transporters.findOne({ org_id: orgId, transporter_id: transporterId }, { projection: { _id: 0 } });
  }
  async listTransporters(orgId, query = {}) {
    return this.transporters.find({ org_id: orgId, ...query }, { projection: { _id: 0 } }).sort({ transporter_name: 1, transporter_id: 1 }).toArray();
  }
  async saveTransporter(orgId, entry) {
    const { _id, creation, modified, ...data } = entry;
    const now = new Date();
    await this.transporters.updateOne(
      { org_id: orgId, transporter_id: data.transporter_id },
      { $set: { ...data, org_id: orgId, modified: now }, $setOnInsert: { creation: now } },
      { upsert: true },
    );
    return this.getTransporter(orgId, data.transporter_id);
  }
  async deleteTransporter(orgId, transporterId) {
    const r = await this.transporters.deleteOne({ org_id: orgId, transporter_id: transporterId });
    return { deleted: r.deletedCount > 0 };
  }

  // ---- Vendor ITC Follow-ups ----
  async getVendorFollowup(orgId, companyGstin, supplierGstin) {
    return this.vendorFollowups.findOne({ org_id: orgId, company_gstin: companyGstin, supplier_gstin: supplierGstin }, { projection: { _id: 0 } });
  }
  async listVendorFollowups(orgId, query = {}) {
    return this.vendorFollowups.find({ org_id: orgId, ...query }, { projection: { _id: 0 } }).sort({ supplier_gstin: 1 }).toArray();
  }
  async saveVendorFollowup(orgId, entry) {
    const { _id, creation, modified, ...data } = entry;
    const now = new Date();
    await this.vendorFollowups.updateOne(
      { org_id: orgId, company_gstin: data.company_gstin, supplier_gstin: data.supplier_gstin },
      { $set: { ...data, org_id: orgId, modified: now }, $setOnInsert: { creation: now } },
      { upsert: true },
    );
    return this.getVendorFollowup(orgId, data.company_gstin, data.supplier_gstin);
  }

  // ---- Users (Demo JWT Auth) ----
  async countUsers() {
    return this.users.countDocuments({});
  }
  async getUserByEmail(email) {
    const clean = String(email || '').trim().toLowerCase();
    if (!clean) return null;
    return this.users.findOne({ email: clean }, { projection: { _id: 0 } });
  }
  async saveUser(entry) {
    const { _id, creation, modified, ...data } = entry;
    const email = String(data.email || '').trim().toLowerCase();
    const now = new Date();
    await this.users.updateOne(
      { email },
      { $set: { ...data, email, modified: now }, $setOnInsert: { creation: now } },
      { upsert: true },
    );
    return this.getUserByEmail(email);
  }
}

/** Same interface, in memory. */
export class MemoryRepository {
  // constructor() { this.s = { settings: new Map(), tx: new Map(), einv: [], ewb: [], returns: new Map(), api: [], gstin: new Map(), inward: new Map() }; this.seq = 0; }
  constructor() { this.s = { settings: new Map(), tx: new Map(), einv: [], ewb: [], returns: new Map(), api: [], gstin: new Map(), gstinRegistry: new Map(), calendar: new Map(), notices: new Map(), notifications: new Map(), approvals: new Map(), challans: new Map(), bulkJobs: new Map(), transporters: new Map(), vendorFollowups: new Map(), users: new Map(), inward: new Map() }; this.seq = 0; }
  async ensureIndexes() { }
  async getSettings(o) { return structuredClone(this.s.settings.get(o) ?? null); }
  async saveSettings(o, v) { this.s.settings.set(o, { ...(this.s.settings.get(o) || {}), ...v, org_id: o }); }
  #k(o, d) { const k = docKey(o, d); return `${k.org_id}|${k.doc_type}|${k.name}|${k.fiscal_year}`; }
  async saveDocument(o, d) {
    const k = this.#k(o, d); const prev = this.s.tx.get(k) || {};
    const { irn, ewaybill, einvoice_status, ...rest } = d;
    this.s.tx.set(k, { ...prev, ...structuredClone(rest), ...docKey(o, d) });
    return structuredClone(this.s.tx.get(k));
  }
  async getDocument(o, t, n, fy) {
    const hits = [...this.s.tx.values()].filter((d) => d.org_id === o && d.doc_type === t && d.name === n && (!fy || d.fiscal_year === fy));
    return structuredClone(hits.sort((a, b) => (a.posting_date < b.posting_date ? 1 : -1))[0] ?? null);
  }
  async updateDocument(o, d, patch) { const k = this.#k(o, d); this.s.tx.set(k, { ...this.s.tx.get(k), ...patch }); }
  async listDocuments({ orgId, companyGstin, fromDate, toDate, docType }) {
    return structuredClone([...this.s.tx.values()].filter((d) => d.org_id === orgId && (!companyGstin || d.company_gstin === companyGstin)
      && (!docType || d.doc_type === docType) && (!fromDate || d.posting_date >= fromDate) && (!toDate || d.posting_date <= toDate)));
  }
  async logEInvoice(o, e) {
    const idx = this.s.einv.findIndex((r) => r.org_id === o && r.irn === e.irn);
    if (idx >= 0) this.s.einv[idx] = { ...this.s.einv[idx], ...e, org_id: o };
    else this.s.einv.push({ ...e, org_id: o });
  }
  async getEInvoice(o, irn) {
    const hit = this.s.einv.find((r) => r.org_id === o && r.irn === irn);
    return hit ? structuredClone(hit) : null;
  }
  async logEWaybill(o, e) {
    const idx = e.e_waybill_number ? this.s.ewb.findIndex((r) => r.org_id === o && r.e_waybill_number === e.e_waybill_number) : -1;
    if (idx >= 0) {
      this.s.ewb[idx] = { ...this.s.ewb[idx], ...e, org_id: o, modified: new Date() };
    } else {
      this.s.ewb.push({ ...e, org_id: o, modified: new Date() });
    }
  }
  async listEWaybills(o, q = {}) {
    const byNo = new Map();
    for (const row of this.s.ewb) {
      if (row.org_id === o && this.#match(row, q)) byNo.set(row.e_waybill_number || `${byNo.size}`, row);
    }
    return structuredClone([...byNo.values()]);
  }
  async saveReturn(o, r) { this.s.returns.set(`${o}|${r.return_type}|${r.gstin}|${r.period}`, { ...r, org_id: o }); }
  async listReturns(o, q = {}) { return structuredClone([...this.s.returns.values()].filter((r) => r.org_id === o && Object.entries(q).every(([k, v]) => r[k] === v))); }
  async getReturn(o, t, g, p) { return structuredClone(this.s.returns.get(`${o}|${t}|${g}|${p}`) ?? null); }
  async logApi(e) { this.s.api.push({ ...e, created_at: e.created_at || new Date() }); }
  async listApiLogs(o, q = {}, limit = 200) {
    return structuredClone(
      this.s.api
        .filter((r) => r.orgId === o && this.#match(r, q))
        .sort((a, b) => new Date(b.created_at || 0).getTime() - new Date(a.created_at || 0).getTime())
        .slice(0, limit),
    );
  }
  async getGstin(g) { return this.s.gstin.get(g) ?? null; }
  async saveGstin(i) { this.s.gstin.set(i.gstin, i); }
  async getGstinRegistration(o, g) { return structuredClone(this.s.gstinRegistry.get(`${o}|${g}`) ?? null); }
  async listGstinRegistrations(o, q = {}) {
    return structuredClone(
      [...this.s.gstinRegistry.values()]
        .filter((r) => r.org_id === o && this.#match(r, q))
        .sort((a, b) => (a.gstin < b.gstin ? -1 : a.gstin > b.gstin ? 1 : 0)),
    );
  }
  async saveGstinRegistration(o, entry) {
    const k = `${o}|${entry.gstin}`;
    const prev = this.s.gstinRegistry.get(k) || {};
    const now = new Date();
    const doc = { creation: prev.creation || now, ...structuredClone(entry), org_id: o, modified: now };
    this.s.gstinRegistry.set(k, doc);
    return structuredClone(doc);
  }
  async deleteGstinRegistration(o, g) { return { deleted: this.s.gstinRegistry.delete(`${o}|${g}`) }; }
  async getCalendarEntry(o, g, rt, p) { return structuredClone(this.s.calendar.get(`${o}|${g}|${rt}|${p}`) ?? null); }
  async listCalendarEntries(o, q = {}) {
    return structuredClone(
      [...this.s.calendar.values()]
        .filter((r) => r.org_id === o && this.#match(r, q))
        .sort((a, b) => (a.due_date !== b.due_date ? (a.due_date < b.due_date ? -1 : 1) : (a.gstin < b.gstin ? -1 : a.gstin > b.gstin ? 1 : 0))),
    );
  }
  async saveCalendarEntry(o, entry) {
    const k = `${o}|${entry.gstin}|${entry.return_type}|${entry.period}`;
    const prev = this.s.calendar.get(k) || {};
    const now = new Date();
    const { _id, creation, modified, ...data } = entry;
    const doc = { creation: prev.creation || now, ...structuredClone(data), org_id: o, modified: now };
    this.s.calendar.set(k, doc);
    return structuredClone(doc);
  }
  async deleteCalendarEntry(o, g, rt, p) { return { deleted: this.s.calendar.delete(`${o}|${g}|${rt}|${p}`) }; }

  async getNotice(o, id) { return structuredClone(this.s.notices.get(`${o}|${id}`) ?? null); }
  async listNotices(o, q = {}) {
    return structuredClone(
      [...this.s.notices.values()]
        .filter((r) => r.org_id === o && this.#match(r, q))
        .sort((a, b) => (a.due_date !== b.due_date ? (a.due_date < b.due_date ? -1 : 1) : (a.notice_id < b.notice_id ? -1 : a.notice_id > b.notice_id ? 1 : 0))),
    );
  }
  async saveNotice(o, notice) {
    const { _id, creation, modified, ...data } = notice;
    const noticeId = data.notice_id || randomUUID();
    const k = `${o}|${noticeId}`;
    const prev = this.s.notices.get(k) || {};
    const now = new Date();
    const doc = { creation: prev.creation || now, ...structuredClone(data), org_id: o, notice_id: noticeId, modified: now };
    this.s.notices.set(k, doc);
    return structuredClone(doc);
  }
  async deleteNotice(o, id) { return { deleted: this.s.notices.delete(`${o}|${id}`) }; }

  async getNotification(o, id) { return structuredClone(this.s.notifications.get(`${o}|${id}`) ?? null); }
  async listNotifications(o, q = {}) {
    return structuredClone(
      [...this.s.notifications.values()]
        .filter((r) => r.org_id === o && this.#match(r, q))
        .sort((a, b) => {
          const dt = new Date(b.created_at).getTime() - new Date(a.created_at).getTime();
          if (dt !== 0) return dt;
          return a.notification_id < b.notification_id ? 1 : a.notification_id > b.notification_id ? -1 : 0;
        }),
    );
  }
  async saveNotification(o, notif) {
    const { _id, creation, modified, notification_id, is_read, read_at, created_at, dedup_key, ...data } = notif;
    const existing = dedup_key
      ? [...this.s.notifications.values()].find((r) => r.org_id === o && r.dedup_key === dedup_key)
      : (notification_id ? this.s.notifications.get(`${o}|${notification_id}`) : null);
    const id = existing?.notification_id || notification_id || randomUUID();
    const now = new Date();
    const doc = {
      ...(existing ? structuredClone(existing) : {}),
      creation: existing?.creation || now,
      created_at: existing?.created_at || (created_at instanceof Date ? created_at : now),
      is_read: existing ? existing.is_read : Boolean(is_read),
      read_at: existing ? existing.read_at : (read_at ?? null),
      ...structuredClone(data),
      ...(dedup_key ? { dedup_key } : existing?.dedup_key ? { dedup_key: existing.dedup_key } : {}),
      org_id: o,
      notification_id: id,
      modified: now,
    };
    this.s.notifications.set(`${o}|${id}`, doc);
    return structuredClone(doc);
  }
  async markNotificationRead(o, id, read = true) {
    const existing = this.s.notifications.get(`${o}|${id}`);
    if (!existing) return null;
    const next = { ...existing, is_read: Boolean(read), read_at: read ? new Date() : null, modified: new Date() };
    this.s.notifications.set(`${o}|${id}`, next);
    return structuredClone(next);
  }
  async markAllNotificationsRead(o, q = {}) {
    let updated = 0;
    const now = new Date();
    for (const [k, row] of this.s.notifications.entries()) {
      if (row.org_id === o && this.#match(row, q) && !row.is_read) {
        this.s.notifications.set(k, { ...row, is_read: true, read_at: now, modified: now });
        updated += 1;
      }
    }
    return { updated };
  }

  async getApproval(o, gstin, period) {
    return structuredClone(this.s.approvals.get(`${o}|${gstin}|${period}`) ?? null);
  }
  async listApprovals(o, q = {}) {
    return structuredClone(
      [...this.s.approvals.values()]
        .filter((r) => r.org_id === o && this.#match(r, q))
        .sort((a, b) => new Date(b.modified).getTime() - new Date(a.modified).getTime()),
    );
  }
  async saveApproval(o, entry) {
    const { _id, creation, modified, ...data } = entry;
    const k = `${o}|${data.gstin}|${data.period}`;
    const prev = this.s.approvals.get(k) || {};
    const now = new Date();
    const doc = { creation: prev.creation || now, ...structuredClone(data), org_id: o, modified: now };
    this.s.approvals.set(k, doc);
    return structuredClone(doc);
  }
  async deleteApproval(o, gstin, period) {
    return { deleted: this.s.approvals.delete(`${o}|${gstin}|${period}`) };
  }

  async getChallan(o, id) {
    return structuredClone(this.s.challans.get(`${o}|${id}`) ?? null);
  }
  async listChallans(o, q = {}) {
    return structuredClone(
      [...this.s.challans.values()]
        .filter((r) => r.org_id === o && this.#match(r, q))
        .sort((a, b) => (b.cpin_date !== a.cpin_date ? (b.cpin_date < a.cpin_date ? -1 : 1) : (b.challan_id < a.challan_id ? -1 : b.challan_id > a.challan_id ? 1 : 0))),
    );
  }
  async saveChallan(o, challan) {
    const { _id, creation, modified, ...data } = challan;
    const challanId = data.challan_id || randomUUID();
    const k = `${o}|${challanId}`;
    const prev = this.s.challans.get(k) || {};
    const now = new Date();
    const doc = { creation: prev.creation || now, ...structuredClone(data), org_id: o, challan_id: challanId, modified: now };
    this.s.challans.set(k, doc);
    return structuredClone(doc);
  }
  async deleteChallan(o, id) {
    return { deleted: this.s.challans.delete(`${o}|${id}`) };
  }
  async getBulkJob(o, id) {
    return structuredClone(this.s.bulkJobs.get(`${o}|${id}`) ?? null);
  }
  async listBulkJobs(o, q = {}) {
    return structuredClone(
      [...this.s.bulkJobs.values()]
        .filter((r) => r.org_id === o && this.#match(r, q))
        .sort((a, b) => new Date(b.created_at || 0).getTime() - new Date(a.created_at || 0).getTime())
        .slice(0, 50),
    );
  }
  async saveBulkJob(o, job) {
    const { _id, creation, modified, ...data } = job;
    const jobId = data.job_id || randomUUID();
    const k = `${o}|${jobId}`;
    const prev = this.s.bulkJobs.get(k) || {};
    const now = new Date();
    const doc = { creation: prev.creation || now, created_at: prev.created_at || data.created_at || now, ...structuredClone(data), org_id: o, job_id: jobId, modified: now };
    this.s.bulkJobs.set(k, doc);
    return structuredClone(doc);
  }
  async getTransporter(o, id) {
    return structuredClone(this.s.transporters.get(`${o}|${id}`) ?? null);
  }
  async listTransporters(o, q = {}) {
    return structuredClone(
      [...this.s.transporters.values()]
        .filter((r) => r.org_id === o && this.#match(r, q))
        .sort((a, b) => String(a.transporter_name || a.transporter_id).localeCompare(String(b.transporter_name || b.transporter_id))),
    );
  }
  async saveTransporter(o, entry) {
    const { _id, creation, modified, ...data } = entry;
    const k = `${o}|${data.transporter_id}`;
    const prev = this.s.transporters.get(k) || {};
    const now = new Date();
    const doc = { creation: prev.creation || now, ...structuredClone(data), org_id: o, modified: now };
    this.s.transporters.set(k, doc);
    return structuredClone(doc);
  }
  async deleteTransporter(o, id) {
    return { deleted: this.s.transporters.delete(`${o}|${id}`) };
  }
  async getVendorFollowup(o, cg, sg) {
    return structuredClone(this.s.vendorFollowups.get(`${o}|${cg}|${sg}`) ?? null);
  }
  async listVendorFollowups(o, q = {}) {
    return structuredClone(
      [...this.s.vendorFollowups.values()]
        .filter((r) => r.org_id === o && this.#match(r, q))
        .sort((a, b) => String(a.supplier_gstin).localeCompare(String(b.supplier_gstin))),
    );
  }
  async saveVendorFollowup(o, entry) {
    const { _id, creation, modified, ...data } = entry;
    const k = `${o}|${data.company_gstin}|${data.supplier_gstin}`;
    const prev = this.s.vendorFollowups.get(k) || {};
    const now = new Date();
    const doc = { creation: prev.creation || now, ...structuredClone(data), org_id: o, modified: now };
    this.s.vendorFollowups.set(k, doc);
    return structuredClone(doc);
  }

  // ---- Users (Demo JWT Auth) ----
  async countUsers() {
    return this.s.users.size;
  }
  async getUserByEmail(email) {
    const clean = String(email || '').trim().toLowerCase();
    if (!clean) return null;
    return structuredClone(this.s.users.get(clean) ?? null);
  }
  async saveUser(entry) {
    const { _id, creation, modified, ...data } = entry;
    const email = String(data.email || '').trim().toLowerCase();
    const prev = this.s.users.get(email) || {};
    const now = new Date();
    const doc = { creation: prev.creation || now, ...structuredClone(data), email, modified: now };
    this.s.users.set(email, doc);
    return structuredClone(doc);
  }

  #match(row, q) {
    return Object.entries(q).every(([k, v]) => {
      if (k === '$or') return v.some((sub) => this.#match(row, sub));
      const x = row[k];
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        if ('$in' in v) return v.$in.includes(x ?? null);
        if ('$nin' in v) return !v.$nin.includes(x ?? null);
        if ('$ne' in v) return (x ?? null) !== v.$ne;
        return (v.$gte === undefined || (x ?? '') >= v.$gte) && (v.$lte === undefined || (x ?? '') <= v.$lte);
      }
      if (typeof v === 'boolean') return Boolean(x) === v;
      return (x ?? null) === v;
    });
  }
  async findInwardSupply(o, f) {
    const { _key: notKey, ...rest } = f;
    const q = filtersToMongo(rest);
    for (const [k, r] of this.s.inward) {
      if (notKey && notKey[0] === '!=' && k === notKey[1]) continue;
      if (r.org_id === o && this.#match(r, q)) return structuredClone({ ...r, _key: k });
    }
    return null;
  }
  newInwardSupplyKey() { return String(++this.seq); }
  async saveInwardSupply(o, row, key) {
    const { _key, ...data } = row; const k = key || this.newInwardSupplyKey();
    this.s.inward.set(k, { ...structuredClone(data), org_id: o }); return k;
  }
  async getInwardSupply(o, k) { const r = this.s.inward.get(k); return r && r.org_id === o ? structuredClone({ ...r, _key: k }) : null; }
  async listInwardSupplyKeys(o, q) { return [...this.s.inward].filter(([, r]) => r.org_id === o && this.#match(r, q)).map(([k]) => k); }
  async updateInwardSupplies(o, keys, patch) { for (const k of keys) if (this.s.inward.has(k)) Object.assign(this.s.inward.get(k), patch); }
  async deleteInwardSupply(o, k) { this.s.inward.delete(k); }
  async listInwardSupplies(o, q = {}) { return structuredClone([...this.s.inward].filter(([, r]) => r.org_id === o && this.#match(r, q)).map(([k, r]) => ({ ...r, _key: k }))); }
}

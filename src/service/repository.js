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
  async logEWaybill(orgId, entry) { await this.ewb.updateOne({ org_id: orgId, e_waybill_number: entry.e_waybill_number }, { $set: { ...entry, org_id: orgId, modified: new Date() } }, { upsert: true }); }
  async saveReturn(orgId, r) { await this.returns.updateOne({ org_id: orgId, return_type: r.return_type, gstin: r.gstin, period: r.period }, { $set: { ...r, org_id: orgId, modified: new Date() } }, { upsert: true }); }
  async listReturns(orgId, query = {}) { return this.returns.find({ org_id: orgId, ...query }, { projection: { _id: 0 } }).toArray(); }
  async getReturn(orgId, returnType, gstin, period) { return this.returns.findOne({ org_id: orgId, return_type: returnType, gstin, period }, { projection: { _id: 0 } }); }
  async logApi(entry) { await this.apiLog.insertOne({ ...entry, created_at: new Date() }); }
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
}

/** Same interface, in memory. */
export class MemoryRepository {
  // constructor() { this.s = { settings: new Map(), tx: new Map(), einv: [], ewb: [], returns: new Map(), api: [], gstin: new Map(), inward: new Map() }; this.seq = 0; }
  constructor() { this.s = { settings: new Map(), tx: new Map(), einv: [], ewb: [], returns: new Map(), api: [], gstin: new Map(), gstinRegistry: new Map(), calendar: new Map(), inward: new Map() }; this.seq = 0; }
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
  async logEInvoice(o, e) { this.s.einv.push({ ...e, org_id: o }); }
  async logEWaybill(o, e) { this.s.ewb.push({ ...e, org_id: o }); }
  async saveReturn(o, r) { this.s.returns.set(`${o}|${r.return_type}|${r.gstin}|${r.period}`, { ...r, org_id: o }); }
  async listReturns(o, q = {}) { return structuredClone([...this.s.returns.values()].filter((r) => r.org_id === o && Object.entries(q).every(([k, v]) => r[k] === v))); }
  async getReturn(o, t, g, p) { return structuredClone(this.s.returns.get(`${o}|${t}|${g}|${p}`) ?? null); }
  async logApi(e) { this.s.api.push(e); }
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

/**
 * A minimal in-process stand-in for the MongoDB driver's Db/Collection, implementing only the
 * operations MongoRepository uses ($set/$setOnInsert/upsert, $in/$nin/$ne/$gte/$lte/$or/$type,
 * projection {_id:0}, sort by _id, createIndex(es) incl. unique + partial). It lets the same
 * contract tests run against MongoRepository's code; it is NOT a substitute for a real server.
 */
import { ObjectId } from 'mongodb';

const get = (doc, path) => path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), doc);
const eq = (a, b) => (a instanceof ObjectId || b instanceof ObjectId ? String(a) === String(b) : (a ?? null) === (b ?? null));
function match(doc, q) {
  return Object.entries(q).every(([k, v]) => {
    if (k === '$or') return v.some((s) => match(doc, s));
    const x = get(doc, k);
    if (v && typeof v === 'object' && !(v instanceof ObjectId) && !Array.isArray(v)) {
      return Object.entries(v).every(([op, arg]) => {
        if (op === '$in') return arg.some((a) => eq(x, a));
        if (op === '$nin') return !arg.some((a) => eq(x, a));
        if (op === '$ne') return !eq(x, arg);
        if (op === '$gte') return x !== undefined && x !== null && x >= arg;
        if (op === '$lte') return x !== undefined && x !== null && x <= arg;
        if (op === '$type') return arg === 'string' ? typeof x === 'string' : true;
        if (op === '$exists') return (x !== undefined) === arg;
        if (op === '$regex') return typeof x === 'string' && new RegExp(arg, v.$options || '').test(x);
        if (op === '$options') return true;
        throw new Error(`fakeMongo: unsupported operator ${op}`);
      });
    }
    if (typeof v === 'boolean') return x === v;
    return eq(x, v);
  });
}
// structuredClone drops the ObjectId class, so the _id is carried over by reference
const clone = (d) => { const c = structuredClone(d); if (d && d._id) c._id = d._id; return c; };
const project = (d, p) => {
  if (!d) return d;
  let c = clone(d);
  const incl = p && Object.entries(p).filter(([k, v]) => v === 1 && k !== '_id').map(([k]) => k);
  if (incl && incl.length) c = Object.fromEntries([['_id', c._id], ...incl.filter((k) => k in c).map((k) => [k, c[k]])]);
  if (p && p._id === 0) delete c._id;
  return c;
};

/** the subset of $jsonSchema used by src/service/collections.js: required, bsonType, enum, pattern, min/maxLength */
const typeOk = (v, t) => (Array.isArray(t) ? t.some((x) => typeOk(v, x)) : ({
  string: typeof v === 'string', null: v === null, date: v instanceof Date, bool: typeof v === 'boolean', array: Array.isArray(v),
  object: v !== null && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date) && !(v instanceof ObjectId),
  objectId: v instanceof ObjectId, int: Number.isInteger(v), long: Number.isInteger(v), double: typeof v === 'number', decimal: typeof v === 'number',
})[t]);
function schemaErrors(doc, schema) {
  const errs = [];
  for (const k of schema.required || []) if (doc[k] === undefined) errs.push(`missing ${k}`);
  for (const [k, p] of Object.entries(schema.properties || {})) {
    const v = doc[k];
    if (v === undefined) continue;
    if (p.bsonType && !typeOk(v, p.bsonType)) errs.push(`${k} type`);
    if (p.enum && !p.enum.includes(v)) errs.push(`${k} enum`);
    if (p.pattern && typeof v === 'string' && !new RegExp(p.pattern).test(v)) errs.push(`${k} pattern`);
    if (p.minLength && typeof v === 'string' && v.length < p.minLength) errs.push(`${k} minLength`);
    if (p.maxLength && typeof v === 'string' && v.length > p.maxLength) errs.push(`${k} maxLength`);
  }
  return errs;
}

class Collection {
  constructor() { this.docs = []; this.unique = []; this.validator = null; }
  validate(doc) {
    if (!this.validator) return;
    const errs = schemaErrors(doc, this.validator.$jsonSchema);
    if (errs.length) throw Object.assign(new Error(`Document failed validation: ${errs.join(', ')}`), { code: 121 });
  }
  checkUnique(doc, self) {
    for (const ix of this.unique) {
      if (ix.partialFilterExpression && !match(doc, ix.partialFilterExpression)) continue;
      const clash = this.docs.find((d) => d !== self && (!ix.partialFilterExpression || match(d, ix.partialFilterExpression))
        && Object.keys(ix.key).every((k) => eq(get(d, k), get(doc, k))));
      if (clash) throw Object.assign(new Error(`E11000 duplicate key ${ix.name}`), { code: 11000 });
    }
  }
  async createIndex(key, opts = {}) { if (opts.unique) this.unique.push({ key, ...opts }); return opts.name || 'ix'; }
  async createIndexes(list) { for (const ix of list) await this.createIndex(ix.key, ix); }
  async findOne(q, opts = {}) {
    let hits = this.docs.filter((d) => match(d, q));
    if (opts.sort) { const [[f, dir]] = Object.entries(opts.sort); hits = hits.sort((a, b) => (a[f] < b[f] ? -dir : a[f] > b[f] ? dir : 0)); }
    return project(hits[0] ?? null, opts.projection);
  }
  find(q, opts = {}) {
    let hits = this.docs.filter((d) => match(d, q));
    const cursor = {
      limit: (n) => { hits = hits.slice(0, n); return cursor; },
      sort: (s) => { const [[f, dir]] = Object.entries(s); hits = hits.sort((a, b) => (String(a[f]) < String(b[f]) ? -dir : String(a[f]) > String(b[f]) ? dir : 0)); return cursor; },
      toArray: async () => hits.map((d) => project(d, opts.projection)),
    };
    return cursor;
  }
  async insertOne(doc) { const d = { _id: new ObjectId(), ...structuredClone(doc) }; this.validate(d); this.checkUnique(d); this.docs.push(d); return { insertedId: d._id }; }
  apply(doc, update, inserting) {
    const next = clone(doc);
    for (const [k, v] of Object.entries(update.$set || {})) next[k] = structuredClone(v);
    if (inserting) for (const [k, v] of Object.entries(update.$setOnInsert || {})) next[k] = structuredClone(v);
    return next;
  }
  async updateOne(q, update, opts = {}) {
    for (const k of Object.keys(update.$setOnInsert || {})) {
      if (k in (update.$set || {})) throw Object.assign(new Error(`Updating the path '${k}' would create a conflict at '${k}'`), { code: 40 });
    }
    const i = this.docs.findIndex((d) => match(d, q));
    if (i >= 0) { const n = this.apply(this.docs[i], update, false); n._id = this.docs[i]._id; this.validate(n); this.checkUnique(n, this.docs[i]); this.docs[i] = n; return { matchedCount: 1 }; }
    if (!opts.upsert) return { matchedCount: 0 };
    const seed = Object.fromEntries(Object.entries(q).filter(([, v]) => !(v && typeof v === 'object' && !(v instanceof ObjectId))));
    const n = this.apply({ _id: seed._id ?? new ObjectId(), ...seed }, update, true);
    this.validate(n); this.checkUnique(n); this.docs.push(n); return { upsertedCount: 1 };
  }
  async updateMany(q, update) {
    if (Array.isArray(update)) throw new Error('fakeMongo: pipeline updates are not supported');
    let n = 0; for (let i = 0; i < this.docs.length; i++) if (match(this.docs[i], q)) { const d = { ...this.apply(this.docs[i], update, false), _id: this.docs[i]._id }; this.validate(d); this.docs[i] = d; n++; }
    return { modifiedCount: n };
  }
  async deleteOne(q) { const i = this.docs.findIndex((d) => match(d, q)); if (i >= 0) this.docs.splice(i, 1); return { deletedCount: i >= 0 ? 1 : 0 }; }
}

export class FakeDb {
  constructor() { this.cols = new Map(); }
  collection(name) { if (!this.cols.has(name)) this.cols.set(name, new Collection()); return this.cols.get(name); }
  listCollections() { return { toArray: async () => [...this.cols.keys()].map((name) => ({ name })) }; }
  async createCollection(name, opts = {}) {
    if (this.cols.has(name)) throw Object.assign(new Error(`Collection ${name} already exists`), { code: 48 });
    const c = this.collection(name); c.validator = opts.validator ?? null; return c;
  }
  async command(cmd) {
    if (cmd.collMod) { this.collection(cmd.collMod).validator = cmd.validator ?? null; return { ok: 1 }; }
    throw new Error('fakeMongo: unsupported command');
  }
}

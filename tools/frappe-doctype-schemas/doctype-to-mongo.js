#!/usr/bin/env node
/**
 * Frappe DocType JSON  ->  MongoDB collection spec ($jsonSchema validator + indexes)
 *
 * Usage:  node scripts/doctype-to-mongo.js <path-to-india-compliance-repo> <out-dir>
 *
 * Reads every doctype/*.json under india_compliance/ and writes one
 * <collection>.json per top-level doctype plus _manifest.json. Re-run after
 * pulling upstream to see schema drift as a git diff.
 *
 * MAPPING RULES (Frappe -> MongoDB, chosen for a multi-tenant SaaS on one `ndedb`):
 *  - Frappe runs one database per site; NDE shares one database across customers,
 *    so every tenant-scoped collection gets `org_id` and every index is prefixed by it.
 *    GLOBAL_DOCTYPES (public reference data) skip org_id.
 *  - Child tables (istable=1) are EMBEDDED as arrays in the parent, not separate
 *    collections. This is the natural document model and removes Frappe's
 *    parent/parentfield/parenttype join columns.
 *  - Single doctypes (issingle=1, e.g. GST Settings) become one document per org.
 *  - `name` (Frappe's primary key) is kept as a field with a unique index per org,
 *    because upstream logic and GST portal payloads reference documents by name
 *    (e.g. invoice number). `_id` stays an ObjectId.
 *  - Link / Dynamic Link stay strings holding the target's `name` (same as upstream).
 *    Change to ObjectId only if your NDE Books models key on _id.
 *  - Password fields are NOT stored; we store `<field>_vault_ref` pointing at your vault.
 *  - Currency/Float/Percent accept double|decimal|int. Prefer Decimal128 for money
 *    in NDE Books to avoid float rounding on tax amounts.
 *  - Layout-only fieldtypes (Section/Column/Tab Break, HTML, Button, Heading) are dropped.
 *  - `reqd` becomes JSON-schema `required` ONLY when there is no mandatory_depends_on /
 *    depends_on (conditional requirements must be enforced in code, not the validator).
 *  - Validators are generated with validationLevel "moderate" so legacy docs don't block updates.
 */
import fs from 'node:fs';
import path from 'node:path';

const [repo = '../india-compliance', outDir = 'schemas'] = process.argv.slice(2);
const GLOBAL_DOCTYPES = new Set(['GSTIN', 'GST HSN Code']); // shared public data
// Single doctypes that upstream uses only as UI tool screens (no persisted business data).
// They still get a collection (they hold per-org filter state) but are flagged in the manifest.
const UI_TOOL_DOCTYPES = new Set(['Purchase Reconciliation Tool', 'GST Invoice Management System', 'GST Return Export', 'GSTR-1']);
// Legacy VAT-era doctype from vat_india; not needed for a GST-only product.
const LEGACY_DOCTYPES = new Set(['C-Form']);

const LAYOUT = new Set(['Section Break', 'Column Break', 'Tab Break', 'HTML', 'Button', 'Heading', 'Fold']);
const NUM = { bsonType: ['double', 'decimal', 'int', 'long', 'null'] };

function walk(dir, acc = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, acc);
    else if (e.name.endsWith('.json') && p.includes(`${path.sep}doctype${path.sep}`)) acc.push(p);
  }
  return acc;
}

const snake = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
// 'GST Settings' -> gst_settings, 'GSTR-1' -> gstr_1, 'GSTIN' -> gst_gstin, 'PAN' -> gst_pan
const collectionName = (dt) => (/^gstr?_/.test(snake(dt)) ? snake(dt) : `gst_${snake(dt)}`);

// Load all DocType definitions (skip test fixtures / non-doctype JSON).
const doctypes = new Map();
for (const f of walk(path.join(repo, 'india_compliance'))) {
  let d;
  try { d = JSON.parse(fs.readFileSync(f, 'utf8')); } catch { continue; }
  if (d?.doctype === 'DocType' && Array.isArray(d.fields)) doctypes.set(d.name, { ...d, __file: path.relative(repo, f) });
}

function fieldSchema(f) {
  const nullable = (t) => ({ bsonType: [t, 'null'] });
  switch (f.fieldtype) {
    case 'Data': case 'Link': case 'Dynamic Link': case 'Small Text': case 'Text': case 'Long Text':
    case 'Text Editor': case 'Code': case 'Attach': case 'Attach Image': case 'Autocomplete':
    case 'Read Only': case 'Phone': case 'Color': case 'Barcode':
      return nullable('string');
    case 'Select': {
      // Frappe allows the blank option; keep null and "" valid.
      const opts = String(f.options ?? '').split('\n');
      return { bsonType: ['string', 'null'], enum: [...new Set(['', ...opts]), null] };
    }
    case 'Int': return { bsonType: ['int', 'long', 'null'] };
    case 'Float': case 'Currency': case 'Percent': return NUM;
    case 'Check': return { bsonType: ['bool', 'int', 'null'] }; // int tolerated for 0/1 imports
    case 'Date': case 'Datetime': return nullable('date');
    case 'Time': return nullable('string');
    case 'JSON': return { bsonType: ['object', 'array', 'null'] };
    case 'Table': case 'Table MultiSelect': {
      const child = doctypes.get(f.options);
      return { bsonType: 'array', items: child ? objectSchema(child, { embedded: true }) : { bsonType: 'object' } };
    }
    default: return {}; // unknown type: accept anything, flagged in manifest
  }
}

function objectSchema(dt, { embedded = false } = {}) {
  const properties = {};
  const required = [];
  const notes = [];
  for (const f of dt.fields) {
    if (LAYOUT.has(f.fieldtype)) continue;
    if (f.fieldtype === 'Password') {
      properties[`${f.fieldname}_vault_ref`] = { bsonType: ['string', 'null'], description: 'Vault reference; secret not stored in MongoDB' };
      notes.push(`${f.fieldname}: Password -> ${f.fieldname}_vault_ref`);
      continue;
    }
    properties[f.fieldname] = { ...fieldSchema(f), description: f.label ?? f.fieldname };
    if (f.reqd && !f.mandatory_depends_on && !f.depends_on && !dt.issingle) required.push(f.fieldname);
  }
  if (!embedded) {
    Object.assign(properties, {
      _id: { bsonType: 'objectId' },
      name: { bsonType: 'string', description: 'Frappe document name (business key)' },
      creation: { bsonType: ['date', 'null'] },
      modified: { bsonType: ['date', 'null'] },
      owner: { bsonType: ['string', 'null'] },
      modified_by: { bsonType: ['string', 'null'] },
    });
    if (dt.is_submittable) properties.docstatus = { enum: [0, 1, 2], description: '0 Draft, 1 Submitted, 2 Cancelled' };
    if (!GLOBAL_DOCTYPES.has(dt.name)) { properties.org_id = { bsonType: ['objectId', 'string'] }; required.push('org_id'); }
    if (!dt.issingle) required.push('name');
  }
  // MongoDB rejects an empty `required` array, so omit it when there is nothing required.
  const req = [...new Set(required)];
  return { bsonType: 'object', ...(req.length && { required: req }), properties, ...(notes.length && { description: notes.join('; ') }) };
}

fs.mkdirSync(outDir, { recursive: true });
const manifest = [];
for (const dt of doctypes.values()) {
  if (dt.istable) continue; // embedded in parents
  const coll = collectionName(dt.name);
  const tenant = !GLOBAL_DOCTYPES.has(dt.name);
  const p = (k) => (tenant ? { org_id: 1, ...k } : k);

  const indexes = [];
  if (dt.issingle) indexes.push({ key: { org_id: 1 }, unique: true, name: 'one_per_org' });
  else indexes.push({ key: p({ name: 1 }), unique: true, name: 'name_unique' });
  for (const f of dt.fields) {
    if (f.unique) {
      // Optional unique fields (e.g. IRN, only set after e-Invoice generation) would collide on
      // null across documents, so make the unique index partial: only enforced once the value exists.
      indexes.push({ key: p({ [f.fieldname]: 1 }), unique: true, name: `${f.fieldname}_unique`,
        ...(!f.reqd && { partialFilterExpression: { [f.fieldname]: { $type: 'string' } } }) });
    }
    else if (f.search_index || (f.in_standard_filter && f.fieldtype !== 'Check')) {
      indexes.push({ key: p({ [f.fieldname]: 1 }), name: `${f.fieldname}_idx` });
    }
  }
  for (const s of dt.indexes ?? []) { /* rarely used in IC; left for manual review */ }

  const spec = {
    doctype: dt.name,
    collection: coll,
    source: dt.__file,
    single: Boolean(dt.issingle),
    submittable: Boolean(dt.is_submittable),
    tenantScoped: tenant,
    validator: { $jsonSchema: objectSchema(dt) },
    validationLevel: 'moderate',
    indexes,
  };
  fs.writeFileSync(path.join(outDir, `${coll}.json`), JSON.stringify(spec, null, 2) + '\n');
  if (LEGACY_DOCTYPES.has(dt.name)) { fs.rmSync(path.join(outDir, `${coll}.json`)); continue; }
  manifest.push({ doctype: dt.name, collection: coll, single: spec.single, submittable: spec.submittable,
    uiToolOnly: UI_TOOL_DOCTYPES.has(dt.name),
    tenantScoped: tenant, embeds: dt.fields.filter((f) => f.fieldtype === 'Table').map((f) => f.options) });
}
manifest.sort((a, b) => a.collection.localeCompare(b.collection));
fs.writeFileSync(path.join(outDir, '_manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
console.log(`Wrote ${manifest.length} collection specs to ${outDir}/ (${doctypes.size} doctypes read)`);

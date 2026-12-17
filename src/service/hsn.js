/**
 * HSN/SAC master: seeding from upstream's data/hsn_codes.json and the lookup NDE Books uses for
 * item setup. Upstream search (get_hsn_code_list): code prefix OR description contains the text.
 */
export async function seedHsnCodes(db, rows) {
  const col = db.collection('gst_hsn_code');
  const now = new Date();
  for (let i = 0; i < rows.length; i += 2000) {
    const ops = rows.slice(i, i + 2000).map((r) => ({
      updateOne: {
        filter: { hsn_code: String(r.hsn_code) },
        update: { $set: { hsn_code: String(r.hsn_code), description: r.description ?? null, hsn_len: String(r.hsn_code).length, modified: now }, $setOnInsert: { creation: now } },
        upsert: true,
      },
    }));
    if (col.bulkWrite) await col.bulkWrite(ops, { ordered: false });
    else for (const op of ops) await col.updateOne(op.updateOne.filter, op.updateOne.update, { upsert: true });
  }
  return rows.length;
}

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** Prefix match on the code (index), else description contains (use your Valkey search for scale) */
export async function searchHsn(db, text, { minLength = 4, limit = 20 } = {}) {
  const t = String(text || '').trim();
  if (!t) return [];
  const q = /^\d+$/.test(t)
    ? { hsn_code: { $regex: `^${escape(t)}` }, hsn_len: { $gte: minLength } }
    : { description: { $regex: escape(t), $options: 'i' }, hsn_len: { $gte: minLength } };
  return db.collection('gst_hsn_code').find(q, { projection: { _id: 0, hsn_code: 1, description: 1 } }).limit(limit).toArray();
}

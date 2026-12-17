#!/usr/bin/env node
/**
 * Seed gst_hsn_code (global) from upstream data/hsn_codes.json. Upserts, safe to re-run.
 *   MONGODB_URI=... node scripts/seed-hsn.js ../india-compliance/india_compliance/gst_india/data/hsn_codes.json
 */
import fs from 'node:fs';
import { MongoClient } from 'mongodb';
import { seedHsnCodes } from '../src/service/hsn.js';

const file = process.argv[2];
const uri = process.env.MONGODB_URI;
if (!file || !uri) { console.error('usage: MONGODB_URI=... seed-hsn.js <hsn_codes.json>'); process.exit(1); }
const client = new MongoClient(uri);
await client.connect();
console.log(`seeded ${await seedHsnCodes(client.db(process.env.MONGODB_DB ?? 'ndedb'), JSON.parse(fs.readFileSync(file, 'utf8')))} HSN/SAC codes`);
await client.close();

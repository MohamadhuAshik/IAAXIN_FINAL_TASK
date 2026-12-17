#!/usr/bin/env node
/**
 * Create / update GST core's MongoDB collections (validators + indexes). Idempotent.
 *   MONGODB_URI="mongodb://..." MONGODB_DB=ndedb node scripts/ensure-collections.js
 * Fetch MONGODB_URI from your vault rather than a .env file in production.
 */
import { MongoClient } from 'mongodb';
import { ensureCollections } from '../src/service/collections.js';

const uri = process.env.MONGODB_URI;
if (!uri) { console.error('Set MONGODB_URI'); process.exit(1); }
const client = new MongoClient(uri);
await client.connect();
await ensureCollections(client.db(process.env.MONGODB_DB ?? 'ndedb'), { log: console.log });
await client.close();

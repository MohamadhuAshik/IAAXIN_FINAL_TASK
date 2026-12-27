import 'dotenv/config';
import { MongoClient } from 'mongodb';
import {
  MongoRepository,
  ensureCollections,
  DEFAULT_DEMO_USER,
  hashPassword,
} from '../src/index.js';

const MONGODB_URI = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017';
const MONGODB_DB = process.env.MONGODB_DB || 'ndedb';

const [, , emailArg, passwordArg, orgIdArg, nameArg] = process.argv;
const email = String(emailArg || DEFAULT_DEMO_USER.email).trim().toLowerCase();
const password = String(passwordArg || DEFAULT_DEMO_USER.password);
const org_id = String(orgIdArg || DEFAULT_DEMO_USER.org_id).trim();
const name = String(nameArg || DEFAULT_DEMO_USER.name).trim();

const client = new MongoClient(MONGODB_URI);
try {
  await client.connect();
  const db = client.db(MONGODB_DB);
  await ensureCollections(db);
  const repo = new MongoRepository(db);
  const saved = await repo.saveUser({
    email,
    name,
    role: 'user',
    org_id,
    is_active: true,
    password_hash: hashPassword(password),
  });
  console.log(`Seeded user in ${MONGODB_DB}.users:`, { email: saved.email, name: saved.name, org_id: saved.org_id, role: saved.role });
} finally {
  await client.close();
}

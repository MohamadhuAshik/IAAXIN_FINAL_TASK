/** Repository used by the API tests: GST_TEST_REPO=mongo runs them on MongoRepository (fake driver) */
import { MemoryRepository, MongoRepository } from '../../src/service/repository.js';
import { FakeDb } from './fakeMongo.js';

import { ensureCollections } from '../../src/service/collections.js';

/** Mongo variant runs with the production validators applied (writes that break them fail the test) */
export function makeRepo() {
  if (process.env.GST_TEST_REPO !== 'mongo') return new MemoryRepository();
  const db = new FakeDb();
  const repo = new MongoRepository(db);
  repo.ready = ensureCollections(db);
  return repo;
}

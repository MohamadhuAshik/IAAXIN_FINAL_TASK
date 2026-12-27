/**
 * Demo JWT Authentication & Users Collection verification:
 * - Seeds single demo user (`admin@ndegst.in`) only when `users` collection is empty
 * - Protected `/gst/v1/*` routes reject missing/invalid/expired JWT tokens with 401
 * - Single login API (`POST /gst/v1/auth/login`) authenticates and issues Bearer JWT
 *   setting dynamic `req.orgId` from JWT claims (replacing static testAuth)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { makeRepo } from './helpers/repo.js';
import { createGstRouter } from '../src/service/app.js';
import {
  DEFAULT_DEMO_USER,
  createJwtAuthMiddleware,
  createLoginHandler,
  ensureDemoUser,
  signJwt,
} from '../src/service/auth.js';

const SECRET = 'test-jwt-secret-key';

function startAuthApp(repo) {
  const app = express();
  app.use(express.json());
  app.post('/gst/v1/auth/login', createLoginHandler(repo, { secret: SECRET }));
  app.use(
    '/gst/v1',
    createJwtAuthMiddleware({ secret: SECRET }),
    createGstRouter({ repo }),
  );
  const srv = app.listen(0);
  const base = `http://127.0.0.1:${srv.address().port}`;
  const call = async (method, path, body, token = null) => {
    const headers = { 'content-type': 'application/json' };
    if (token) headers.authorization = `Bearer ${token}`;
    const res = await fetch(base + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  };
  return { srv, call };
}

test('single JWT login API, demo user seed, 401 guard, and dynamic req.orgId from JWT', async () => {
  const repo = makeRepo();
  await repo.ready;
  await ensureDemoUser(repo);
  // Idempotent: second call does not overwrite or duplicate
  assert.equal(await ensureDemoUser(repo), null);

  // Also test a manually entered user in another org (`org-2`)
  await repo.saveUser({
    email: 'manual@tenant2.in',
    name: 'Tenant Two',
    role: 'finance',
    org_id: 'org-2',
    is_active: true,
    password: 'ManualPass99',
  });

  const { srv, call } = startAuthApp(repo);
  try {
    // 1. Unauthenticated access to protected route returns 401
    const unauth = await call('GET', '/gst/v1/settings');
    assert.equal(unauth.status, 401);
    assert.equal(unauth.body.code, 'UNAUTHORIZED');

    // 2. Expired or tampered token returns 401
    const expired = signJwt({ sub: 'x', org_id: 'org-1' }, { secret: SECRET, expiresInSeconds: -10 });
    assert.equal((await call('GET', '/gst/v1/settings', undefined, expired)).status, 401);
    assert.equal((await call('GET', '/gst/v1/settings', undefined, `${expired}tamper`)).status, 401);

    // 3. Invalid login attempts
    assert.equal((await call('POST', '/gst/v1/auth/login', { email: DEFAULT_DEMO_USER.email })).status, 400);
    assert.equal((await call('POST', '/gst/v1/auth/login', { email: DEFAULT_DEMO_USER.email, password: 'wrong' })).status, 401);

    // 4. Valid login for seeded demo user returns JWT + org-1
    const login = await call('POST', '/gst/v1/auth/login', {
      email: DEFAULT_DEMO_USER.email,
      password: DEFAULT_DEMO_USER.password,
    });
    assert.equal(login.status, 200);
    assert.equal(login.body.token_type, 'Bearer');
    assert.ok(login.body.token);
    assert.equal(login.body.user.org_id, 'org-1');

    // 5. Protected route works with Bearer JWT and isolates tenant via JWT claims
    assert.equal((await call('PUT', '/gst/v1/settings', { company_name: 'Org One Co' }, login.body.token)).status, 200);
    const s1 = await call('GET', '/gst/v1/settings', undefined, login.body.token);
    assert.equal(s1.status, 200);
    assert.equal(s1.body.company_name, 'Org One Co');

    // 6. Second user logs into org-2 and does NOT see org-1 settings
    const login2 = await call('POST', '/gst/v1/auth/login', {
      email: 'manual@tenant2.in',
      password: 'ManualPass99',
    });
    assert.equal(login2.status, 200);
    assert.equal(login2.body.user.org_id, 'org-2');
    const s2 = await call('GET', '/gst/v1/settings', undefined, login2.body.token);
    assert.equal(s2.status, 200);
    assert.notEqual(s2.body.company_name, 'Org One Co');
  } finally {
    srv.close();
  }
});

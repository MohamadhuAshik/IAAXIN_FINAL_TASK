/**
 * Demo JWT Authentication & User Helpers (replaces static testAuth).
 *
 * Uses Node's built-in `node:crypto` (HS256 JWT + scrypt password hashing)
 * with zero extra external dependencies.
 */
import { createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

export const DEFAULT_DEMO_USER = {
  email: 'user@ndegst.in',
  password: process.env.DEMO_USER_PASSWORD || 'user@123',
  name: 'Ashik User',
  role: 'user',
  org_id: 'org-1',
};

function base64UrlEncode(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8');
  return buf.toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function base64UrlDecode(str) {
  let b64 = String(str).replace(/-/g, '+').replace(/_/g, '/');
  while (b64.length % 4) b64 += '=';
  return Buffer.from(b64, 'base64');
}

export function hashPassword(password) {
  const salt = randomBytes(16).toString('hex');
  const derived = scryptSync(String(password), salt, 64).toString('hex');
  return `scrypt:${salt}:${derived}`;
}

export function verifyPassword(plainPassword, user) {
  const plain = String(plainPassword ?? '');
  if (!plain || !user) return false;

  const storedHash = user.password_hash;
  if (typeof storedHash === 'string' && storedHash.startsWith('scrypt:')) {
    const [, salt, hex] = storedHash.split(':');
    if (!salt || !hex) return false;
    const expected = Buffer.from(hex, 'hex');
    const actual = scryptSync(plain, salt, expected.length);
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  }

  // Fallback ONLY for manually inserted demo documents with a plain `password` field
  if (typeof user.password === 'string' && user.password.length > 0) {
    const a = Buffer.from(plain, 'utf8');
    const b = Buffer.from(user.password, 'utf8');
    return a.length === b.length && timingSafeEqual(a, b);
  }

  return false;
}

export function signJwt(payload, { secret, expiresInSeconds = 7 * 24 * 60 * 60 } = {}) {
  if (!secret) throw new Error('JWT secret is required');
  const iat = Math.floor(Date.now() / 1000);
  const exp = iat + expiresInSeconds;
  const header = base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = base64UrlEncode(JSON.stringify({ ...payload, iat, exp }));
  const sig = base64UrlEncode(createHmac('sha256', secret).update(`${header}.${body}`).digest());
  return `${header}.${body}.${sig}`;
}

export function verifyJwt(token, { secret } = {}) {
  if (!token || !secret) return null;
  const parts = String(token).split('.');
  if (parts.length !== 3) return null;
  const [headerB64, bodyB64, sigB64] = parts;
  try {
    const header = JSON.parse(base64UrlDecode(headerB64).toString('utf8'));
    if (header.alg !== 'HS256') return null;
    const expectedSig = base64UrlEncode(createHmac('sha256', secret).update(`${headerB64}.${bodyB64}`).digest());
    const a = Buffer.from(sigB64, 'utf8');
    const b = Buffer.from(expectedSig, 'utf8');
    if (a.length !== b.length || !timingSafeEqual(a, b)) return null;

    const claims = JSON.parse(base64UrlDecode(bodyB64).toString('utf8'));
    const now = Math.floor(Date.now() / 1000);
    if (typeof claims.exp === 'number' && claims.exp < now) return null;
    return claims;
  } catch {
    return null;
  }
}

/**
 * Seeds one demo user in `users` collection if the collection is empty so login works out of the box.
 */
export async function ensureDemoUser(repo, user = DEFAULT_DEMO_USER) {
  if (!repo?.countUsers || !repo?.saveUser) return null;
  const count = await repo.countUsers();
  if (count > 0) return null;
  return repo.saveUser({
    email: user.email,
    name: user.name,
    role: user.role,
    org_id: user.org_id,
    is_active: true,
    password_hash: hashPassword(user.password),
  });
}

/**
 * Single login API handler: POST /gst/v1/auth/login
 */
export function createLoginHandler(repo, { secret, expiresInSeconds = 7 * 24 * 60 * 60 } = {}) {
  return async (req, res) => {
    try {
      const email = String(req.body?.email || '').trim().toLowerCase();
      const password = String(req.body?.password || '');

      if (!email || !password) {
        return res.status(400).json({
          code: 'CREDENTIALS_REQUIRED',
          title: 'Validation Error',
          message: 'Email and password are required',
        });
      }

      const user = await repo.getUserByEmail(email);
      if (!user || user.is_active === false || !verifyPassword(password, user)) {
        return res.status(401).json({
          code: 'INVALID_CREDENTIALS',
          title: 'Login Failed',
          message: 'Invalid email or password',
        });
      }

      const claims = {
        sub: user.email,
        email: user.email,
        name: user.name || user.email,
        role: user.role || 'admin',
        org_id: user.org_id || 'org-1',
      };
      const token = signJwt(claims, { secret, expiresInSeconds });
      return res.json({
        token,
        token_type: 'Bearer',
        expires_in: expiresInSeconds,
        user: {
          email: claims.email,
          name: claims.name,
          role: claims.role,
          org_id: claims.org_id,
        },
      });
    } catch (err) {
      return res.status(500).json({
        code: 'AUTH_ERROR',
        title: 'Authentication Error',
        message: err?.message || 'Unable to authenticate user',
      });
    }
  };
}

/**
 * Express middleware enforcing a valid Bearer JWT on `/gst/v1/*` routes and populating `req.orgId`.
 */
export function createJwtAuthMiddleware({ secret } = {}) {
  return (req, res, next) => {
    const authHeader = req.headers.authorization || '';
    const bearer = /^Bearer\s+(.+)$/i.exec(authHeader)?.[1];
    const token = bearer || (typeof req.query?.token === 'string' ? req.query.token : '');

    if (!token) {
      return res.status(401).json({
        code: 'UNAUTHORIZED',
        title: 'Authentication Required',
        message: 'Missing Authorization Bearer token',
      });
    }

    const claims = verifyJwt(token, { secret });
    if (!claims) {
      return res.status(401).json({
        code: 'UNAUTHORIZED',
        title: 'Session Expired',
        message: 'Invalid or expired JWT token. Please log in again.',
      });
    }

    req.orgId = claims.org_id || 'org-1';
    req.user = claims;
    return next();
  };
}

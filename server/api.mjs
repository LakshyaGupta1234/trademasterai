import crypto from 'node:crypto';
import { db } from './database.mjs';
import { handleIbkrApi } from './ibkr.mjs';

const SESSION_MS = 12 * 60 * 60 * 1000;
const COOKIE_NAME = 'trademind_session';
const loginFailures = new Map();

function randomId() {
  return crypto.randomBytes(16).toString('hex');
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

function verifyPassword(password, stored) {
  if (!stored || !stored.startsWith('scrypt$')) return false;
  const [, salt, expected] = stored.split('$');
  const actual = crypto.scryptSync(password, salt, 64).toString('hex');
  const expectedBuffer = Buffer.from(expected, 'hex');
  const actualBuffer = Buffer.from(actual, 'hex');
  return expectedBuffer.length === actualBuffer.length &&
    crypto.timingSafeEqual(expectedBuffer, actualBuffer);
}

function parseCookies(req) {
  const out = {};
  for (const pair of (req.headers?.cookie || '').split(';')) {
    const index = pair.indexOf('=');
    if (index < 0) continue;
    const key = pair.slice(0, index).trim();
    const value = pair.slice(index + 1).trim();
    if (key) out[key] = decodeURIComponent(value);
  }
  return out;
}

function setSessionCookie(res, sessionId, expiresAt) {
  const maxAge = Math.max(0, Math.floor((expiresAt - Date.now()) / 1000));
  res.setHeader('Set-Cookie',
    `${COOKIE_NAME}=${encodeURIComponent(sessionId)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}`);
}

function clearSessionCookie(res) {
  res.setHeader('Set-Cookie', `${COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`);
}

function getSession(req) {
  const sessionId = parseCookies(req)[COOKIE_NAME];
  if (!sessionId) return null;
  const row = db.prepare(`
    SELECT s.id, s.expires_at, u.id AS user_id, u.name, u.email, u.mfa_secret, u.created_at
    FROM sessions s
    JOIN users u ON u.id = s.user_id
    WHERE s.id = ? AND s.expires_at > ?
  `).get(sessionId, Date.now());
  if (!row) {
    db.prepare('DELETE FROM sessions WHERE id = ?').run(sessionId);
    return null;
  }
  return row;
}

function userJson(row) {
  return {
    id: row.user_id || row.id,
    name: row.name,
    email: row.email,
    mfaEnabled: Boolean(row.mfa_secret),
    createdAt: row.created_at,
  };
}

function readJson(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  return {};
}

function sendJson(res, status, value) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(value));
}

function currentState(userId) {
  const row = db.prepare('SELECT state_json FROM app_states WHERE user_id = ?').get(userId);
  return row ? JSON.parse(row.state_json) : null;
}

export default async function apiHandler(req, res) {
  const u = new URL(req.url, 'http://local');
  const path = u.pathname;
  const method = req.method || 'GET';

  res.setHeader('Cache-Control', 'no-store');

  if (path.startsWith('/api/broker/ibkr/')) {
    const host = String(req.headers?.host || '');
    let hostname = '';
    try { hostname = new URL(`http://${host}`).hostname; } catch {}
    if (!['localhost', '127.0.0.1', '[::1]'].includes(hostname)) {
      return sendJson(res, 403, { error: 'IBKR integration is available only through the local server' });
    }
    if (method === 'POST' && req.headers?.origin !== `http://${host}`) {
      return sendJson(res, 403, { error: 'Live orders must be submitted from the same local origin' });
    }
    const session = getSession(req);
    if (!session) return sendJson(res, 401, { error: 'sign in to the local TradeMind server first' });
    const brokerOwner = String(process.env.IBKR_OWNER_EMAIL || '').trim().toLowerCase();
    if (!brokerOwner) return sendJson(res, 503, { error: 'Set IBKR_OWNER_EMAIL to the authorized local TradeMind account before connecting IBKR' });
    if (session.email.toLowerCase() !== brokerOwner) {
      return sendJson(res, 403, { error: 'This local TradeMind account is not authorized for the configured IBKR connection' });
    }
    if (method === 'POST') {
      const state = currentState(session.user_id);
      if (state?.killSwitch) return sendJson(res, 423, { error: 'TradeMind kill switch is active; live order submission is blocked' });
      if (state?.lockout?.daily) return sendJson(res, 423, { error: 'TradeMind daily lockout is active; live order submission is blocked' });
    }
    return handleIbkrApi(req, res, path);
  }

  if (path === '/api/auth/register' && method === 'POST') {
    const body = readJson(req);
    const name = String(body.name || '').trim();
    const email = String(body.email || '').trim().toLowerCase();
    const password = String(body.password || '');
    if (!name || !email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return sendJson(res, 400, { error: 'name and valid email are required' });
    }
    if (password.length < 8) return sendJson(res, 400, { error: 'password must be at least 8 characters' });
    if (db.prepare('SELECT id FROM users WHERE email = ?').get(email)) {
      return sendJson(res, 409, { error: 'an account already exists for this email' });
    }

    const now = Date.now();
    const userId = randomId();
    db.prepare(`
      INSERT INTO users (id, name, email, password_hash, mfa_secret, created_at, updated_at)
      VALUES (?, ?, ?, ?, NULL, ?, ?)
    `).run(userId, name, email, hashPassword(password), now, now);

    const sessionId = randomId();
    const expiresAt = now + SESSION_MS;
    db.prepare(`
      INSERT INTO sessions (id, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)
    `).run(sessionId, userId, expiresAt, now);
    setSessionCookie(res, sessionId, expiresAt);

    return sendJson(res, 201, {
      ok: true,
      user: { id: userId, name, email, mfaEnabled: false, createdAt: now },
    });
  }

  if (path === '/api/auth/login' && method === 'POST') {
    const body = readJson(req);
    const email = String(body.email || '').trim().toLowerCase();
    const password = String(body.password || '');
    const failure = loginFailures.get(email);
    if (failure && failure.until > Date.now()) {
      return sendJson(res, 429, { error: 'too many attempts; try again later' });
    }
    const row = db.prepare(`
      SELECT id, name, email, password_hash, mfa_secret, created_at
      FROM users WHERE email = ?
    `).get(email);
    if (!row || !verifyPassword(password, row.password_hash)) {
      const nextCount = (failure?.count || 0) + 1;
      if (nextCount >= 5) {
        loginFailures.set(email, { count: 0, until: Date.now() + 5 * 60 * 1000 });
      } else {
        loginFailures.set(email, { count: nextCount, until: 0 });
      }
      return sendJson(res, 401, { error: 'invalid email or password' });
    }
    loginFailures.delete(email);

    const now = Date.now();
    const sessionId = randomId();
    const expiresAt = now + SESSION_MS;
    db.prepare(`
      INSERT INTO sessions (id, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)
    `).run(sessionId, row.id, expiresAt, now);
    setSessionCookie(res, sessionId, expiresAt);
    return sendJson(res, 200, { ok: true, user: userJson(row) });
  }

  if (path === '/api/auth/password' && method === 'POST') {
    const session = getSession(req);
    if (!session) return sendJson(res, 401, { error: 'not authenticated' });
    const body = readJson(req);
    const currentPassword = String(body.currentPassword || '');
    const newPassword = String(body.newPassword || '');
    if (newPassword.length < 8) return sendJson(res, 400, { error: 'new password must be at least 8 characters' });
    const row = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(session.user_id);
    if (!row || !verifyPassword(currentPassword, row.password_hash)) {
      return sendJson(res, 401, { error: 'current password is incorrect' });
    }
    const now = Date.now();
    db.prepare('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?')
      .run(hashPassword(newPassword), now, session.user_id);
    db.prepare('DELETE FROM sessions WHERE user_id = ? AND id != ?').run(session.user_id, parseCookies(req)[COOKIE_NAME]);
    return sendJson(res, 200, { ok: true });
  }

  if (path === '/api/auth/logout' && method === 'POST') {
    const sessionId = parseCookies(req)[COOKIE_NAME];
    if (sessionId) db.prepare('DELETE FROM sessions WHERE id = ?').run(sessionId);
    clearSessionCookie(res);
    return sendJson(res, 200, { ok: true });
  }

  if (path === '/api/auth/me' && method === 'GET') {
    const session = getSession(req);
    if (!session) return sendJson(res, 401, { error: 'not authenticated' });
    return sendJson(res, 200, {
      ok: true,
      user: userJson(session),
      state: currentState(session.user_id),
    });
  }

  if (path === '/api/state' && (method === 'GET' || method === 'PUT')) {
    const session = getSession(req);
    if (!session) return sendJson(res, 401, { error: 'not authenticated' });
    if (method === 'GET') {
      return sendJson(res, 200, { ok: true, state: currentState(session.user_id) });
    }
    const body = readJson(req);
    const state = body.state;
    if (!state || typeof state !== 'object' || Array.isArray(state)) {
      return sendJson(res, 400, { error: 'state must be a JSON object' });
    }
    db.prepare(`
      INSERT INTO app_states (user_id, state_json, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(user_id) DO UPDATE SET state_json = excluded.state_json, updated_at = excluded.updated_at
    `).run(session.user_id, JSON.stringify(state).slice(0, 10 * 1024 * 1024), Date.now());
    return sendJson(res, 200, { ok: true });
  }

  if (path === '/api/state' && method === 'DELETE') {
    const session = getSession(req);
    if (!session) return sendJson(res, 401, { error: 'not authenticated' });
    db.prepare('DELETE FROM app_states WHERE user_id = ?').run(session.user_id);
    return sendJson(res, 200, { ok: true });
  }

  return sendJson(res, 404, { error: 'api route not found' });
}

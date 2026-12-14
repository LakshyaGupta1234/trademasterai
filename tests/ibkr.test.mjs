import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trademind-ibkr-'));
process.env.TRADEMIND_DATA_DIR = tempDir;

const [{ validateOrder }, { default: apiHandler }, { db }] = await Promise.all([
  import('../server/ibkr.mjs'),
  import('../server/api.mjs'),
  import('../server/database.mjs'),
]);

after(() => {
  db.close();
  for (const file of ['trademind.sqlite', 'trademind.sqlite-shm', 'trademind.sqlite-wal']) {
    const target = path.join(tempDir, file);
    if (fs.existsSync(target)) fs.unlinkSync(target);
  }
  fs.rmdirSync(tempDir);
});

const cfg = { maxOrderUsd: 100 };
const validOrder = {
  intentId: 'intent_1234567890123456',
  accountId: 'U1234567',
  symbol: 'AAPL',
  conid: 265598,
  side: 'BUY',
  quantity: 2,
  limitPrice: 40,
  confirmation: 'SUBMIT LIVE LIMIT ORDER',
};

async function callApi(req) {
  const res = {
    headers: {},
    setHeader(name, value) { this.headers[name] = value; },
    end(value) { this.body = value; },
  };
  await apiHandler(req, res);
  return { status: res.statusCode, body: JSON.parse(res.body) };
}

test('validates a manually confirmed, capped IBKR limit order', () => {
  const order = validateOrder(validOrder, cfg);
  assert.equal(order.notional, 80);
  assert.equal(order.symbol, 'AAPL');
  assert.equal(order.side, 'BUY');
});

test('rejects live order requests without the explicit confirmation phrase', () => {
  assert.throws(() => validateOrder({ ...validOrder, confirmation: '' }, cfg), /confirmation is missing/);
});

test('rejects orders above the configured notional cap', () => {
  assert.throws(() => validateOrder({ ...validOrder, quantity: 3, limitPrice: 40 }, cfg), /per-order limit/);
});

test('rejects fractional quantities and non-stock contract identifiers', () => {
  assert.throws(() => validateOrder({ ...validOrder, quantity: 1.5 }, cfg), /whole number/);
  assert.throws(() => validateOrder({ ...validOrder, conid: 'abc' }, cfg), /verified stock contract/);
  assert.throws(() => validateOrder({ ...validOrder, accountId: 'DU123456' }, cfg), /paper accounts are not accepted/);
});

test('requires a local authenticated app session for IBKR status', async () => {
  const response = await callApi({
    url: '/api/broker/ibkr/status',
    method: 'GET',
    headers: { host: 'localhost:7777' },
  });
  assert.equal(response.status, 401);
});

test('rejects cross-origin IBKR order submissions', async () => {
  const response = await callApi({
    url: '/api/broker/ibkr/orders',
    method: 'POST',
    headers: { host: 'localhost:7777', origin: 'https://attacker.example' },
  });
  assert.equal(response.status, 403);
});

test('binds IBKR access to one configured local TradeMind user', async () => {
  process.env.IBKR_OWNER_EMAIL = 'authorized@example.test';
  const now = Date.now();
  db.prepare(`INSERT INTO users (id, name, email, password_hash, created_at, updated_at)
    VALUES ('ibkr-other-user', 'Test', 'other@example.test', 'unused', ?, ?)`).run(now, now);
  db.prepare('INSERT INTO sessions (id, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)')
    .run('ibkr-other-session', 'ibkr-other-user', now + 60000, now);

  const response = await callApi({
    url: '/api/broker/ibkr/status',
    method: 'GET',
    headers: {
      host: 'localhost:7777',
      cookie: 'trademind_session=ibkr-other-session',
    },
  });
  assert.equal(response.status, 403);
  assert.match(response.body.error, /not authorized/);
});

test('the app kill switch blocks live order routes on the server', async () => {
  const email = 'ibkr-owner@example.test';
  process.env.IBKR_OWNER_EMAIL = email;
  const now = Date.now();
  db.prepare(`INSERT INTO users (id, name, email, password_hash, created_at, updated_at)
    VALUES ('ibkr-test-user', 'Test', ?, 'unused', ?, ?)`).run(email, now, now);
  db.prepare('INSERT INTO sessions (id, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)')
    .run('ibkr-test-session', 'ibkr-test-user', now + 60000, now);
  db.prepare('INSERT INTO app_states (user_id, state_json, updated_at) VALUES (?, ?, ?)')
    .run('ibkr-test-user', JSON.stringify({ killSwitch: true }), now);

  const response = await callApi({
    url: '/api/broker/ibkr/orders',
    method: 'POST',
    headers: {
      host: 'localhost:7777',
      origin: 'http://localhost:7777',
      cookie: 'trademind_session=ibkr-test-session',
    },
    body: validOrder,
  });
  assert.equal(response.status, 423);
  assert.match(response.body.error, /kill switch is active/);
});

test('live submissions remain disabled unless explicitly enabled by the local server', async () => {
  const email = 'ibkr-disabled@example.test';
  process.env.IBKR_OWNER_EMAIL = email;
  delete process.env.IBKR_LIVE_ENABLED;
  const now = Date.now();
  db.prepare(`INSERT INTO users (id, name, email, password_hash, created_at, updated_at)
    VALUES ('ibkr-disabled-user', 'Test', ?, 'unused', ?, ?)`).run(email, now, now);
  db.prepare('INSERT INTO sessions (id, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)')
    .run('ibkr-disabled-session', 'ibkr-disabled-user', now + 60000, now);
  db.prepare('INSERT INTO app_states (user_id, state_json, updated_at) VALUES (?, ?, ?)')
    .run('ibkr-disabled-user', JSON.stringify({ killSwitch: false }), now);

  const response = await callApi({
    url: '/api/broker/ibkr/orders',
    method: 'POST',
    headers: {
      host: 'localhost:7777',
      origin: 'http://localhost:7777',
      cookie: 'trademind_session=ibkr-disabled-session',
    },
    body: validOrder,
  });
  assert.equal(response.status, 403);
  assert.match(response.body.error, /submission is disabled/);
});

import fs from 'node:fs';
import https from 'node:https';
import { URL } from 'node:url';
import { db } from './database.mjs';

const MAX_RESPONSE_BYTES = 1024 * 1024;
const API_COOKIE_NAME = 'api';

class IbkrError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.statusCode = statusCode;
  }
}

db.exec(`CREATE TABLE IF NOT EXISTS ibkr_order_intents (
  intent_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  symbol TEXT NOT NULL,
  conid INTEGER NOT NULL,
  side TEXT NOT NULL,
  quantity INTEGER NOT NULL,
  limit_price REAL NOT NULL,
  notional_usd REAL NOT NULL,
  status TEXT NOT NULL,
  broker_order_id TEXT,
  response_json TEXT,
  created_at INTEGER NOT NULL
)`);
db.exec('CREATE INDEX IF NOT EXISTS ibkr_order_intents_day_idx ON ibkr_order_intents(created_at, status)');

let orderQueue = Promise.resolve();

function config() {
  const rawUrl = process.env.IBKR_GATEWAY_URL || 'https://localhost:5000/v1/api';
  let gateway;
  try {
    gateway = new URL(rawUrl);
  } catch {
    throw new Error('IBKR_GATEWAY_URL must be a valid HTTPS URL');
  }
  if (gateway.protocol !== 'https:' ||
      !['localhost', '127.0.0.1', '[::1]'].includes(gateway.hostname) ||
      gateway.username || gateway.password || gateway.search || gateway.hash) {
    throw new Error('IBKR_GATEWAY_URL must use HTTPS on localhost');
  }
  gateway.pathname = gateway.pathname.replace(/\/+$/, '') || '/v1/api';
  const caPath = process.env.IBKR_GATEWAY_CA;
  const ca = caPath ? fs.readFileSync(caPath) : undefined;
  return {
    gateway,
    ca,
    liveEnabled: process.env.IBKR_LIVE_ENABLED === 'true',
    maxOrderUsd: positiveLimit(process.env.IBKR_MAX_ORDER_USD, 100),
    maxDailyUsd: positiveLimit(process.env.IBKR_MAX_DAILY_USD, 200),
  };
}

function positiveLimit(value, fallback) {
  if (value == null || value === '') return fallback;
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) {
    throw new Error('IBKR order limits must be positive numbers');
  }
  return number;
}

function apiCookie(req) {
  const cookie = req.headers?.cookie || '';
  for (const pair of cookie.split(';')) {
    const index = pair.indexOf('=');
    if (index < 0 || pair.slice(0, index).trim() !== API_COOKIE_NAME) continue;
    const value = pair.slice(index + 1).trim();
    return /^[A-Za-z0-9._~-]{1,512}$/.test(value) ? value : null;
  }
  return null;
}

function gatewayRequest(cfg, req, pathname, method = 'GET', body) {
  const url = new URL(cfg.gateway.pathname.replace(/\/$/, '') + pathname, cfg.gateway.origin);
  const cookie = apiCookie(req);
  const headers = { Accept: 'application/json' };
  if (cookie) headers.Cookie = `${API_COOKIE_NAME}=${cookie}`;
  let payload;
  if (body !== undefined) {
    payload = JSON.stringify(body);
    headers['Content-Type'] = 'application/json';
    headers['Content-Length'] = Buffer.byteLength(payload);
  }

  return new Promise((resolve, reject) => {
    const options = {
      protocol: 'https:',
      hostname: url.hostname,
      port: url.port || 443,
      path: url.pathname + url.search,
      method,
      headers,
      timeout: 8000,
      rejectUnauthorized: true,
    };
    if (cfg.ca) options.ca = cfg.ca;
    const request = https.request(url, options, (response) => {
      let raw = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => {
        raw += chunk;
        if (Buffer.byteLength(raw) > MAX_RESPONSE_BYTES) {
          response.destroy(new Error('IBKR response exceeded the size limit'));
        }
      });
      response.on('end', () => {
        let value;
        try {
          value = raw ? JSON.parse(raw) : {};
        } catch {
          return reject(new Error('IBKR Gateway returned invalid JSON'));
        }
        resolve({ status: response.statusCode || 502, value });
      });
      response.on('error', reject);
    });
    request.on('timeout', () => request.destroy(new Error('IBKR Gateway request timed out')));
    request.on('error', reject);
    if (payload) request.write(payload);
    request.end();
  });
}

function sendJson(res, status, value) {
  res.statusCode = status;
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(value));
}

function statusMessage(value) {
  if (value && typeof value === 'object' && typeof value.message === 'string') return value.message;
  if (value && typeof value === 'object' && typeof value.error === 'string') return value.error;
  return 'IBKR Gateway request failed';
}

async function brokerageStatus(cfg, req) {
  const response = await gatewayRequest(cfg, req, '/iserver/auth/status');
  if (response.status < 200 || response.status >= 300) {
    throw new Error(statusMessage(response.value));
  }
  const value = response.value || {};
  return {
    connected: value.connected === true,
    authenticated: value.authenticated === true,
    established: value.authenticated === true && value.connected === true && value.established === true,
    competing: value.competing === true,
  };
}

async function accounts(cfg, req) {
  const response = await gatewayRequest(cfg, req, '/portfolio/accounts');
  if (response.status < 200 || response.status >= 300 || !Array.isArray(response.value)) {
    throw new Error(statusMessage(response.value));
  }
  return response.value.map((account) => ({
    id: String(account.accountId || account.id || ''),
    name: String(account.accountTitle || account.displayName || account.accountId || account.id || ''),
    paper: /^DU/i.test(String(account.accountId || account.id || '')),
  })).filter((account) => account.id);
}

function accountPath(accountId, suffix) {
  return `/iserver/account/${encodeURIComponent(accountId)}/${suffix}`;
}

async function ensureEstablished(cfg, req) {
  const status = await brokerageStatus(cfg, req);
  if (!status.established) {
    throw new IbkrError(409, 'IBKR brokerage session is not established. Sign in to Client Portal Gateway and complete any required 2FA.');
  }
  return status;
}

async function lookupContracts(cfg, req, symbol) {
  const response = await gatewayRequest(cfg, req, '/iserver/secdef/search', 'POST', {
    symbol,
    name: true,
    secType: 'STK',
  });
  if (response.status < 200 || response.status >= 300 || !Array.isArray(response.value)) {
    throw new Error(statusMessage(response.value));
  }
  return response.value.filter((contract) =>
    String(contract.symbol || '').toUpperCase() === symbol &&
    Array.isArray(contract.sections) &&
    contract.sections.some((section) => section.secType === 'STK' && isUsExchange(section.exchange))
  ).map((contract) => ({
    conid: Number(contract.conid),
    symbol: String(contract.symbol),
    name: String(contract.companyName || contract.description || contract.symbol),
    exchanges: [...new Set(contract.sections
      .filter((section) => section.secType === 'STK')
      .map((section) => String(section.exchange || '').toUpperCase())
      .filter(isUsExchange))],
  })).filter((contract) => Number.isSafeInteger(contract.conid) && contract.conid > 0);
}

function isUsExchange(exchange) {
  return /^(NYSE(?:ARCA)?|NASDAQ|ARCA|BATS|IEX)(\.|$)/.test(String(exchange || '').toUpperCase());
}

export function validateOrder(body, cfg) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new IbkrError(400, 'Order details are required');
  const intentId = String(body.intentId || '');
  if (!/^[A-Za-z0-9_-]{16,80}$/.test(intentId)) throw new IbkrError(400, 'A unique order confirmation ID is required');
  const accountId = String(body.accountId || '');
  if (!/^[A-Za-z0-9._-]{1,32}$/.test(accountId)) throw new IbkrError(400, 'Invalid IBKR account');
  if (/^DU/i.test(accountId)) throw new IbkrError(403, 'IBKR paper accounts are not accepted by the live-order endpoint');
  const symbol = String(body.symbol || '').toUpperCase();
  if (!/^[A-Z0-9.-]{1,16}$/.test(symbol)) throw new IbkrError(400, 'Invalid US stock symbol');
  const conid = Number(body.conid);
  if (!Number.isSafeInteger(conid) || conid <= 0) throw new IbkrError(400, 'Choose a verified stock contract');
  const side = body.side;
  if (side !== 'BUY' && side !== 'SELL') throw new IbkrError(400, 'Order side must be BUY or SELL');
  const quantity = Number(body.quantity);
  if (!Number.isSafeInteger(quantity) || quantity <= 0 || quantity > 10000) {
    throw new IbkrError(400, 'Quantity must be a whole number between 1 and 10,000 shares');
  }
  const limitPrice = Number(body.limitPrice);
  if (!Number.isFinite(limitPrice) || limitPrice <= 0 || limitPrice > 1000000) {
    throw new IbkrError(400, 'A valid positive limit price is required');
  }
  const notional = limitPrice * quantity;
  if (!Number.isFinite(notional) || notional > cfg.maxOrderUsd) {
    throw new IbkrError(400, `Order value exceeds the configured per-order limit of $${cfg.maxOrderUsd.toFixed(2)}`);
  }
  if (body.confirmation !== 'SUBMIT LIVE LIMIT ORDER') {
    throw new IbkrError(400, 'Live order confirmation is missing');
  }
  return { intentId, accountId, symbol, conid, side, quantity, limitPrice, notional };
}

async function verifySellPosition(cfg, req, order) {
  if (order.side !== 'SELL') return;
  const response = await gatewayRequest(cfg, req, `/portfolio/${encodeURIComponent(order.accountId)}/positions/0`);
  if (response.status < 200 || response.status >= 300 || !Array.isArray(response.value)) {
    throw new IbkrError(409, 'Could not verify available IBKR shares; sell order blocked');
  }
  const position = response.value.find((row) => Number(row.conid) === order.conid);
  if (!position || Number(position.position) < order.quantity) {
    throw new IbkrError(409, 'Sell order exceeds the verified long position; short selling is disabled');
  }
}

function dayStartUtc() {
  const now = new Date();
  return Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
}

async function placeOrder(cfg, req, body) {
  if (!cfg.liveEnabled) throw new IbkrError(403, 'Live order submission is disabled. Set IBKR_LIVE_ENABLED=true only after completing local setup.');
  const order = validateOrder(body, cfg);
  const prior = db.prepare('SELECT status, response_json FROM ibkr_order_intents WHERE intent_id = ?')
    .get(order.intentId);
  if (prior) {
    return {
      alreadyProcessed: true,
      status: prior.status,
      result: prior.response_json ? JSON.parse(prior.response_json) : null,
    };
  }

  const status = await ensureEstablished(cfg, req);
  if (!status.established) throw new Error('IBKR brokerage session is not ready');
  const availableAccounts = await accounts(cfg, req);
  if (!availableAccounts.some((account) => account.id === order.accountId)) {
    throw new IbkrError(403, 'Selected account is not available in the active IBKR session');
  }
  const contracts = await lookupContracts(cfg, req, order.symbol);
  if (!contracts.some((contract) => contract.conid === order.conid)) {
    throw new IbkrError(400, 'The selected contract does not match the requested US stock symbol');
  }
  await verifySellPosition(cfg, req, order);

  const duplicate = db.prepare(`SELECT intent_id FROM ibkr_order_intents
    WHERE account_id = ? AND conid = ? AND side = ? AND quantity = ? AND limit_price = ?
      AND created_at >= ? AND status IN ('SUBMITTING', 'SUBMITTED', 'UNKNOWN', 'NEEDS_REVIEW')
    LIMIT 1`).get(order.accountId, order.conid, order.side, order.quantity, order.limitPrice, Date.now() - 60000);
  if (duplicate) throw new IbkrError(409, 'Matching live order submitted recently; verify Client Portal before trying again');

  const start = dayStartUtc();
  const spent = db.prepare(`SELECT COALESCE(SUM(notional_usd), 0) AS total
    FROM ibkr_order_intents
    WHERE created_at >= ? AND status IN ('SUBMITTING', 'SUBMITTED', 'UNKNOWN', 'NEEDS_REVIEW')`).get(start).total;
  if (spent + order.notional > cfg.maxDailyUsd) {
    throw new IbkrError(429, `Order would exceed the configured daily submission limit of $${cfg.maxDailyUsd.toFixed(2)}`);
  }

  db.prepare(`INSERT INTO ibkr_order_intents
    (intent_id, account_id, symbol, conid, side, quantity, limit_price, notional_usd, status, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'SUBMITTING', ?)`)
    .run(order.intentId, order.accountId, order.symbol, order.conid, order.side,
      order.quantity, order.limitPrice, order.notional, Date.now());

  let response;
  try {
    response = await gatewayRequest(cfg, req, accountPath(order.accountId, 'orders'), 'POST', [{
      conid: order.conid,
      side: order.side,
      orderType: 'LMT',
      price: order.limitPrice,
      quantity: order.quantity,
      tif: 'DAY',
    }]);
  } catch (error) {
    db.prepare("UPDATE ibkr_order_intents SET status = 'UNKNOWN' WHERE intent_id = ?").run(order.intentId);
    throw new Error('IBKR order response was not received. Its status is uncertain; check Client Portal before retrying.');
  }

  const value = response.value;
  if (response.status < 200 || response.status >= 300) {
    db.prepare("UPDATE ibkr_order_intents SET status = 'REJECTED', response_json = ? WHERE intent_id = ?")
      .run(JSON.stringify({ error: statusMessage(value) }), order.intentId);
    throw new Error(statusMessage(value));
  }

  const replyMessages = Array.isArray(value) ? value.filter((item) => item && item.id && item.message) : [];
  if (replyMessages.length) {
    const result = {
      needsReview: true,
      messages: replyMessages.map((item) => ({
        id: String(item.id),
        message: Array.isArray(item.message) ? item.message.map(String) : [String(item.message)],
      })),
    };
    db.prepare("UPDATE ibkr_order_intents SET status = 'NEEDS_REVIEW', response_json = ? WHERE intent_id = ?")
      .run(JSON.stringify(result), order.intentId);
    return result;
  }

  const orderId = Array.isArray(value) ? value[0]?.order_id : value?.order_id;
  const result = {
    submitted: Boolean(orderId),
    orderId: orderId == null ? null : String(orderId),
    orderStatus: Array.isArray(value) ? value[0]?.order_status || null : value?.order_status || null,
  };
  if (!result.submitted) {
    db.prepare("UPDATE ibkr_order_intents SET status = 'UNKNOWN', response_json = ? WHERE intent_id = ?")
      .run(JSON.stringify(result), order.intentId);
    return { ...result, warning: 'No order ID was returned. Verify the order in Client Portal before retrying.' };
  }
  db.prepare("UPDATE ibkr_order_intents SET status = 'SUBMITTED', broker_order_id = ?, response_json = ? WHERE intent_id = ?")
    .run(result.orderId, JSON.stringify(result), order.intentId);
  return result;
}

export async function handleIbkrApi(req, res, pathname) {
  let cfg;
  try {
    cfg = config();
  } catch (error) {
    return sendJson(res, 503, { error: error.message });
  }

  try {
    if (pathname === '/api/broker/ibkr/status' && req.method === 'GET') {
      const session = await brokerageStatus(cfg, req);
      const linkedAccounts = session.established ? await accounts(cfg, req) : [];
      return sendJson(res, 200, {
        configured: true,
        gateway: cfg.gateway.origin,
        liveEnabled: cfg.liveEnabled,
        limits: { perOrderUsd: cfg.maxOrderUsd, perDayUsd: cfg.maxDailyUsd },
        session,
        accounts: linkedAccounts,
      });
    }

    if (pathname === '/api/broker/ibkr/contracts' && req.method === 'GET') {
      const session = await ensureEstablished(cfg, req);
      if (!session.established) return sendJson(res, 409, { error: 'IBKR brokerage session is not ready' });
      const url = new URL(req.url, 'http://localhost');
      const symbol = String(url.searchParams.get('symbol') || '').toUpperCase();
      if (!/^[A-Z0-9.-]{1,16}$/.test(symbol)) return sendJson(res, 400, { error: 'Enter a valid US stock symbol' });
      return sendJson(res, 200, { contracts: await lookupContracts(cfg, req, symbol) });
    }

    if (pathname === '/api/broker/ibkr/orders' && req.method === 'POST') {
      let result;
      const current = orderQueue;
      orderQueue = new Promise((resolve) => { result = resolve; });
      try {
        await current;
        const value = await placeOrder(cfg, req, req.body);
        return sendJson(res, 200, value);
      } finally {
        result();
      }
    }

    return sendJson(res, 404, { error: 'IBKR route not found' });
  } catch (error) {
    return sendJson(res, error.statusCode || 502, { error: error.message || 'IBKR request failed' });
  }
}

'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const HOST = process.env.HOST || '0.0.0.0';
const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(__dirname, 'data');
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const INBOX_FILE = path.join(DATA_DIR, 'inbox.json');
const BACKUP_DIR = path.join(DATA_DIR, 'backups');
const APP_PASSWORD = String(process.env.APP_PASSWORD || '');
const VERIFY_TOKEN = String(process.env.VERIFY_TOKEN || '');
const APP_SECRET = String(process.env.APP_SECRET || '');
const WHATSAPP_TOKEN = String(process.env.WHATSAPP_TOKEN || '');
const PHONE_NUMBER_ID = String(process.env.PHONE_NUMBER_ID || '');
const APP_FILE = path.join(__dirname, 'app.html');

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(BACKUP_DIR, { recursive: true });

let state = { v: 0, data: null };
let inbox = [];
let writeQueue = Promise.resolve();
const failedPins = new Map();

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') console.error(`Could not read ${file}:`, error.message);
    return fallback;
  }
}

function atomicWrite(file, value) {
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(value, null, 2));
  fs.renameSync(temp, file);
}

state = readJson(STATE_FILE, state);
inbox = readJson(INBOX_FILE, []);
if (!Array.isArray(inbox)) inbox = [];
if (!Number.isInteger(state.v)) state.v = 0;

function ymd(date = new Date()) {
  const d = new Date(date);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function backupState() {
  try {
    atomicWrite(path.join(BACKUP_DIR, `${ymd()}.json`), state);
  } catch (error) {
    console.error('Could not create daily backup:', error.message);
  }
}

backupState();

function sendJson(res, status, value, extraHeaders = {}) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

function readBody(req, limit = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > limit) {
        reject(Object.assign(new Error('request too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function authorized(req) {
  if (!APP_PASSWORD) return true;
  return decodeURIComponent(String(req.headers['x-pin'] || '')) === APP_PASSWORD;
}

function rejectPin(req, res) {
  const ip = req.socket.remoteAddress || 'unknown';
  const record = failedPins.get(ip) || { count: 0, until: 0 };
  if (record.until > Date.now()) {
    sendJson(res, 429, { error: 'too many attempts' });
    return false;
  }
  record.count += 1;
  if (record.count >= 5) {
    record.until = Date.now() + 5 * 60 * 1000;
    record.count = 0;
  }
  failedPins.set(ip, record);
  sendJson(res, 401, { error: 'password required' });
  return false;
}

function validWebhookSignature(rawBody, signature) {
  if (!APP_SECRET) return true;
  if (!signature || !signature.startsWith('sha256=')) return false;
  const actual = crypto.createHmac('sha256', APP_SECRET).update(rawBody).digest('hex');
  let supplied;
  try {
    supplied = Buffer.from(signature.slice(7), 'hex');
  } catch (_) {
    return false;
  }
  const expected = Buffer.from(actual, 'hex');
  return supplied.length === expected.length && crypto.timingSafeEqual(supplied, expected);
}

async function sendWhatsAppReply(phone, text) {
  if (!WHATSAPP_TOKEN || !PHONE_NUMBER_ID || !phone) return;
  const url = `https://graph.facebook.com/v21.0/${encodeURIComponent(PHONE_NUMBER_ID)}/messages`;
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${WHATSAPP_TOKEN}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      to: phone,
      type: 'text',
      text: { preview_url: false, body: text },
    }),
  });
  if (!response.ok) {
    const detail = await response.text();
    console.error(`WhatsApp reply failed (${response.status}): ${detail}`);
  }
}

function extractWhatsAppMessages(payload) {
  const result = [];
  for (const entry of payload.entry || []) {
    for (const change of entry.changes || []) {
      const value = change.value || {};
      for (const message of value.messages || []) {
        if (message.type !== 'text') continue;
        const contact = (value.contacts || []).find(c => c.wa_id === message.from);
        result.push({
          id: message.id,
          name: contact && contact.profile ? contact.profile.name : '',
          phone: message.from,
          text: message.text && typeof message.text.body === 'string' ? message.text.body : '',
          at: message.timestamp ? Number(message.timestamp) * 1000 : Date.now(),
        });
      }
    }
  }
  return result;
}

async function handleApi(req, res, url) {
  if (url.pathname === '/api/state' && req.method === 'GET') {
    return sendJson(res, 200, state);
  }

  if (url.pathname === '/api/state' && req.method === 'PUT') {
    let raw;
    try {
      raw = await readBody(req);
    } catch (error) {
      return sendJson(res, error.status || 400, { error: error.message });
    }
    let body;
    try {
      body = JSON.parse(raw.toString('utf8'));
    } catch (_) {
      return sendJson(res, 400, { error: 'invalid JSON' });
    }
    if (!body || !Number.isInteger(body.v) || !body.data) {
      return sendJson(res, 400, { error: 'invalid state' });
    }
    if (body.v !== state.v) return sendJson(res, 409, { error: 'version conflict' });

    await (writeQueue = writeQueue.then(() => {
      if (body.v !== state.v) return;
      state = { v: state.v + 1, data: body.data };
      atomicWrite(STATE_FILE, state);
      backupState();
    }));
    return sendJson(res, 200, { ok: true, v: state.v });
  }

  if (url.pathname === '/api/inbox' && req.method === 'GET') {
    return sendJson(res, 200, inbox);
  }

  if (url.pathname === '/api/inbox/ack' && req.method === 'POST') {
    let raw;
    try {
      raw = await readBody(req);
    } catch (error) {
      return sendJson(res, error.status || 400, { error: error.message });
    }
    let body;
    try {
      body = JSON.parse(raw.toString('utf8'));
    } catch (_) {
      return sendJson(res, 400, { error: 'invalid JSON' });
    }
    const ids = new Set(Array.isArray(body.ids) ? body.ids : []);
    inbox = inbox.filter(item => !ids.has(item.id));
    await (writeQueue = writeQueue.then(() => atomicWrite(INBOX_FILE, inbox)));
    return sendJson(res, 200, { ok: true });
  }

  sendJson(res, 404, { error: 'not found' });
}

async function handleWebhook(req, res, url) {
  if (req.method === 'GET') {
    const mode = url.searchParams.get('hub.mode');
    const token = url.searchParams.get('hub.verify_token');
    const challenge = url.searchParams.get('hub.challenge');
    if (mode === 'subscribe' && token && (!VERIFY_TOKEN || token === VERIFY_TOKEN) && challenge !== null) {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end(challenge);
      return;
    }
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  if (req.method !== 'POST') {
    res.writeHead(405);
    res.end('Method not allowed');
    return;
  }

  let raw;
  try {
    raw = await readBody(req);
  } catch (error) {
    res.writeHead(error.status || 400);
    res.end(error.message);
    return;
  }

  if (!validWebhookSignature(raw, req.headers['x-hub-signature-256'])) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  let payload;
  try {
    payload = JSON.parse(raw.toString('utf8'));
  } catch (_) {
    res.writeHead(400);
    res.end('Invalid JSON');
    return;
  }

  const messages = extractWhatsAppMessages(payload);
  if (messages.length) {
    const existing = new Set(inbox.map(item => item.id));
    for (const message of messages) {
      if (existing.has(message.id)) continue;
      inbox.unshift(message);
      existing.add(message.id);
    }
    await (writeQueue = writeQueue.then(() => atomicWrite(INBOX_FILE, inbox)));
  }

  res.writeHead(200, { 'content-type': 'text/plain' });
  res.end('EVENT_RECEIVED');

  for (const message of messages) {
    sendWhatsAppReply(
      message.phone,
      'Thanks! Your order is ready for the shop to check. Stock will be updated only after the bill is saved.'
    ).catch(error => console.error('WhatsApp reply error:', error.message));
  }
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

    if (url.pathname === '/webhook') {
      await handleWebhook(req, res, url);
      return;
    }

    if (url.pathname === '/api/' || url.pathname.startsWith('/api/')) {
      if (!authorized(req)) {
        rejectPin(req, res);
        return;
      }
      await handleApi(req, res, url);
      return;
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405);
      res.end('Method not allowed');
      return;
    }

    if (url.pathname === '/' || url.pathname === '/app.html') {
      let html = fs.readFileSync(APP_FILE, 'utf8');
      html = html.replace('<script>', '<script>window.SHOP_SERVER=true;</script>\n<script>');
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-cache',
        'content-length': Buffer.byteLength(html),
      });
      if (req.method === 'HEAD') res.end();
      else res.end(html);
      return;
    }

    res.writeHead(404);
    res.end('Not found');
  } catch (error) {
    console.error(error);
    if (!res.headersSent) sendJson(res, 500, { error: 'internal server error' });
    else res.end();
  }
});

server.listen(PORT, HOST, () => {
  console.log(`Dukaan shop manager listening on http://${HOST}:${PORT}`);
  if (!APP_PASSWORD) console.warn('WARNING: APP_PASSWORD is not set; the app is not password protected.');
  if (!VERIFY_TOKEN) console.warn('WARNING: VERIFY_TOKEN is not set; WhatsApp verification is not restricted.');
});

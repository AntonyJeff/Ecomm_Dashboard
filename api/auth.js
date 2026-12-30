import { google } from 'googleapis';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';

const __dirname = dirname(fileURLToPath(import.meta.url));
const USERS_FILE = join(__dirname, '..', 'data', 'users.json');
const LOCAL_SECRET_FILE = join(__dirname, '..', 'data', '.auth_secret');
const TOKEN_MAX_AGE = 86400;

// The HMAC signing secret is NEVER hardcoded in the repo (a committed secret is
// a public secret). Resolution order, cached per process after first read:
//   1. AUTH_SECRET env var, if set.
//   2. The `auth_config` tab (cell A1) of the Google Sheet -- generated and
//      stored there on first run. Keeps the secret out of the repo, needs no
//      env var, and survives serverless cold starts (unlike a per-start random).
//   3. Local dev with no Google creds: a gitignored data/.auth_secret file.
// If none can be established, signing fails closed (no token is issued/accepted)
// rather than silently falling back to a guessable value.
let cachedSecret = null;
async function getSigningSecret() {
  if (cachedSecret) return cachedSecret;
  if (process.env.AUTH_SECRET) { cachedSecret = process.env.AUTH_SECRET; return cachedSecret; }

  const g = await getSheetsClient();
  if (g) {
    try {
      const res = await g.sheets.spreadsheets.values.get({ spreadsheetId: g.sheetId, range: 'auth_config!A1' });
      const val = res.data.values?.[0]?.[0];
      if (val) { cachedSecret = String(val); return cachedSecret; }
    } catch {}
    // Not present yet -- generate once and persist to the sheet.
    const secret = crypto.randomBytes(32).toString('hex');
    try {
      const meta = await g.sheets.spreadsheets.get({ spreadsheetId: g.sheetId, fields: 'sheets.properties.title' });
      const tabs = (meta.data.sheets || []).map(s => s.properties.title);
      if (!tabs.includes('auth_config')) {
        await g.sheets.spreadsheets.batchUpdate({ spreadsheetId: g.sheetId, requestBody: { requests: [{ addSheet: { properties: { title: 'auth_config' } } }] } });
      }
      await g.sheets.spreadsheets.values.update({ spreadsheetId: g.sheetId, range: 'auth_config!A1', valueInputOption: 'RAW', requestBody: { values: [[secret]] } });
      cachedSecret = secret;
      return cachedSecret;
    } catch {}
  }

  // Local dev fallback: a persisted random secret file (gitignored).
  try {
    if (existsSync(LOCAL_SECRET_FILE)) { cachedSecret = readFileSync(LOCAL_SECRET_FILE, 'utf-8').trim(); return cachedSecret; }
    const secret = crypto.randomBytes(32).toString('hex');
    writeFileSync(LOCAL_SECRET_FILE, secret);
    cachedSecret = secret;
    return cachedSecret;
  } catch {}

  return null;
}

function getSheetsClient() {
  const email = process.env.GOOGLE_CLIENT_EMAIL;
  const key = process.env.GOOGLE_PRIVATE_KEY;
  if (!email || !key) return null;
  const auth = new google.auth.GoogleAuth({
    credentials: { client_email: email, private_key: key.replace(/\\n/g, '\n') },
    scopes: ['https://www.googleapis.com/auth/spreadsheets'],
  });
  return auth.getClient().then(client => ({
    sheets: google.sheets({ version: 'v4', auth: client }),
    sheetId: process.env.CLG_SHEET_ID,
  }));
}

async function readUsers() {
  try {
    const g = await getSheetsClient();
    if (g) {
      const res = await g.sheets.spreadsheets.values.get({
        spreadsheetId: g.sheetId,
        range: 'users',
        valueRenderOption: 'UNFORMATTED_VALUE',
      });
      const rows = res.data.values || [];
      if (rows.length < 2) return [];
      const headers = rows[0];
      return rows.slice(1).filter(r => r[0]).map(r => ({
        id: String(r[headers.indexOf('id')] || ''),
        name: String(r[headers.indexOf('name')] || ''),
        email: String(r[headers.indexOf('email')] || ''),
        role: String(r[headers.indexOf('role')] || 'admin'),
        pods: String(r[headers.indexOf('pods')] || '').split(',').map(p => p.trim()).filter(Boolean),
      }));
    }
  } catch {}
  if (existsSync(USERS_FILE)) return JSON.parse(readFileSync(USERS_FILE, 'utf-8'));
  return [];
}

async function writeUsers(users) {
  const g = await getSheetsClient();
  if (g) {
    const headers = ['id', 'name', 'email', 'role', 'pods'];
    const rows = [headers, ...users.map(u => [u.id, u.name, u.email, u.role, u.pods.join(',')])];
    await g.sheets.spreadsheets.values.update({
      spreadsheetId: g.sheetId,
      range: 'users',
      valueInputOption: 'RAW',
      requestBody: { values: rows },
    });
    await g.sheets.spreadsheets.values.clear({
      spreadsheetId: g.sheetId,
      range: `users!A${rows.length + 1}:E1000`,
    });
    return;
  }
  writeFileSync(USERS_FILE, JSON.stringify(users, null, 2));
}

function signToken(payload, secret) {
  const data = Buffer.from(JSON.stringify({ ...payload, exp: Math.floor(Date.now() / 1000) + TOKEN_MAX_AGE })).toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(data).digest('base64url');
  return data + '.' + sig;
}

function verifyToken(token, secret) {
  if (!token || !secret) return null;
  const [data, sig] = token.split('.');
  if (!data || !sig) return null;
  const expected = crypto.createHmac('sha256', secret).update(data).digest('base64url');
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expected);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) return null;
  try {
    const payload = JSON.parse(Buffer.from(data, 'base64url').toString());
    // A valid, unexpired exp is mandatory -- a token that simply omits exp must
    // NOT be treated as non-expiring.
    if (typeof payload.exp !== 'number' || payload.exp < Math.floor(Date.now() / 1000)) return null;
    return payload;
  } catch { return null; }
}

function getCookie(req, name) {
  return (req.headers.cookie || '')
    .split(';')
    .map(c => c.trim())
    .find(c => c.startsWith(name + '='))
    ?.slice(name.length + 1) || null;
}

async function getUser(req) {
  const secret = await getSigningSecret();
  return verifyToken(getCookie(req, 'abm_token'), secret);
}

// Exported for the data APIs (clg-regions/clg-spends) to enforce pod access
// server-side -- returns the authenticated user payload or null.
export async function getUserFromReq(req) {
  return getUser(req);
}

function parseBody(req) {
  return new Promise((resolve) => {
    if (req.body !== undefined) { resolve(req.body); return; }
    let raw = '';
    req.on('data', c => raw += c);
    req.on('end', () => { try { resolve(JSON.parse(raw)); } catch { resolve({}); } });
  });
}

function subPath(req) {
  const url = req.url || '';
  const m = url.match(/\/api\/auth\/?(.*)$/);
  const full = m ? m[1].split('?')[0] : '';
  return '/' + full;
}

export default async function handler(req, res) {
  const path = subPath(req);
  const method = req.method;

  if (path === '/login' && method === 'POST') {
    const { name, email } = await parseBody(req);
    if (!name || !email) return res.status(400).json({ error: 'Name and email are required' });
    const users = await readUsers();
    const user = users.find(u => u.email.toLowerCase() === email.toLowerCase() && u.name.toLowerCase() === name.toLowerCase());
    if (!user) return res.status(401).json({ error: 'User not found. Contact your admin for access.' });
    const secret = await getSigningSecret();
    if (!secret) return res.status(500).json({ error: 'Auth is not configured on this server (no signing secret available).' });
    const token = signToken({ id: user.id, name: user.name, email: user.email, role: user.role, pods: user.pods }, secret);
    res.setHeader('Set-Cookie', `abm_token=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${TOKEN_MAX_AGE}`);
    return res.json({ success: true, user: { id: user.id, name: user.name, email: user.email, role: user.role, pods: user.pods } });
  }

  if (path === '/logout' && method === 'POST') {
    res.setHeader('Set-Cookie', 'abm_token=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
    return res.json({ success: true });
  }

  if (path === '/me' && method === 'GET') {
    const user = await getUser(req);
    if (!user) return res.status(401).json({ error: 'Not authenticated' });
    return res.json({ user });
  }

  if (path === '/users' && method === 'GET') {
    const user = await getUser(req);
    if (!user) return res.status(401).json({ error: 'Not authenticated' });
    if (user.role !== 'super_admin') return res.status(403).json({ error: 'Forbidden' });
    return res.json({ users: await readUsers() });
  }

  if (path === '/users' && method === 'POST') {
    const user = await getUser(req);
    if (!user) return res.status(401).json({ error: 'Not authenticated' });
    if (user.role !== 'super_admin') return res.status(403).json({ error: 'Forbidden' });
    const { name, email, role, pods } = await parseBody(req);
    if (!name || !email || !role || !pods || !pods.length) return res.status(400).json({ error: 'name, email, role, and pods are required' });
    if (!['super_admin', 'admin'].includes(role)) return res.status(400).json({ error: 'role must be super_admin or admin' });
    const users = await readUsers();
    if (users.find(u => u.email.toLowerCase() === email.toLowerCase())) return res.status(409).json({ error: 'A user with this email already exists' });
    const maxId = users.reduce((m, u) => Math.max(m, parseInt(u.id, 10) || 0), 0);
    const newUser = { id: String(maxId + 1), name, email, role, pods };
    users.push(newUser);
    await writeUsers(users);
    return res.json({ success: true, user: newUser });
  }

  const editMatch = path.match(/^\/users\/(.+)$/);
  if (editMatch && method === 'PUT') {
    const user = await getUser(req);
    if (!user) return res.status(401).json({ error: 'Not authenticated' });
    if (user.role !== 'super_admin') return res.status(403).json({ error: 'Forbidden' });
    const { name, email, role, pods } = await parseBody(req);
    const users = await readUsers();
    const idx = users.findIndex(u => u.id === editMatch[1]);
    if (idx === -1) return res.status(404).json({ error: 'User not found' });
    if (name) users[idx].name = name;
    if (email) {
      const dup = users.find(u => u.id !== editMatch[1] && u.email.toLowerCase() === email.toLowerCase());
      if (dup) return res.status(409).json({ error: 'A user with this email already exists' });
      users[idx].email = email;
    }
    if (role && ['super_admin', 'admin'].includes(role)) users[idx].role = role;
    if (pods && pods.length) users[idx].pods = pods;
    await writeUsers(users);
    return res.json({ success: true, user: users[idx] });
  }

  if (editMatch && method === 'DELETE') {
    const user = await getUser(req);
    if (!user) return res.status(401).json({ error: 'Not authenticated' });
    if (user.role !== 'super_admin') return res.status(403).json({ error: 'Forbidden' });
    const users = await readUsers();
    const idx = users.findIndex(u => u.id === editMatch[1]);
    if (idx === -1) return res.status(404).json({ error: 'User not found' });
    if (users[idx].email.toLowerCase() === user.email.toLowerCase()) return res.status(400).json({ error: 'Cannot delete yourself' });
    users.splice(idx, 1);
    await writeUsers(users);
    return res.json({ success: true });
  }

  res.status(404).json({ error: 'Not found' });
}

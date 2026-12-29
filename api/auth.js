import { readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';

const __dirname = dirname(fileURLToPath(import.meta.url));
const USERS_FILE = join(__dirname, '..', 'data', 'users.json');
const TOKEN_SECRET = process.env.AUTH_SECRET || 'abm-dashboard-dev-secret-change-in-prod';
const TOKEN_MAX_AGE = 86400;

function readUsers() {
  return JSON.parse(readFileSync(USERS_FILE, 'utf-8'));
}
function writeUsers(users) {
  writeFileSync(USERS_FILE, JSON.stringify(users, null, 2));
}

function signToken(payload) {
  const data = Buffer.from(JSON.stringify({ ...payload, exp: Math.floor(Date.now() / 1000) + TOKEN_MAX_AGE })).toString('base64url');
  const sig = crypto.createHmac('sha256', TOKEN_SECRET).update(data).digest('base64url');
  return data + '.' + sig;
}

function verifyToken(token) {
  if (!token) return null;
  const [data, sig] = token.split('.');
  if (!data || !sig) return null;
  const expected = crypto.createHmac('sha256', TOKEN_SECRET).update(data).digest('base64url');
  if (sig !== expected) return null;
  try {
    const payload = JSON.parse(Buffer.from(data, 'base64url').toString());
    if (payload.exp && payload.exp < Math.floor(Date.now() / 1000)) return null;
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

function getUser(req) {
  return verifyToken(getCookie(req, 'abm_token'));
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
    const users = readUsers();
    const user = users.find(u => u.email.toLowerCase() === email.toLowerCase() && u.name.toLowerCase() === name.toLowerCase());
    if (!user) return res.status(401).json({ error: 'User not found. Contact your admin for access.' });
    const token = signToken({ id: user.id, name: user.name, email: user.email, role: user.role, pods: user.pods });
    res.setHeader('Set-Cookie', `abm_token=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${TOKEN_MAX_AGE}`);
    return res.json({ success: true, user: { id: user.id, name: user.name, email: user.email, role: user.role, pods: user.pods } });
  }

  if (path === '/logout' && method === 'POST') {
    res.setHeader('Set-Cookie', 'abm_token=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
    return res.json({ success: true });
  }

  if (path === '/me' && method === 'GET') {
    const user = getUser(req);
    if (!user) return res.status(401).json({ error: 'Not authenticated' });
    return res.json({ user });
  }

  if (path === '/users' && method === 'GET') {
    const user = getUser(req);
    if (!user) return res.status(401).json({ error: 'Not authenticated' });
    if (user.role !== 'super_admin') return res.status(403).json({ error: 'Forbidden' });
    return res.json({ users: readUsers() });
  }

  if (path === '/users' && method === 'POST') {
    const user = getUser(req);
    if (!user) return res.status(401).json({ error: 'Not authenticated' });
    if (user.role !== 'super_admin') return res.status(403).json({ error: 'Forbidden' });
    const { name, email, role, pods } = await parseBody(req);
    if (!name || !email || !role || !pods || !pods.length) return res.status(400).json({ error: 'name, email, role, and pods are required' });
    if (!['super_admin', 'admin'].includes(role)) return res.status(400).json({ error: 'role must be super_admin or admin' });
    const users = readUsers();
    if (users.find(u => u.email.toLowerCase() === email.toLowerCase())) return res.status(409).json({ error: 'A user with this email already exists' });
    const maxId = users.reduce((m, u) => Math.max(m, parseInt(u.id, 10) || 0), 0);
    const newUser = { id: String(maxId + 1), name, email, role, pods };
    users.push(newUser);
    try { writeUsers(users); } catch { return res.status(500).json({ error: 'Cannot save users in this environment. Use the local dev server to manage users.' }); }
    return res.json({ success: true, user: newUser });
  }

  const editMatch = path.match(/^\/users\/(.+)$/);
  if (editMatch && method === 'PUT') {
    const user = getUser(req);
    if (!user) return res.status(401).json({ error: 'Not authenticated' });
    if (user.role !== 'super_admin') return res.status(403).json({ error: 'Forbidden' });
    const { name, email, role, pods } = await parseBody(req);
    const users = readUsers();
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
    try { writeUsers(users); } catch { return res.status(500).json({ error: 'Cannot save users in this environment. Use the local dev server to manage users.' }); }
    return res.json({ success: true, user: users[idx] });
  }

  if (editMatch && method === 'DELETE') {
    const user = getUser(req);
    if (!user) return res.status(401).json({ error: 'Not authenticated' });
    if (user.role !== 'super_admin') return res.status(403).json({ error: 'Forbidden' });
    const users = readUsers();
    const idx = users.findIndex(u => u.id === editMatch[1]);
    if (idx === -1) return res.status(404).json({ error: 'User not found' });
    if (users[idx].email.toLowerCase() === user.email.toLowerCase()) return res.status(400).json({ error: 'Cannot delete yourself' });
    users.splice(idx, 1);
    try { writeUsers(users); } catch { return res.status(500).json({ error: 'Cannot save users in this environment. Use the local dev server to manage users.' }); }
    return res.json({ success: true });
  }

  res.status(404).json({ error: 'Not found' });
}

import { Router } from 'express';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';

const __dirname = dirname(fileURLToPath(import.meta.url));
const USERS_FILE = join(__dirname, '..', 'data', 'users.json');

function readUsers() {
  return JSON.parse(readFileSync(USERS_FILE, 'utf-8'));
}
function writeUsers(users) {
  writeFileSync(USERS_FILE, JSON.stringify(users, null, 2));
}

const sessions = new Map();

function requireAuth(req, res, next) {
  const token = req.headers.cookie
    ?.split(';')
    .map(c => c.trim())
    .find(c => c.startsWith('clg_token='))
    ?.slice('clg_token='.length);
  if (!token || !sessions.has(token)) {
    return res.status(401).json({ error: 'Not authenticated' });
  }
  req.user = sessions.get(token);
  next();
}

function requireSuperAdmin(req, res, next) {
  if (req.user.role !== 'super_admin') {
    return res.status(403).json({ error: 'Forbidden' });
  }
  next();
}

const router = Router();

router.post('/login', (req, res) => {
  const { name, email } = req.body || {};
  if (!name || !email) {
    return res.status(400).json({ error: 'Name and email are required' });
  }
  const users = readUsers();
  const user = users.find(
    u => u.email.toLowerCase() === email.toLowerCase() && u.name.toLowerCase() === name.toLowerCase()
  );
  if (!user) {
    return res.status(401).json({ error: 'User not found. Contact your admin for access.' });
  }
  const token = crypto.randomBytes(32).toString('hex');
  sessions.set(token, { id: user.id, name: user.name, email: user.email, role: user.role, pods: user.pods });
  res.setHeader('Set-Cookie', `clg_token=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=86400`);
  res.json({ success: true, user: { id: user.id, name: user.name, email: user.email, role: user.role, pods: user.pods } });
});

router.post('/logout', (req, res) => {
  const token = req.headers.cookie
    ?.split(';')
    .map(c => c.trim())
    .find(c => c.startsWith('clg_token='))
    ?.slice('clg_token='.length);
  if (token) sessions.delete(token);
  res.setHeader('Set-Cookie', 'clg_token=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
  res.json({ success: true });
});

router.get('/me', requireAuth, (req, res) => {
  res.json({ user: req.user });
});

router.get('/users', requireAuth, requireSuperAdmin, (req, res) => {
  res.json({ users: readUsers() });
});

router.post('/users', requireAuth, requireSuperAdmin, (req, res) => {
  const { name, email, role, pods } = req.body || {};
  if (!name || !email || !role || !pods || !pods.length) {
    return res.status(400).json({ error: 'name, email, role, and pods are required' });
  }
  if (!['super_admin', 'admin'].includes(role)) {
    return res.status(400).json({ error: 'role must be super_admin or admin' });
  }
  const users = readUsers();
  if (users.find(u => u.email.toLowerCase() === email.toLowerCase())) {
    return res.status(409).json({ error: 'A user with this email already exists' });
  }
  const maxId = users.reduce((m, u) => Math.max(m, parseInt(u.id, 10) || 0), 0);
  const newUser = { id: String(maxId + 1), name, email, role, pods };
  users.push(newUser);
  writeUsers(users);
  res.json({ success: true, user: newUser });
});

router.put('/users/:id', requireAuth, requireSuperAdmin, (req, res) => {
  const { name, email, role, pods } = req.body || {};
  const users = readUsers();
  const idx = users.findIndex(u => u.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'User not found' });

  if (name) users[idx].name = name;
  if (email) {
    const dup = users.find(u => u.id !== req.params.id && u.email.toLowerCase() === email.toLowerCase());
    if (dup) return res.status(409).json({ error: 'A user with this email already exists' });
    users[idx].email = email;
  }
  if (role && ['super_admin', 'admin'].includes(role)) users[idx].role = role;
  if (pods && pods.length) users[idx].pods = pods;

  writeUsers(users);
  res.json({ success: true, user: users[idx] });
});

router.delete('/users/:id', requireAuth, requireSuperAdmin, (req, res) => {
  const users = readUsers();
  const idx = users.findIndex(u => u.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'User not found' });
  if (users[idx].email.toLowerCase() === req.user.email.toLowerCase()) {
    return res.status(400).json({ error: 'Cannot delete yourself' });
  }
  users.splice(idx, 1);
  writeUsers(users);
  res.json({ success: true });
});

export default router;

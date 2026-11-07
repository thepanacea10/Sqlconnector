import { createHash, createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const COOKIE = 'teryaq_supplier_settlement';
const PATH = '/api/supplier-settlements';
const TTL = 30 * 24 * 60 * 60 * 1000;

export function hashSettlementSecret(secret) {
  const salt = randomBytes(16).toString('hex');
  return `scrypt:${salt}:${scryptSync(secret, salt, 32).toString('hex')}`;
}

export function createSettlementSecurity({ hash, origin, secureCookie = true, clock = Date.now, sessionFile }) {
  if (!/^scrypt:[a-f0-9]{32}:[a-f0-9]{64}$/.test(hash || '') || !/^https?:\/\//.test(origin || '')) {
    throw new Error('Settlement authorization is not configured.');
  }
  const [, salt, expected] = hash.split(':');
  const sessions = new Map();
  const attempts = new Map();
  const digest = value => createHash('sha256').update(value).digest('hex');
  const sign = value => createHmac('sha256', hash).update(origin).update('\n').update(value).digest('hex');
  // Persist only token digests. The signature also revokes remembered devices when authorization changes.
  if (sessionFile && fs.existsSync(sessionFile)) {
    if (fs.statSync(sessionFile).size > 512 * 1024) throw new Error('Invalid settlement session store.');
    const saved = JSON.parse(fs.readFileSync(sessionFile, 'utf8'));
    const signature = sign(saved.payload || '');
    if (/^[a-f0-9]{64}$/.test(saved.signature || '') && timingSafeEqual(Buffer.from(signature, 'hex'), Buffer.from(saved.signature, 'hex'))) {
      for (const row of JSON.parse(saved.payload)) {
        if (/^[a-f0-9]{64}$/.test(row.id) && /^[a-f0-9]{48}$/.test(row.csrf) && row.expiresAt > clock() && row.expiresAt <= clock() + TTL) {
          sessions.set(row.id, { csrf: row.csrf, expiresAt: row.expiresAt, minute: 0, count: 0 });
        }
      }
    }
  }
  const persist = () => {
    if (!sessionFile) return;
    fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
    const payload = JSON.stringify([...sessions].filter(([, s]) => s.expiresAt > clock()).map(([id, s]) => ({ id, csrf: s.csrf, expiresAt: s.expiresAt })));
    const temporary = `${sessionFile}.${randomBytes(8).toString('hex')}.tmp`;
    try {
      fs.writeFileSync(temporary, JSON.stringify({ payload, signature: sign(payload) }), { mode: 0o600, flag: 'wx' });
      fs.renameSync(temporary, sessionFile);
    } finally { if (fs.existsSync(temporary)) fs.unlinkSync(temporary); }
  };
  const cookie = (value, age) => `${COOKIE}=${value}; Path=${PATH}; HttpOnly; SameSite=Strict; Max-Age=${age}${secureCookie ? '; Secure' : ''}`;
  const deny = (res, status, code) => res.status(status).json({ success: false, code, message: 'غير مصرح بتنفيذ السداد.' });
  const sessionFor = req => {
    const id = String(req.headers.cookie || '').split(';').map(s => s.trim()).find(s => s.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);
    if (!/^[a-f0-9]{64}$/.test(id || '')) return null;
    const key = digest(id);
    const session = sessions.get(key);
    if (!session || session.expiresAt <= clock()) { sessions.delete(key); return null; }
    return { ...session, id: key };
  };
  function requireOrigin(req, res, next) {
    if (req.headers.origin !== origin) return deny(res, 403, 'ORIGIN_REJECTED');
    next();
  }
  function requireSession(req, res, next) {
    const session = sessionFor(req);
    if (!session) return deny(res, 401, 'UNAUTHENTICATED');
    const minute = Math.floor(clock() / 60000);
    const state = sessions.get(session.id);
    if (state.minute !== minute) { state.minute = minute; state.count = 0; }
    if (++state.count > 60) return deny(res, 429, 'RATE_LIMITED');
    if (req.method !== 'GET' && req.headers['x-settlement-csrf'] !== session.csrf) return deny(res, 403, 'CSRF_REJECTED');
    next();
  }
  function login(req, res) {
    const now = clock();
    for (const [key, value] of attempts) if (value.until <= now) attempts.delete(key);
    for (const [key, value] of sessions) if (value.expiresAt <= now) sessions.delete(key);
    // Use the socket peer, not untrusted forwarding headers.
    const ip = req.socket.remoteAddress;
    const entry = attempts.get(ip) || { failures: 0, until: now + 15 * 60000 };
    if (entry.failures >= 5) return deny(res, 429, 'RATE_LIMITED');
    const secret = req.body?.secret;
    const validFormat = typeof secret === 'string' && secret.length >= 12 && secret.length <= 200;
    if (!validFormat || !timingSafeEqual(scryptSync(secret, salt, 32), Buffer.from(expected, 'hex'))) {
      entry.failures++; attempts.set(ip, entry); return deny(res, 401, 'INVALID_CREDENTIAL');
    }
    const previous = sessionFor(req);
    if (sessions.size >= 500 && !previous) return deny(res, 429, 'RATE_LIMITED');
    const id = randomBytes(32).toString('hex'), csrf = randomBytes(24).toString('hex');
    if (previous) sessions.delete(previous.id);
    sessions.set(digest(id), { csrf, expiresAt: now + TTL, minute: 0, count: 0 });
    try { persist(); } catch {
      sessions.delete(digest(id));
      if (previous) sessions.set(previous.id, previous);
      return deny(res, 503, 'SESSION_STORAGE_UNAVAILABLE');
    }
    attempts.delete(ip);
    res.setHeader('Set-Cookie', cookie(id, TTL / 1000));
    res.json({ success: true, authenticated: true, csrf, expiresAt: new Date(now + TTL).toISOString() });
  }
  function session(req, res) {
    const s = sessionFor(req);
    res.json({ success: true, authenticated: Boolean(s), csrf: s?.csrf || null, expiresAt: s ? new Date(s.expiresAt).toISOString() : null });
  }
  function logout(req, res) {
    const s = sessionFor(req); if (s) sessions.delete(s.id);
    try { persist(); } catch {
      if (s) sessions.set(s.id, s);
      return deny(res, 503, 'SESSION_STORAGE_UNAVAILABLE');
    }
    res.setHeader('Set-Cookie', cookie('', 0)); res.json({ success: true });
  }
  return { requireOrigin, requireSession, login, session, logout };
}

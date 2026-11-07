import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { createSettlementSecurity, hashSettlementSecret } from '../backend/supplierSettlementSecurity.js';

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'teryaq-settlement-session-test-'));
const sessionFile = path.join(directory, 'sessions.json');
const secret = randomBytes(32).toString('hex');
const hash = hashSettlementSecret(secret);
const origin = 'https://settlement-test.invalid';
let now = Date.now();
const options = { hash, origin, sessionFile, clock: () => now };
const response = () => ({ statusCode: 200, headers: {}, status(code) { this.statusCode = code; return this; },
  json(body) { this.body = body; return this; }, setHeader(name, value) { this.headers[name] = value; } });
const request = (cookie = '', body = {}, extra = {}) => ({ body, method: 'POST', socket: { remoteAddress: 'test-peer' }, headers: { origin, cookie, ...extra } });
const login = security => { const res = response(); security.login(request('', { secret }), res); assert.equal(res.statusCode, 200); return res; };
const authenticated = (security, cookie) => { const res = response(); security.session(request(cookie), res); return res.body.authenticated; };

try {
  let security = createSettlementSecurity(options);
  const res = login(security);
  const cookie = res.headers['Set-Cookie'].split(';')[0];
  assert.match(res.headers['Set-Cookie'], /HttpOnly; SameSite=Strict; Max-Age=2592000; Secure/);
  const saved = fs.readFileSync(sessionFile, 'utf8');
  assert.ok(!saved.includes(secret) && !saved.includes(hash) && !saved.includes(cookie.split('=')[1]));
  now += 2 * 60 * 60 * 1000;
  security = createSettlementSecurity(options);
  assert.equal(authenticated(security, cookie), true);
  let accepted = false;
  security.requireSession(request(cookie, {}, { 'x-settlement-csrf': res.body.csrf }), response(), () => { accepted = true; });
  assert.equal(accepted, true);
  const csrfFailure = response(); security.requireSession(request(cookie), csrfFailure, () => assert.fail('Missing CSRF accepted'));
  assert.equal(csrfFailure.statusCode, 403);
  const originFailure = response(); security.requireOrigin(request(cookie, {}, { origin: 'https://other.invalid' }), originFailure, () => assert.fail('Invalid origin accepted'));
  assert.equal(originFailure.statusCode, 403);
  assert.equal(authenticated(createSettlementSecurity({ ...options, hash: hashSettlementSecret(secret) }), cookie), false);
  const changed = JSON.parse(saved); changed.signature = '0'.repeat(64); fs.writeFileSync(sessionFile, JSON.stringify(changed));
  assert.equal(authenticated(createSettlementSecurity(options), cookie), false);
  fs.writeFileSync(sessionFile, saved);
  security = createSettlementSecurity(options);
  const logout = response(); security.logout(request(cookie), logout); assert.equal(logout.statusCode, 200);
  assert.equal(authenticated(createSettlementSecurity(options), cookie), false);
  const newSession = login(security);
  now += 31 * 24 * 60 * 60 * 1000;
  assert.equal(authenticated(createSettlementSecurity(options), newSession.headers['Set-Cookie'].split(';')[0]), false);
  for (let i = 0; i < 5; i++) { const failed = response(); security.login(request('', { secret: 'invalid-test-only' }), failed); assert.equal(failed.statusCode, 401); }
  const limited = response(); security.login(request('', { secret }), limited); assert.equal(limited.statusCode, 429);
  const broken = createSettlementSecurity({ ...options, sessionFile: path.join(directory, 'not-a-directory', 'sessions.json') });
  fs.writeFileSync(path.join(directory, 'not-a-directory'), 'test');
  const failedStore = response(); broken.login(request('', { secret }), failedStore);
  assert.equal(failedStore.statusCode, 503); assert.equal(failedStore.headers['Set-Cookie'], undefined);
  console.log('PASS: 30-day cookie, restart restore, no stored credential/token, CSRF/origin, signature/reconfiguration revocation, durable logout, expiry, rate limit and fail-closed storage. No SQL access.');
} finally {
  if (path.dirname(directory) === os.tmpdir() && path.basename(directory).startsWith('teryaq-settlement-session-test-')) fs.rmSync(directory, { recursive: true });
}

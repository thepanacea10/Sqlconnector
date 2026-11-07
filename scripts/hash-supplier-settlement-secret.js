import { randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
import { hashSettlementSecret } from '../backend/supplierSettlementSecurity.js';

if (process.argv.includes('--self-test')) {
  const sample = randomBytes(24).toString('hex');
  const first = hashSettlementSecret(sample), second = hashSettlementSecret(sample);
  assert.match(first, /^scrypt:[a-f0-9]{32}:[a-f0-9]{64}$/);
  assert.notEqual(first, second);
  console.log('Authorization hasher self-test passed. No credential was saved.');
} else if (process.argv.includes('--stdin')) {
  const chunks = [];
  let bytes = 0;
  let buffer, secret = '';
  try {
    for await (const chunk of process.stdin) {
      bytes += chunk.length;
      if (bytes > 2048) throw Error('Authorization secret is too long.');
      chunks.push(chunk);
    }
    buffer = Buffer.concat(chunks);
    secret = buffer.toString('utf8');
    if (secret.length < 12 || secret.length > 200 || /[\r\n\0]/.test(secret)) throw Error('Use 12-200 characters on one line.');
    // stdout is captured privately by the local secure PowerShell prompt.
    process.stdout.write(hashSettlementSecret(secret));
  } catch {
    console.error('Authorization hashing failed. No credential was saved.');
    process.exitCode = 1;
  } finally {
    secret = '';
    buffer?.fill(0);
    for (const chunk of chunks) chunk.fill(0);
  }
} else {
  console.error('Use the secure local PowerShell setup. Do not pass a secret as an argument.');
  process.exitCode = 1;
}

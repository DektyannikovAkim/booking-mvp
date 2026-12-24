import { test } from 'node:test';
import assert from 'node:assert/strict';
import { signatureValid, webhookSignature } from '../src/webhooks.js';

test('webhook HMAC is deterministic; rejects tampering and malformed signatures', () => {
  const body = '{"event":"booking.created"}';
  const key = 'private-test-secret';
  const sig = webhookSignature(body, key);
  assert.match(sig, /^sha256=[0-9a-f]{64}$/);
  assert.equal(signatureValid(body, sig, key), true);
  assert.equal(signatureValid(`${body}x`, sig, key), false);
  assert.equal(signatureValid(body, sig, 'different-key'), false);
  assert.equal(signatureValid(body, 'sha256=x', key), false);
  assert.equal(signatureValid(body, undefined, key), false);
});

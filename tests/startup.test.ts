import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { once } from 'node:events';

async function launch(env: NodeJS.ProcessEnv) {
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const address = probe.address();
  assert.ok(address && typeof address !== 'string');
  await new Promise<void>(resolve => probe.close(() => resolve()));
  const child = spawn(process.execPath, ['dist/src/server.js'], {
    env: { PORT: String(address.port), DB_PATH: ':memory:', ...env }, timeout: 5000
  });
  let log = '';
  child.stdout.on('data', chunk => {
    log += chunk;
    if (log.includes('Booking MVP ready')) child.kill();
  });
  child.stderr.on('data', chunk => { log += chunk; });
  const [code] = await once(child, 'close');
  return { code, log };
}

test('CLI reports a loopback listener by default', async () => {
  const { log } = await launch({});
  assert.match(log, /ready at http:\/\/127\.0\.0\.1:/);
});

test('CLI requires explicit opt-in for network demo or production mode', async () => {
  for (const env of [{ HOST: '0.0.0.0' }, { NODE_ENV: 'production', WEBHOOK_SECRET: 's'.repeat(32) }]) {
    const { code, log } = await launch(env);
    assert.equal(code, 1);
    assert.match(log, /ALLOW_NETWORK_DEMO/);
  }
});

test('CLI rejects invalid configuration before starting the server', async () => {
  for (const env of [
    { PORT: '0' }, { HOST: 'bad-host' }, { DB_PATH: ' ' },
    { PUBLIC_BASE_URL: 'https://example.org/path' },
    { WEBHOOK_URL: 'http://example.org', WEBHOOK_SECRET: 's'.repeat(32) },
    { WEBHOOK_URL: 'https://example.org/webhook' }
  ]) {
    const { code, log } = await launch(env);
    assert.equal(code, 1, JSON.stringify(env));
    assert.doesNotMatch(log, /Booking MVP ready/);
  }
});

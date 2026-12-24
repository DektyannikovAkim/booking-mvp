// Exercise the real npm dev command without changing the working tree (macOS/Linux).
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, cpSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const probe = createServer().listen(0, '127.0.0.1');
await once(probe, 'listening');
const { port } = probe.address();
await new Promise(resolve => probe.close(resolve));
const cwd = mkdtempSync(join(tmpdir(), 'booking-dev-'));
let child;
try {
  for (const file of ['package.json', 'tsconfig.json', 'src', 'public', 'scripts']) {
    cpSync(file, join(cwd, file), { recursive: true });
  }
  symlinkSync(resolve('node_modules'), join(cwd, 'node_modules'), 'dir');
  writeFileSync(join(cwd, '.env'), 'DB_PATH=./dev-test.db\n');
  child = spawn('npm', ['run', 'dev'], {
    cwd, detached: true, stdio: 'inherit',
    env: { PATH: process.env.PATH, HOME: process.env.HOME, PORT: String(port) }
  });
  async function expectPage(path, marker) {
    for (let i = 0; i < 100; i++) {
      if (child.exitCode !== null) break;
      try {
        const response = await fetch('http://127.0.0.1:' + port + path, { signal: AbortSignal.timeout(500) });
        if ((await response.text()).includes(marker)) return;
      } catch { /* Server may be restarting. */ }
      await delay(100);
    }
    throw new Error('Missing dev response: ' + marker);
  }
  await expectPage('/health', 'booking-cto-mvp');
  const source = join(cwd, 'src/server.ts');
  writeFileSync(source, readFileSync(source, 'utf8').replace('booking-cto-mvp', 'dev-recompiled'));
  await expectPage('/health', 'dev-recompiled');
  appendFileSync(join(cwd, 'public/styles.css'), '\n/* dev-css-reloaded */');
  await expectPage('/styles.css', 'dev-css-reloaded');
  if (!existsSync(join(cwd, 'dev-test.db'))) throw new Error('.env not loaded');
  console.log('Dev smoke test passed');
} finally {
  if (child?.pid && child.exitCode === null) {
    const stopped = once(child, 'close');
    process.kill(-child.pid, 'SIGTERM');
    await stopped;
  }
  rmSync(cwd, { recursive: true, force: true });
}

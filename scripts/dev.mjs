/** Minimal, dependency-free development watcher for TS sources. */
import { watch } from 'node:fs';
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';

let server;
let compiling = false;
let queued = false;
let debounce;
let stopping = false;

async function runBuild() {
  return new Promise(resolveBuild => {
    const binary = resolve('node_modules/typescript/bin/tsc');
    const compiler = spawn(process.execPath, [binary, '--noEmitOnError', '-p', 'tsconfig.json', '--pretty', 'false'], { stdio: 'inherit' });
    compiler.on('error', error => { console.error('TypeScript compile failed:', error.message); resolveBuild(false); });
    compiler.on('exit', code => resolveBuild(code === 0));
  });
}

async function stopChild() {
  const child = server;
  server = undefined;
  if (!child || child.exitCode !== null) return;
  await new Promise(resolve => {
    child.once('exit', resolve);
    child.kill('SIGTERM');
  });
}

async function rebuild() {
  if (stopping) return;
  if (compiling) { queued = true; return; }
  compiling = true;
  try {
    const passed = await runBuild();
    if (passed && !stopping) {
      await stopChild();
      console.log('[dev] compiled successfully; starting server');
      server = spawn(process.execPath, ['--env-file-if-exists=.env', 'dist/src/server.js'], { stdio: 'inherit' });
    }
  } finally {
    compiling = false;
    if (queued) { queued = false; void rebuild(); }
  }
}

for (const folder of ['src', 'public']) {
  watch(resolve(folder), { recursive: true }, () => {
    clearTimeout(debounce);
    debounce = setTimeout(() => { void rebuild(); }, 180);
  });
}
const stop = () => { stopping = true; clearTimeout(debounce); server?.kill(); process.exit(0); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
void rebuild();

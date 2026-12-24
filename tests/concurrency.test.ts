import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { BookingStore } from '../src/db.js';

test('8 concurrent SQLite workers cannot overbook 2 group seats', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'booking-race-'));
  const path = join(directory, 'shared.sqlite');
  const store = new BookingStore(path, () => new Date('2026-12-24T09:00:00Z'));
  try {
    const { admin } = store.registerAdmin({ firstName: 'Анна', lastName: 'Петрова', phone: '+79990000001' });
    store.updateSchedule(admin.user_id, {
      mode: 'group', capacity: 2, timeZone: 'Europe/Moscow', days: [{ weekday: 5, start: 540, end: 720 }]
    });
    const results = await Promise.all(Array.from({ length: 8 }, (_, i) => new Promise<{ ok: boolean; code?: string }>((resolve, reject) => {
      const worker = new Worker(new URL('./race-worker.js', import.meta.url), { workerData: { path, slug: admin.slug, i } });
      worker.once('message', (message: { ok: boolean; code?: string }) => resolve(message));
      worker.once('error', reject);
      worker.once('exit', code => { if (code !== 0) reject(new Error(`Worker exited ${code}`)); });
    })));
    assert.equal(results.filter(result => result.ok).length, 2);
    assert.ok(results.filter(result => !result.ok).every(result => result.code === 'slot_full'));
    assert.equal(store.availability(admin.slug, '2026-12-25')[0]?.booked, 2);
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

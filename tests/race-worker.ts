import { parentPort, workerData } from 'node:worker_threads';
import { BookingStore } from '../src/db.js';

const input = workerData as { path: string; slug: string; i: number };
const store = new BookingStore(input.path, () => new Date('2026-12-24T09:00:00Z'));
try {
  const result = store.book({
    slug: input.slug, day: '2026-12-25', start: 540,
    firstName: 'Клиент', lastName: 'Тестовый', phone: `+7999001${String(input.i).padStart(6, '0')}`
  });
  parentPort?.postMessage({ ok: true, bookingId: result.bookingId });
} catch (error) {
  parentPort?.postMessage({ ok: false, code: (error as { code?: string }).code ?? 'error' });
} finally { store.close(); }

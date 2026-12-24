import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BookingStore } from '../src/db.js';
import { appointments, dashboard } from '../src/views.js';

const day = '2026-12-25';
const start = Date.parse(day + 'T06:00:00Z'); // 09:00 Moscow
const end = start + 3600000;
function fixture(path = ':memory:') {
  let now = start - 1;
  const store = new BookingStore(path, () => new Date(now));
  const { admin } = store.registerAdmin({ firstName: 'Анна', lastName: 'Иванова', phone: '+79990000001' });
  const schedule = (capacity: number, timeZone = 'Europe/Moscow') => store.updateSchedule(admin.user_id, {
    mode: capacity === 1 ? 'individual' : 'group', capacity, timeZone,
    days: [{ weekday: 5, start: 540, end: 720 }]
  });
  schedule(2);
  const book = (phone = '+79990000002', minute = 540) => store.book({
    slug: admin.slug, firstName: 'Иван', lastName: 'Петров', phone, day, start: minute
  });
  const visit = book();
  return { store, admin, visit, schedule, book, setTime: (time: number) => { now = time; } };
}

test('visit boundaries are identical in both accounts and cancellation stops at the start', t => {
  const { store, admin, visit, setTime } = fixture();
  t.after(() => store.close());
  for (const [time, status, label] of [
    [start - 1, 'active', 'Подтверждена'], [start, 'in_progress', 'Идёт визит'],
    [end - 1, 'in_progress', 'Идёт визит'], [end, 'completed', 'Завершена']
  ] as const) {
    setTime(time);
    const records = store.listCustomerBookings(visit.userId);
    assert.equal(records[0]?.status, status);
    assert.equal(store.getBooking(visit.bookingId)?.status, status);
    assert.equal(store.listAdminBookings(admin.user_id)[0]?.status, status);
    assert.ok(appointments(records, 'csrf').includes(label));
    assert.ok(dashboard(store, admin, 'csrf').includes(label));
    assert.equal(appointments(records, 'csrf').includes('action="/cancel"'), time < start);
  }
});

test('direct cancellation cannot rewrite an ongoing or completed visit', t => {
  const { store, visit, setTime } = fixture();
  t.after(() => store.close());
  for (const time of [start, end]) {
    setTime(time);
    assert.throws(() => store.cancelBooking(visit.userId, visit.bookingId), { code: 'visit_started' });
  }
  assert.equal(store.getBooking(visit.bookingId)?.status, 'completed');
});

test('group size and timezone stay locked through the last millisecond of a visit', t => {
  const { store, book, schedule, setTime } = fixture();
  t.after(() => store.close());
  book('+79990000003');
  setTime(end - 1);
  assert.throws(() => schedule(1), { code: 'capacity_too_low' });
  assert.throws(() => schedule(2, 'UTC'), { code: 'timezone_locked' });
  setTime(end);
  schedule(1);
  schedule(1, 'UTC');
});

test('same local time can be booked again in a new zone without changing history', t => {
  const { store, admin, visit, book, schedule, setTime } = fixture();
  t.after(() => store.close());
  setTime(end);
  schedule(1, 'UTC');
  assert.equal(store.availability(admin.slug, day)[0]?.free, 1);
  const next = book();
  const records = store.listCustomerBookings(visit.userId);
  assert.equal(records.find(r => r.id === visit.bookingId)?.time_zone, 'Europe/Moscow');
  assert.equal(records.find(r => r.id === next.bookingId)?.time_zone, 'UTC');
  assert.equal(store.getBooking(visit.bookingId)?.status, 'completed');
  assert.equal(store.getBooking(next.bookingId)?.status, 'active');
  assert.throws(() => schedule(2), { code: 'timezone_locked' });
});

test('cancelled visit keeps its original zone and status after schedule edits', t => {
  const { store, visit, schedule, setTime } = fixture();
  t.after(() => store.close());
  store.cancelBooking(visit.userId, visit.bookingId);
  schedule(1, 'UTC');
  setTime(end);
  const [record] = store.listCustomerBookings(visit.userId);
  assert.equal(record?.time_zone, 'Europe/Moscow');
  assert.equal(record?.status, 'cancelled');
});

test('v1 migration separates historical zones, preserves outbox and survives reopening', () => {
  const dir = mkdtempSync(join(tmpdir(), 'booking-v1-'));
  const path = join(dir, 'legacy.sqlite');
  try {
    const { store, visit, schedule, book, admin } = fixture(path);
    let next;
    try {
      store.cancelBooking(visit.userId, visit.bookingId);
      schedule(2, 'UTC');
      next = book();
      book('+79990000003');
      // Recreate the v1 slot shared by all three bookings. Other tables are unchanged.
      store.db.exec(`
        PRAGMA foreign_keys=OFF;
        DROP TABLE slots;
        CREATE TABLE slots (
          id TEXT PRIMARY KEY, admin_id TEXT NOT NULL REFERENCES admins(user_id),
          day TEXT NOT NULL, start_min INTEGER NOT NULL, occupied INTEGER NOT NULL DEFAULT 0 CHECK(occupied >= 0),
          UNIQUE(admin_id,day,start_min)
        );
        INSERT INTO slots SELECT 'legacy',user_id,'2026-12-25',540,2 FROM admins;
        UPDATE bookings SET slot_id='legacy';
        PRAGMA user_version=1;
      `);
    } finally { store.close(); }
    for (let i = 0; i < 2; i++) {
      const migrated = new BookingStore(path, () => new Date(end));
      try {
        assert.equal(migrated.db.prepare('PRAGMA user_version').get()?.user_version, 2);
        assert.equal(migrated.db.prepare('PRAGMA foreign_keys').get()?.foreign_keys, 1);
        assert.deepEqual(migrated.db.prepare('PRAGMA foreign_key_check').all(), []);
        const rows = migrated.listCustomerBookings(visit.userId);
        assert.deepEqual(rows.map(r => [r.id, r.time_zone, r.status]), [
          [next.bookingId, 'UTC', 'active'], [visit.bookingId, 'Europe/Moscow', 'cancelled']
        ]);
        assert.equal(migrated.availability(admin.slug, day)[0]?.booked, 2);
        assert.equal(migrated.pendingEvents().length, 3);
      } finally { migrated.close(); }
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('completed group does not mask a later visit that still restricts schedule changes', t => {
  const { store, admin, book, schedule, setTime } = fixture();
  t.after(() => store.close());
  book('+79990000003');
  const later = book('+79990000004', 660);
  setTime(end);
  schedule(1);
  assert.throws(() => schedule(1, 'UTC'), { code: 'timezone_locked' });
  assert.equal(store.listAdminBookings(admin.user_id)[0]?.id, later.bookingId);
  store.cancelBooking(later.userId, later.bookingId);
  schedule(1, 'UTC');
});

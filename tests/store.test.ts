import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BookingStore } from '../src/db.js';
import { addDays } from '../src/domain.js';

const TEST_NOW = new Date('2026-12-24T09:00:00.000Z');
const DATE = '2026-12-25';
function fixture(capacity = 2, mode: 'individual' | 'group' = 'group') {
  const store = new BookingStore(':memory:', () => TEST_NOW);
  const { user, admin } = store.registerAdmin({ firstName: 'Анна', lastName: 'Иванова', phone: '+79990000001', businessName: 'Тест студия' });
  store.updateSchedule(admin.user_id, { mode, capacity, timeZone: 'Europe/Moscow', days: [{ weekday: 5, start: 540, end: 720 }] });
  return { store, user, admin };
}
function book(store: BookingStore, slug: string, phone: string, day = DATE, start = 540) {
  return store.book({ slug, firstName: 'Мария', lastName: 'Петрова', phone, day, start });
}

test('register admin with optional business and unique calendar slug', () => {
  const { store, admin, user } = fixture();
  try {
    assert.match(admin.slug, /^[a-zA-Z0-9_-]+$/);
    assert.equal(store.getAdminBySlug(admin.slug)?.user_id, user.id);
    assert.throws(() => store.registerAdmin({ firstName: 'Анна', lastName: 'Иванова', phone: user.phone }), { code: 'already_admin' });
  } finally { store.close(); }
});

test('session token is opaque and expiry-aware', () => {
  const { store, user } = fixture();
  try {
    const token = store.createSession(user.id);
    assert.match(token, /^[A-Za-z0-9_-]+$/);
    assert.equal(store.userFromSession(token)?.id, user.id);
    assert.equal(store.userFromSession('fake'), undefined);
    store.logout(token);
    assert.equal(store.userFromSession(token), undefined);
  } finally { store.close(); }
});

test('individual time capacity is exactly one even if submitted capacity higher', () => {
  const { store, admin } = fixture(10, 'individual');
  try {
    assert.equal(store.availability(admin.slug, DATE)[0]?.capacity, 1);
    book(store, admin.slug, '+79990000002');
    assert.throws(() => book(store, admin.slug, '+79990000003'), { code: 'slot_full' });
    assert.equal(store.availability(admin.slug, DATE)[0]?.free, 0);
  } finally { store.close(); }
});

test('group booking enforces capacity, prevents duplicates and keeps counter consistent', () => {
  const { store, admin } = fixture(2);
  try {
    const first = book(store, admin.slug, '+79990000002');
    assert.throws(() => book(store, admin.slug, '+79990000002'), { code: 'already_booked' });
    book(store, admin.slug, '+79990000003');
    assert.throws(() => book(store, admin.slug, '+79990000004'), { code: 'slot_full' });
    const firstSlot = store.availability(admin.slug, DATE)[0];
    assert.deepEqual({ booked: firstSlot?.booked, free: firstSlot?.free }, { booked: 2, free: 0 });
    assert.equal(store.getBooking(first.bookingId)?.status, 'active');
  } finally { store.close(); }
});

test('failure is fully rolled back, including attempted creation of user', () => {
  const { store, admin } = fixture(1, 'individual');
  try {
    book(store, admin.slug, '+79990000002');
    assert.throws(() => book(store, admin.slug, '+79990000003'), { code: 'slot_full' });
    assert.equal(store.getUserByPhone('+79990000003'), undefined);
    assert.equal(store.pendingEvents(100).length, 1);
    assert.equal(store.availability(admin.slug, DATE)[0]?.booked, 1);
  } finally { store.close(); }
});

test('cancellation restores capacity; only booking owner can cancel', () => {
  const { store, admin } = fixture(1, 'individual');
  try {
    const first = book(store, admin.slug, '+79990000002');
    const outsider = store.registerAdmin({ firstName: 'Другой', lastName: 'Человек', phone: '+79990000009' });
    assert.throws(() => store.cancelBooking(outsider.user.id, first.bookingId), { code: 'not_found' });
    store.cancelBooking(first.userId, first.bookingId);
    assert.equal(store.availability(admin.slug, DATE)[0]?.free, 1);
    assert.throws(() => store.cancelBooking(first.userId, first.bookingId), { code: 'already_cancelled' });
    book(store, admin.slug, '+79990000003');
    assert.equal(store.availability(admin.slug, DATE)[0]?.booked, 1);
  } finally { store.close(); }
});

test('same user sees bookings from several admins', () => {
  const { store, admin } = fixture(2);
  try {
    const second = store.registerAdmin({ firstName: 'Ольга', lastName: 'Соколова', phone: '+79990000009' });
    store.updateSchedule(second.admin.user_id, { mode: 'individual', capacity: 1, timeZone: 'Europe/Moscow', days: [{ weekday: 5, start: 540, end: 720 }] });
    const a = book(store, admin.slug, '+79990000002');
    const b = book(store, second.admin.slug, '+79990000002');
    assert.equal(a.userId, b.userId);
    assert.deepEqual(new Set(store.listCustomerBookings(a.userId).map(row => row.slug)), new Set([admin.slug, second.admin.slug]));
  } finally { store.close(); }
});

test('schedule updates preserve existing bookings and do not silently cancel them', () => {
  const { store, admin } = fixture(2);
  try {
    const first = book(store, admin.slug, '+79990000002');
    store.updateSchedule(admin.user_id, {
      mode: 'group', capacity: 2, timeZone: 'Europe/Moscow', days: [{ weekday: 5, start: 600, end: 720 }]
    });
    assert.equal(store.getBooking(first.bookingId)?.status, 'active');
    assert.equal(store.availability(admin.slug, DATE)[0]?.start, 600);
    assert.throws(() => book(store, admin.slug, '+79990000003'), { code: 'invalid_slot' });
  } finally { store.close(); }
});

test('timezone change is blocked while there are active bookings', () => {
  const { store, admin } = fixture();
  try {
    book(store, admin.slug, '+79990000002');
    assert.throws(() => store.updateSchedule(admin.user_id, {
      mode: 'group', capacity: 3, timeZone: 'UTC', days: [{ weekday: 5, start: 540, end: 720 }]
    }), { code: 'timezone_locked' });
    assert.equal(store.getAdminBySlug(admin.slug)?.time_zone, 'Europe/Moscow');
  } finally { store.close(); }
});

test('cannot book outside configured hours, invalid weekday or outside horizon', () => {
  const { store, admin } = fixture();
  try {
    assert.throws(() => book(store, admin.slug, '+79990000002', DATE, 600 + 30), { code: 'invalid_slot' });
    assert.throws(() => book(store, admin.slug, '+79990000002', '2026-12-26'), { code: 'invalid_slot' });
    assert.throws(() => book(store, admin.slug, '+79990000002', addDays('2026-12-24', 30)), { code: 'date_out_of_range' });
    assert.throws(() => book(store, admin.slug, '+79990000002', '2026-12-24'), { code: 'slot_in_past' });
  } finally { store.close(); }
});

test('outbox atomically stores created booking and its payload; receipt is idempotent', () => {
  const { store, admin } = fixture();
  try {
    const booked = book(store, admin.slug, '+79990000002');
    const outbox = store.getEvent(booked.eventId);
    assert.equal(outbox?.status, 'pending');
    const body = JSON.parse(outbox?.payload_json ?? '') as { type: string; booking: { startTime: string; client: { phone: string } } };
    assert.equal(body.type, 'booking.created');
    assert.equal(body.booking.startTime, '09:00');
    assert.equal(body.booking.client.phone, '+79990000002');
    store.receiveWebhook(booked.eventId, outbox!.payload_json);
    store.receiveWebhook(booked.eventId, outbox!.payload_json);
    assert.equal(store.receivedWebhooks(admin.user_id).length, 1);
    store.markWebhookDelivered(booked.eventId);
    assert.equal(store.getEvent(booked.eventId)?.status, 'delivered');
  } finally { store.close(); }
});

test('webhook failures are persisted for retry, not lost', () => {
  const { store, admin } = fixture();
  try {
    const booked = book(store, admin.slug, '+79990000002');
    store.markWebhookFailed(booked.eventId, 'temporary error');
    const event = store.getEvent(booked.eventId);
    assert.equal(event?.status, 'pending');
    assert.equal(event?.attempts, 1);
    assert.equal(event?.last_error, 'temporary error');
    assert.equal(store.pendingEvents().length, 0); // backed off
  } finally { store.close(); }
});

test('cannot reduce group capacity below active occupancy', () => {
  const { store, admin } = fixture(2);
  try {
    book(store, admin.slug, '+79990000002');
    book(store, admin.slug, '+79990000003');
    assert.throws(() => store.updateSchedule(admin.user_id, {
      mode: 'individual', capacity: 1, timeZone: 'Europe/Moscow', days: [{ weekday: 5, start: 540, end: 720 }]
    }), { code: 'capacity_too_low' });
    assert.equal(store.getAdminBySlug(admin.slug)?.capacity, 2);
  } finally { store.close(); }
});

for (const mode of ['individual', 'group'] as const) {
  function shiftedSchedule() {
    const capacity = mode === 'group' ? 3 : 1;
    const { store, admin } = fixture(capacity, mode);
    const original = book(store, admin.slug, '+79990000002', DATE, 600);
    store.updateSchedule(admin.user_id, {
      mode, capacity, timeZone: 'Europe/Moscow', days: [{ weekday: 5, start: 570, end: 750 }]
    });
    return { store, slug: admin.slug, original };
  }

  test(`${mode}: calendar excludes both partial overlaps until the old booking is cancelled`, () => {
    const { store, slug, original } = shiftedSchedule();
    try {
      const starts = () => store.availability(slug, DATE).map(slot => slot.start);
      assert.deepEqual(starts(), [690]);
      store.cancelBooking(original.userId, original.bookingId);
      assert.deepEqual(starts(), [570, 630, 690]);
      book(store, slug, '+79990000003', DATE, 630);
    } finally { store.close(); }
  });

  test(`${mode}: direct bookings cannot overlap an existing visit after a schedule shift`, () => {
    const { store, slug, original } = shiftedSchedule();
    try {
      for (const start of [630, 570]) {
        assert.throws(() => book(store, slug, '+79990000003', DATE, start), { code: 'invalid_slot' });
      }
      assert.equal(store.getUserByPhone('+79990000003'), undefined);
      assert.equal(store.getBooking(original.bookingId)?.status, 'active');
      assert.equal(store.pendingEvents().length, 1);
    } finally { store.close(); }
  });
}

test('adjacent individual visits can end and start at the same minute', () => {
  const { store, admin } = fixture(1, 'individual');
  try {
    for (const start of [600, 540, 660]) book(store, admin.slug, '+79990000002', DATE, start);
    assert.deepEqual(store.availability(admin.slug, DATE).map(slot => slot.booked), [1, 1, 1]);
  } finally { store.close(); }
});

test('cancellation rolls back if the occupancy counter cannot be decremented', () => {
  const { store, admin } = fixture();
  try {
    const first = book(store, admin.slug, '+79990000002');
    store.db.exec('UPDATE slots SET occupied=0');
    assert.throws(() => store.cancelBooking(first.userId, first.bookingId), /occupancy/i);
    assert.equal(store.getBooking(first.bookingId)?.status, 'active');
  } finally { store.close(); }
});

test('slot counters match active bookings after cancellations, rejected attempts and rebooking', () => {
  const { store, admin } = fixture(2);
  try {
    const first = book(store, admin.slug, '+79990000002');
    book(store, admin.slug, '+79990000003');
    assert.throws(() => book(store, admin.slug, '+79990000004'), { code: 'slot_full' });
    store.cancelBooking(first.userId, first.bookingId);
    assert.throws(() => store.cancelBooking(first.userId, first.bookingId), { code: 'already_cancelled' });
    book(store, admin.slug, '+79990000002');
    const next = book(store, admin.slug, '+79990000004', DATE, 600);
    store.cancelBooking(next.userId, next.bookingId);
    assert.deepEqual(store.db.prepare(`
      SELECT s.id FROM slots s
      LEFT JOIN bookings b ON b.slot_id=s.id AND b.status='active'
      GROUP BY s.id HAVING s.occupied <> COUNT(b.id)
    `).all(), []);
  } finally { store.close(); }
});

import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { BookingStore } from '../src/db.js';
import { makeServer } from '../src/server.js';

async function fixture(t: TestContext) {
  t.mock.method(console, 'error', () => {});
  const store = new BookingStore(':memory:', () => new Date('2026-12-24T09:00:00Z'));
  const { admin } = store.registerAdmin({ firstName: 'Анна', lastName: 'Иванова', phone: '+79990000001' });
  const server = makeServer({ store });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const base = 'http://127.0.0.1:' + address.port;
  const csrf = 'a'.repeat(64);
  const login = (origin = base) => fetch(base + '/login', {
    method: 'POST', redirect: 'manual', headers: { origin, cookie: 'booking_csrf=' + csrf },
    body: new URLSearchParams({ _csrf: csrf, code: '0000', phone: '+79990000001' })
  });
  return { store, login, calendar: base + '/b/' + admin.slug };
}

test('calendar redirects invalid dates but returns 500 for unexpected failures', async t => {
  const { store, calendar } = await fixture(t);
  const invalid = await fetch(calendar + '?date=bad', { redirect: 'manual' });
  assert.equal(invalid.status, 303);
  store.availability = () => { throw new Error('private-detail'); };
  const failed = await fetch(calendar, { redirect: 'manual' });
  assert.equal(failed.status, 500);
  assert.equal(failed.headers.get('location'), null);
  assert.doesNotMatch(await failed.text(), /private-detail/);
});

test('unexpected form errors are not validation redirects', async t => {
  const { store, login } = await fixture(t);
  store.getUserByPhone = () => { throw new Error('private-detail'); };
  const failed = await login();
  assert.equal(failed.status, 500);
  assert.doesNotMatch(await failed.text(), /private-detail/);
});

test('database contention is a temporary service error', async t => {
  const { store, login } = await fixture(t);
  store.getUserByPhone = () => { throw new Error('database is locked'); };
  const result = await login();
  assert.equal(result.status, 503);
  assert.ok(result.headers.has('retry-after'));
});

test('foreign, opaque and malformed origins are forbidden even with a valid token', async t => {
  const { login } = await fixture(t);
  for (const origin of ['https://other.example', 'null', 'invalid']) {
    assert.equal((await login(origin)).status, 403);
  }
});

test('session failure after commit confirms the booking and prompts login', async t => {
  const { store, calendar } = await fixture(t);
  const url = new URL(calendar);
  const slug = url.pathname.split('/').pop()!;
  const admin = store.getAdminBySlug(slug)!;
  const day = '2026-12-25';
  store.updateSchedule(admin.user_id, {
    mode: 'individual', capacity: 1, timeZone: 'UTC',
    days: [{ weekday: 5, start: 540, end: 720 }]
  });
  store.createSession = () => { throw new Error('session failure'); };
  const csrf = 'a'.repeat(64);
  const result = await fetch(url.origin + '/book', {
    method: 'POST', redirect: 'manual', headers: { origin: url.origin, cookie: 'booking_csrf=' + csrf },
    body: new URLSearchParams({ _csrf: csrf, code: '0000', phone: '+79990000002', firstName: 'Иван', lastName: 'Тестов', slug, day, start: '540' })
  });
  assert.equal(store.listAdminBookings(admin.user_id).length, 1);
  assert.equal(result.headers.get('location'), '/login?notice=booked_login');
});

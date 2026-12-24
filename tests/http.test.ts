import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import type { AddressInfo } from 'node:net';
import { BookingStore } from '../src/db.js';
import { makeServer } from '../src/server.js';
import { localClock } from '../src/domain.js';

const fixedDate = new Date('2026-12-24T09:00:00Z');

test('HTTP user journey: register, schedule, book, signed webhook, account, cancellation', async () => {
  const store = new BookingStore(':memory:', () => fixedDate);
  const server = makeServer({ store, webhookSecret: 'test-secret', periodicRetries: false });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as AddressInfo;
  const base = `http://127.0.0.1:${addr.port}`;
  const cookies = new Map<string, string>();
  const capture = (response: Response) => {
    for (const cookie of response.headers.getSetCookie()) {
      const [pair] = cookie.split(';');
      const index = (pair ?? '').indexOf('=');
      if (index > 0) cookies.set(pair!.slice(0, index), pair!.slice(index + 1));
    }
  };
  const header = () => [...cookies.entries()].map(([key, val]) => `${key}=${val}`).join('; ');
  const get = async (path: string) => {
    const response = await fetch(`${base}${path}`, { redirect: 'manual', headers: { cookie: header() } });
    capture(response);
    return response;
  };
  const post = async (path: string, fields: Record<string, string>, csrf = true) => {
    const form = new URLSearchParams(fields);
    if (csrf) form.set('_csrf', cookies.get('booking_csrf') ?? '');
    const response = await fetch(`${base}${path}`, {
      method: 'POST', redirect: 'manual',
      headers: { cookie: header(), origin: base, 'content-type': 'application/x-www-form-urlencoded' },
      body: form
    });
    capture(response);
    return response;
  };
  try {
    const homepage = await get('/');
    assert.equal(homepage.status, 200);
    assert.match(await homepage.text(), /Ваше время/);
    assert.match(homepage.headers.get('content-security-policy') ?? '', /script-src 'none'/);
    assert.equal((await get('/styles.css')).status, 200);

    const missingCsrf = await post('/register', { firstName: 'Алексей', lastName: 'Петров', phone: '+79990000001', code: '0000' }, false);
    assert.equal(missingCsrf.status, 403);
    const wrongCode = await post('/register', { firstName: 'Алексей', lastName: 'Петров', phone: '+79990000001', code: '1111' });
    assert.equal(wrongCode.status, 303);
    assert.equal(wrongCode.headers.get('location'), '/register?error=invalid_code');

    const registered = await post('/register', { firstName: 'Алексей', lastName: 'Петров', phone: '+79990000001', businessName: 'Тест студия', code: '0000' });
    assert.equal(registered.headers.get('location'), '/admin?notice=registered');
    assert.ok(cookies.get('booking_session'));
    const adminSession = cookies.get('booking_session')!;
    const owner = store.getUserByPhone('+79990000001')!;
    const admin = store.getAdminByUser(owner.id)!;

    const settings = await post('/admin/settings', {
      day_5: 'on', start_5: '09:00', end_5: '12:00',
      mode: 'group', capacity: '2', timezone: 'Europe/Moscow'
    });
    assert.equal(settings.headers.get('location'), '/admin?notice=settings_saved');
    const calendar = await get(`/b/${admin.slug}?date=2026-12-25`);
    assert.equal(calendar.status, 200);
    const calendarHtml = await calendar.text();
    assert.match(calendarHtml, /09:00/);
    assert.match(calendarHtml, /Тест студия/);

    const reserved = await post('/book', {
      slug: admin.slug, day: '2026-12-25', start: '540',
      firstName: 'Мария', lastName: 'Петрова', phone: '+79990000002', code: '0000'
    });
    assert.equal(reserved.headers.get('location'), '/me?notice=booked');
    assert.notEqual(cookies.get('booking_session'), adminSession);
    const client = store.getUserByPhone('+79990000002')!;
    const reservations = store.listCustomerBookings(client.id);
    assert.equal(reservations.length, 1);
    assert.equal(reservations[0]?.status, 'active');
    // The booking response is independent of the receiver's acknowledgement.
    for (let i = 0; i < 150 && store.outboxStats(admin.user_id).pending; i++) await delay(10);
    const adminStats = store.outboxStats(admin.user_id);
    assert.equal(adminStats.delivered, 1);
    assert.equal(adminStats.pending, 0);
    assert.equal(store.receivedWebhooks(admin.user_id).length, 1);

    const personal = await get('/me');
    assert.match(await personal.text(), /Тест студия/);
    const cancellation = await post('/cancel', { bookingId: reservations[0]!.id });
    assert.equal(cancellation.headers.get('location'), '/me?notice=cancelled');
    assert.equal(store.availability(admin.slug, '2026-12-25')[0]?.free, 2);

    const forged = await fetch(`${base}/api/webhooks/demo`, { method: 'POST', headers: { 'x-event-id': '00000000-0000-0000-0000-000000000000', 'x-booking-signature': 'sha256=deadbeef' }, body: '{}' });
    assert.equal(forged.status, 401);

    cookies.set('booking_session', adminSession);
    assert.match(await (await get('/admin/webhooks')).text(), /Полученные webhook/);
    assert.equal((await get('/admin')).status, 200);
    const signedOut = await post('/logout', {});
    assert.equal(signedOut.headers.get('location'), '/?notice=logged_out');
    const deniedAdmin = await get('/admin');
    assert.equal(deniedAdmin.headers.get('location'), '/login');
  } finally {
    await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
    store.close();
  }
});

test('all slots are in the calendar owner timezone', () => {
  assert.deepEqual(localClock(fixedDate, 'Europe/Moscow'), { day: '2026-12-24', minutes: 720 });
});

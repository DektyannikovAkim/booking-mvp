import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server, type ServerResponse } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { BookingStore } from '../src/db.js';
import { makeServer } from '../src/server.js';
import { signatureValid } from '../src/webhooks.js';

const now = Date.parse('2026-12-24T09:00:00Z');
const client = { firstName: 'Иван', lastName: 'Петров', phone: '+79990000002', day: '2026-12-25' };
const secret = 'test-secret';

async function listen(server: Server) {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return 'http://127.0.0.1:' + address.port;
}

async function close(server: Server) {
  await new Promise<void>(resolve => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
}

async function until(condition: () => boolean, timeout = 1500) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (condition()) return;
    await delay(10);
  }
  assert.fail('Expected webhook state was not reached');
}

function setup(store: BookingStore) {
  const { admin } = store.registerAdmin({ ...client, phone: '+79990000001' });
  store.updateSchedule(admin.user_id, {
    mode: 'individual', capacity: 1, timeZone: 'UTC', days: [{ weekday: 5, start: 540, end: 720 }]
  });
  return admin;
}

async function blockedReceiver(t: TestContext) {
  const calls: ServerResponse[] = [];
  const receiver = createServer((req, res) => { req.resume(); calls.push(res); });
  const store = new BookingStore(':memory:', () => new Date(now));
  const admin = setup(store);
  const server = makeServer({ store, webhookUrl: await listen(receiver), webhookSecret: secret });
  t.after(async () => {
    for (const res of calls) res.end();
    await close(server);
    await close(receiver);
    store.close();
  });
  const base = await listen(server);
  const csrf = 'a'.repeat(64);
  const session = store.createSession(admin.user_id);
  const post = (path: string, fields: Record<string, string> = {}) => fetch(base + path, {
    method: 'POST', redirect: 'manual', body: new URLSearchParams({ ...fields, _csrf: csrf }),
    headers: { origin: base, cookie: 'booking_csrf=' + csrf + (path.startsWith('/admin/') ? '; booking_session=' + session : '') }
  });
  return { calls, store, admin, post };
}

test('booking confirmation does not wait for a blocked receiver', async t => {
  const { calls, store, admin, post } = await blockedReceiver(t);
  const response = post('/book', { ...client, slug: admin.slug, start: '540', code: '0000' });
  await until(() => calls.length > 0);
  const result = await Promise.race([response, delay(800, undefined, { ref: false })]);
  calls[0]!.end();
  await response;
  await until(() => store.outboxStats(admin.user_id).delivered === 1);
  assert.equal(result?.headers.get('location'), '/me?notice=booked');
});

test('overlapping manual retries dispatch a pending event only once', async t => {
  const { calls, store, admin, post } = await blockedReceiver(t);
  const { eventId } = store.book({ ...client, slug: admin.slug, start: 540 });
  const first = post('/admin/retry');
  await until(() => calls.length > 0);
  const responses = Promise.all([first, post('/admin/retry')]);
  const early = await Promise.race([responses, delay(800, undefined, { ref: false })]);
  for (const res of calls) res.end();
  await responses;
  await until(() => store.getEvent(eventId)?.status === 'delivered');
  assert.equal(calls.length, 1);
  assert.equal(early?.every(r => r.status === 303), true);
  assert.equal(store.getEvent(eventId)?.attempts, 1);
});

test('restart retries due events with original signature and respects persisted backoff', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'booking-delivery-'));
  const path = join(dir, 'outbox.sqlite');
  const received: string[] = [];
  const receiver = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const id = String(req.headers['x-event-id']);
    assert.equal(JSON.parse(body).id, id);
    assert.ok(signatureValid(body, String(req.headers['x-booking-signature']), secret));
    received.push(id);
    res.writeHead(received.length === 1 ? 503 : 204).end();
  });
  const webhookUrl = await listen(receiver);
  let clock = now;
  const open = () => new BookingStore(path, () => new Date(clock));
  let store = open();
  const { slug, user_id } = setup(store);
  const { eventId, bookingId } = store.book({ ...client, slug, start: 540 });
  const start = () => makeServer({ store, webhookUrl, webhookSecret: secret, periodicRetries: true });
  let server = start();
  async function restart() {
    await close(server);
    store.close();
    store = open();
    server = start();
    await listen(server);
  }
  try {
    await listen(server);
    await until(() => store.getEvent(eventId)?.attempts === 1);
    assert.equal(store.getEvent(eventId)?.last_error, 'Receiver HTTP 503');
    assert.equal(store.getBooking(bookingId)?.status, 'active');
    clock += 1999;
    const other = store.book({ ...client, slug, start: 600 });
    await restart();
    await until(() => store.getEvent(other.eventId)?.status === 'delivered');
    assert.deepEqual(received, [eventId, other.eventId]);
    clock++;
    await restart();
    await until(() => store.getEvent(eventId)?.status === 'delivered');
    assert.deepEqual(received, [eventId, other.eventId, eventId]);
    assert.deepEqual(store.outboxStats(user_id), { delivered: 2, pending: 0 });
    assert.equal(store.getEvent(eventId)?.attempts, 2);
    assert.equal(store.getEvent(eventId)?.last_error, null);
  } finally {
    await close(server);
    store.close();
    await close(receiver);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('manual retry is scoped to the owner and can override backoff', async t => {
  const { calls, store, admin, post } = await blockedReceiver(t);
  const other = store.registerAdmin({ ...client, phone: '+79990000003' }).admin;
  store.updateSchedule(other.user_id, {
    mode: 'individual', capacity: 1, timeZone: 'UTC', days: [{ weekday: 5, start: 540, end: 720 }]
  });
  const foreign = store.book({ ...client, slug: other.slug, start: 540 });
  const own = store.book({ ...client, slug: admin.slug, start: 540 });
  store.markWebhookFailed(own.eventId, 'temporary failure');
  assert.equal((await post('/admin/retry')).status, 303);
  await until(() => calls.length > 0);
  assert.equal(calls[0]!.req.headers['x-event-id'], own.eventId);
  calls[0]!.writeHead(204).end();
  await until(() => store.getEvent(own.eventId)?.status === 'delivered');
  assert.equal(store.getEvent(foreign.eventId)?.attempts, 0);
  assert.equal(calls.length, 1);
});

test('timeout preserves a confirmed booking and schedules a retry', async t => {
  const { calls, store, admin, post } = await blockedReceiver(t);
  const response = await post('/book', { ...client, slug: admin.slug, start: '540', code: '0000' });
  assert.equal(response.headers.get('location'), '/me?notice=booked');
  await until(() => calls.length === 1);
  const id = String(calls[0]!.req.headers['x-event-id']);
  await until(() => store.getEvent(id)?.attempts === 1, 4000);
  const event = store.getEvent(id)!;
  assert.equal(event.status, 'pending');
  assert.equal(event.next_attempt_at, now + 2000);
  assert.equal(store.listAdminBookings(admin.user_id)[0]?.status, 'active');
});

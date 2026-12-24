# Architecture decision record (ADR-001): delivery-focused monolith

**Decision (2026-12-24):** one Node.js TypeScript SSR service with built-in SQLite. Use SFA's TypeScript practices and separation of concerns but do not replicate Next/Nest/Postgres services for a local interview prototype. No runtime third-party packages; server forms work without JS. UI and database can be replaced at interfaces if the product grows.

## Data model

```text
users 1──0..1 admins 1──N work_days
  │                │
  │                └──N slots 1──N bookings N──1 users (clients)
  │                                           │
  └──N sessions                             N webhook_outbox
                                                │
                                             webhook_receipts (event_id unique)
```

- Users are keyed by normalized E.164 phone; one person can be both an admin and a client.
- Admins have separate, random, unguessable links (`slug`), time zone, booking mode and capacity.
- Weekly availability (`work_days`) is authoritative for **new** bookings; past bookings remain even if the schedule is edited. Capacity cannot be reduced below occupancy of upcoming or ongoing visits. Those visits also prevent timezone changes.
- Slots retain their local date, time, original zone and UTC start in epoch milliseconds. Uniqueness includes the zone so a completed slot cannot occupy a future slot in another zone. An IANA zone is stored with each admin. A local wall-clock slot must resolve to **one** real UTC instant, so DST gaps and repeated hours are excluded.
- `slots.occupied` is a denormalized counter maintained within the same SQL transaction as bookings. Counters include all non-cancelled bookings in that slot, including history. For display, active bookings become in_progress at the start and completed exactly 60 minutes later. These states are derived at read time.
- Active duplicate bookings by the same client in one slot are prevented via partial unique index.
- Outbox events are created atomically with bookings. Failed webhook delivery does **not** lose confirmed bookings; at-least-once delivery means receivers must be idempotent.

## Booking transaction

1. `BEGIN IMMEDIATE`: acquire exclusive write intent for the SQLite file (WAL allows readers).
2. Validate administrator, configured weekday, 60-minute time, 30-day horizon and time zone/DST. The calendar and the transaction reject partial overlaps with occupied slots retained after a schedule change. Equal starts share capacity. Adjacent intervals are allowed.
3. Find or create the verified user and slot. Reject an already-active booking in that slot.
4. Atomically update `slots.occupied = occupied + 1 WHERE occupied < capacity`.
5. Insert active booking + signed-webhook-ready JSON event in durable outbox.
6. Commit, redirect the client, and enqueue the event ID for background delivery.
7. On delivery failure save last error, attempt count, next retry time with exponential backoff; background timer retries due events. Demo receiver stores unique `event_id`.

The per-server dispatcher serializes delivery. A set of scheduled IDs includes the in-flight ID, so concurrent booking, timer and admin triggers coalesce. Startup and 15-second scans select up to 20 due events. Manual retries bypass backoff only for the requesting administrator. Delivery requires a direct 2xx response within 2.5 seconds. Closing the server aborts outstanding delivery and leaves unacknowledged events pending in SQLite. An interrupted acknowledgement can lead to redelivery with the same event ID.

Cancellation uses the same transaction wrapper to change status and decrement occupancy, subject to client ownership and only before the visit starts. The customer account merges all bookings by user ID, regardless of administrator.

## Security boundaries

- Auth in this assignment is simulated by a globally known `0000`; **never treat it as production-safe**. It satisfies the requested demo flow only.
- Tokens have 256 bits entropy and are stored **hashed** in database; cookies are `HttpOnly`, `SameSite=Lax`, `Secure` under production/HTTPS.
- Same-origin CSRF defence on unsafe form posts requires both origin/referer verification and an unguessable double-submit token.
- Input validation and SQL bound parameters at the domain/storage boundaries; all HTML output is escaped. Request bodies limited to 16 KiB, security headers sent on every response.
- Admin dashboard access is checked from the server session; client cancellation checks booking owner ID. Webhook receipts visible only to corresponding admin.
- Outbound webhook URLs are configured only via trusted server environment, not passed by unauthenticated users. Webhook signature is HMAC-SHA256 and receiver compares it in constant time.

## Operational notes

- `PRAGMA user_version=2` is the current schema version. Unsupported newer schema versions fail to open; all schema initialization is transactional. The v1 to v2 migration rebuilds slots using the original timezone from each booking event, falling back to the administrator zone if absent. It checks foreign keys before commit.
- Database uses `journal_mode=WAL`, `foreign_keys=ON`, `busy_timeout=5000`. Keep the DB on local persistent storage, not NFS. Make a backup before upgrade or reseed.
- `node:sqlite` in Node.js 22 is experimental; use newer supported Node.js 24/26 for deployment.
- Test coverage uses deterministic clocks and in-memory isolated databases. Integration HTTP test invokes the real SSR HTTP endpoints and sends a signed webhook to the demo receiver.

## Evolution for real usage

| Prototype | Future production |
|---|---|
| Server HTML | Next.js 16+ App Router, React, accessible components |
| Node HTTP routes | NestJS modules / controllers, DTOs |
| SQLite local file | PostgreSQL, transactional isolation & migrations |
| Known demo OTP | Provider SMS OTP + per-phone/per-IP throttling |
| Process retry timer | Dedicated outbox worker + monitoring/dead-letter |
| Local date, zone, UTC start and fixed duration | Variable durations and recurrence rules if needed |

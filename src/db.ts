import { DatabaseSync } from 'node:sqlite';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import {
  dayOfWeek, DomainError, fromMinutes, SLOT_MINUTES, slotStarts,
  validateBookableDate, validateFutureSlot, validateName, validatePhone,
  validateSchedule, resolveSlotInstant, type Schedule, type WorkDay
} from './domain.js';

export type User = { id: string; phone: string; first_name: string; last_name: string };
export type Admin = {
  user_id: string; slug: string; business_name: string | null; time_zone: string;
  mode: 'individual' | 'group'; capacity: number; first_name: string; last_name: string
};
export type SlotAvailability = { start: number; label: string; booked: number; capacity: number; free: number };
export type VisitStatus = 'active' | 'in_progress' | 'completed' | 'cancelled';
const VISIT_MS = SLOT_MINUTES * 60_000;
// Boundaries use the same clock for all rows, including tests with a fixed time.
const VISIT_STATUS = `CASE WHEN b.status='cancelled' THEN 'cancelled'
  WHEN s.starts_at > $now THEN 'active'
  WHEN s.starts_at > $cutoff THEN 'in_progress'
  ELSE 'completed' END`;

const VISIT_ORDER = `ORDER BY
  CASE WHEN b.status='active' AND s.starts_at>$cutoff THEN s.starts_at END ASC NULLS LAST,
  s.starts_at DESC`;

function slotKey(adminId: string, day: string, start: number, zone: string): string {
  return `${adminId}:${day}:${start}:${zone}`;
}

export type CustomerBooking = {
  id: string; day: string; start_min: number; status: VisitStatus; created_at: number;
  business_name: string | null; time_zone: string; slug: string;
  admin_first_name: string; admin_last_name: string;
};
export type AdminBooking = {
  id: string; day: string; start_min: number; status: VisitStatus; time_zone: string;
  first_name: string; last_name: string; phone: string;
};
export type OutboxEvent = {
  id: string; payload_json: string; attempts: number; status: string; next_attempt_at: number; last_error: string | null;
};
export type Receipt = { event_id: string; received_at: number; payload_json: string };

function one<T>(value: unknown): T | undefined { return value as T | undefined; }
function all<T>(value: unknown): T[] { return value as T[]; }

function overlapsOtherSlot(counts: ReadonlyMap<number, number>, start: number): boolean {
  for (const existing of counts.keys()) {
    // Equal starts share capacity. Touching endpoints are separate visits.
    if (existing !== start && Math.abs(existing - start) < SLOT_MINUTES) return true;
  }
  return false;
}

export class BookingStore {
  readonly db: DatabaseSync;
  constructor(path: string, private readonly clock: () => Date = () => new Date()) {
    if (path !== ':memory:') mkdirSync(dirname(resolve(path)), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
    try { this.migrate(); } catch (error) { this.db.close(); throw error; }
  }

  close(): void { this.db.close(); }
  now(): number { return this.clock().getTime(); }

  private migrate(): void {
    if ((this.db.prepare('PRAGMA user_version').get()?.user_version) === 2) return;
    // SQLite requires FK enforcement to be disabled outside the rebuild transaction.
    this.db.exec('PRAGMA foreign_keys=OFF');
    try {
      this.transaction(() => {
        const version = one<{ user_version: number }>(this.db.prepare('PRAGMA user_version').get())?.user_version ?? 0;
        if (version > 2) throw new Error('Unsupported newer database version: ' + version);
        if (version === 2) return;
        if (version === 0) this.createSchemaV1();
        this.migrateSlotTimes();
      });
    } finally { this.db.exec('PRAGMA foreign_keys=ON'); }
  }

  private createSchemaV1(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY, phone TEXT NOT NULL UNIQUE,
        first_name TEXT NOT NULL, last_name TEXT NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS admins (
        user_id TEXT PRIMARY KEY REFERENCES users(id), slug TEXT NOT NULL UNIQUE,
        business_name TEXT, time_zone TEXT NOT NULL DEFAULT 'Europe/Moscow',
        mode TEXT NOT NULL DEFAULT 'individual' CHECK (mode IN ('individual','group')),
        capacity INTEGER NOT NULL DEFAULT 1 CHECK (capacity BETWEEN 1 AND 100)
      );
      CREATE TABLE IF NOT EXISTS work_days (
        admin_id TEXT NOT NULL REFERENCES admins(user_id), weekday INTEGER NOT NULL CHECK (weekday BETWEEN 1 AND 7),
        start_min INTEGER NOT NULL, end_min INTEGER NOT NULL,
        PRIMARY KEY(admin_id,weekday), CHECK(end_min-start_min >= 60)
      );
      CREATE TABLE IF NOT EXISTS sessions (
        token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id),
        expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS ix_sessions_user ON sessions(user_id);
      CREATE TABLE IF NOT EXISTS slots (
        id TEXT PRIMARY KEY, admin_id TEXT NOT NULL REFERENCES admins(user_id),
        day TEXT NOT NULL, start_min INTEGER NOT NULL, occupied INTEGER NOT NULL DEFAULT 0 CHECK(occupied >= 0),
        UNIQUE(admin_id,day,start_min)
      );
      CREATE TABLE IF NOT EXISTS bookings (
        id TEXT PRIMARY KEY, slot_id TEXT NOT NULL REFERENCES slots(id),
        user_id TEXT NOT NULL REFERENCES users(id), first_name TEXT NOT NULL,
        last_name TEXT NOT NULL, phone_snapshot TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','cancelled')),
        created_at INTEGER NOT NULL, cancelled_at INTEGER
      );
      CREATE UNIQUE INDEX IF NOT EXISTS uq_active_booking_per_user_slot
        ON bookings(slot_id,user_id) WHERE status='active';
      CREATE INDEX IF NOT EXISTS ix_bookings_user ON bookings(user_id,status);
      CREATE INDEX IF NOT EXISTS ix_bookings_slot ON bookings(slot_id,status);
      CREATE TABLE IF NOT EXISTS webhook_outbox (
        id TEXT PRIMARY KEY, booking_id TEXT NOT NULL REFERENCES bookings(id),
        payload_json TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at INTEGER NOT NULL,
        last_error TEXT, delivered_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS ix_outbox_pending ON webhook_outbox(status,next_attempt_at);
      CREATE TABLE IF NOT EXISTS webhook_receipts (
        event_id TEXT PRIMARY KEY, payload_json TEXT NOT NULL, received_at INTEGER NOT NULL
      );
    `);
  }

  // v1 could reuse one local slot in several zones after cancellations.
  // Rebuild its unique key and recover each booking's zone from its original event.
  private migrateSlotTimes(): void {
    this.db.exec(`
      CREATE TABLE slots_v2 (
        id TEXT PRIMARY KEY, admin_id TEXT NOT NULL REFERENCES admins(user_id),
        day TEXT NOT NULL, start_min INTEGER NOT NULL, time_zone TEXT NOT NULL,
        starts_at INTEGER NOT NULL, occupied INTEGER NOT NULL DEFAULT 0 CHECK(occupied >= 0),
        UNIQUE(admin_id,time_zone,day,start_min)
      );
    `);
    const rows = all<{ id: string; admin_id: string; day: string; start_min: number; zone: string; status: string }>(
      this.db.prepare(`
        SELECT b.id,s.admin_id,s.day,s.start_min,b.status,
          COALESCE(json_extract(o.payload_json,'$.booking.timeZone'),a.time_zone) AS zone
        FROM bookings b JOIN slots s ON s.id=b.slot_id JOIN admins a ON a.user_id=s.admin_id
        LEFT JOIN webhook_outbox o ON o.booking_id=b.id
      `).all()
    );
    const insert = this.db.prepare(`
      INSERT INTO slots_v2(id,admin_id,day,start_min,time_zone,starts_at,occupied)
      VALUES (?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET occupied=occupied+excluded.occupied
    `);
    const move = this.db.prepare('UPDATE bookings SET slot_id=? WHERE id=?');
    for (const row of rows) {
      const instant = resolveSlotInstant(row.day, row.start_min, row.zone);
      if (instant === undefined) throw new Error('Cannot migrate ambiguous slot for booking ' + row.id);
      const id = slotKey(row.admin_id, row.day, row.start_min, row.zone);
      insert.run(id, row.admin_id, row.day, row.start_min, row.zone, instant, row.status === 'active' ? 1 : 0);
      move.run(id, row.id);
    }
    this.db.exec(`
      DROP TABLE slots;
      ALTER TABLE slots_v2 RENAME TO slots;
      CREATE INDEX ix_slots_unfinished ON slots(admin_id,starts_at) WHERE occupied>0;
    `);
    if (this.db.prepare('PRAGMA foreign_key_check').get()) throw new Error('Invalid references after slot migration');
    this.db.exec('PRAGMA user_version=2');
  }

  private transaction<T>(action: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = action();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  getUserByPhone(rawPhone: string): User | undefined {
    const phone = validatePhone(rawPhone);
    return one<User>(this.db.prepare('SELECT * FROM users WHERE phone=?').get(phone));
  }

  getUserById(id: string): User | undefined {
    return one<User>(this.db.prepare('SELECT * FROM users WHERE id=?').get(id));
  }

  private getOrCreateUser(first: string, last: string, phone: string): User {
    const found = this.getUserByPhone(phone);
    if (found) return found;
    const id = randomUUID();
    this.db.prepare('INSERT INTO users (id,phone,first_name,last_name,created_at) VALUES (?,?,?,?,?)')
      .run(id, phone, first, last, this.now());
    return { id, phone, first_name: first, last_name: last };
  }

  registerAdmin(input: { firstName: string; lastName: string; phone: string; businessName?: string }): { user: User; admin: Admin } {
    const first = validateName(input.firstName, 'Имя');
    const last = validateName(input.lastName, 'Фамилия');
    const phone = validatePhone(input.phone);
    const business = input.businessName?.trim() || null;
    if (business && (business.length > 120 || /[<>\u0000-\u001f]/u.test(business))) {
      throw new DomainError('invalid_business', 'Название бизнеса слишком длинное или содержит недопустимые символы');
    }
    return this.transaction(() => {
      const user = this.getOrCreateUser(first, last, phone);
      if (this.getAdminByUser(user.id)) throw new DomainError('already_admin', 'Администратор с таким телефоном уже зарегистрирован');
      const slug = randomBytes(9).toString('base64url');
      this.db.prepare('INSERT INTO admins (user_id,slug,business_name,time_zone,mode,capacity) VALUES (?,?,?,?,?,?)')
        .run(user.id, slug, business, 'Europe/Moscow', 'individual', 1);
      const admin = this.getAdminByUser(user.id);
      if (!admin) throw new Error('Failed to insert admin');
      return { user, admin };
    });
  }

  createSession(userId: string): string {
    if (!this.getUserById(userId)) throw new DomainError('not_found', 'Пользователь не найден');
    this.db.prepare('DELETE FROM sessions WHERE expires_at<=?').run(this.now());
    const token = randomBytes(32).toString('base64url');
    const hash = createHash('sha256').update(token).digest('hex');
    this.db.prepare('INSERT INTO sessions (token_hash,user_id,expires_at,created_at) VALUES (?,?,?,?)')
      .run(hash, userId, this.now() + 7 * 86400_000, this.now());
    return token;
  }

  userFromSession(token: string | undefined): User | undefined {
    if (!token || token.length > 128) return undefined;
    const hash = createHash('sha256').update(token).digest('hex');
    return one<User>(this.db.prepare(`
      SELECT users.id,users.phone,users.first_name,users.last_name FROM users
      JOIN sessions ON sessions.user_id = users.id
      WHERE sessions.token_hash=? AND sessions.expires_at>?
    `).get(hash, this.now()));
  }

  logout(token: string | undefined): void {
    if (!token) return;
    const hash = createHash('sha256').update(token).digest('hex');
    this.db.prepare('DELETE FROM sessions WHERE token_hash=?').run(hash);
  }

  getAdminByUser(userId: string): Admin | undefined {
    return one<Admin>(this.db.prepare(`
      SELECT a.*,u.first_name,u.last_name FROM admins a JOIN users u ON a.user_id=u.id WHERE a.user_id=?
    `).get(userId));
  }

  getAdminBySlug(slug: string): Admin | undefined {
    return one<Admin>(this.db.prepare(`
      SELECT a.*,u.first_name,u.last_name FROM admins a JOIN users u ON a.user_id=u.id WHERE a.slug=?
    `).get(slug));
  }

  getWorkDays(adminId: string): WorkDay[] {
    return all<WorkDay>(this.db.prepare('SELECT weekday,start_min as start,end_min as end FROM work_days WHERE admin_id=? ORDER BY weekday').all(adminId));
  }

  updateSchedule(adminId: string, rawSchedule: Schedule): void {
    const schedule = validateSchedule(rawSchedule);
    this.transaction(() => {
      const admin = this.getAdminByUser(adminId);
      if (!admin) throw new DomainError('forbidden', 'Нет доступа к настройкам');
      const cutoff = this.now() - VISIT_MS;
      const unfinished = this.db.prepare(`
        SELECT 1 FROM slots WHERE admin_id=? AND occupied>0 AND starts_at>? AND occupied>? LIMIT 1
      `);
      if (admin.time_zone !== schedule.timeZone && unfinished.get(adminId, cutoff, 0)) {
        throw new DomainError('timezone_locked', 'Нельзя менять часовой пояс при активных записях');
      }
      const overCapacity = unfinished.get(adminId, cutoff, schedule.capacity);
      if (overCapacity) {
        throw new DomainError('capacity_too_low', 'Нельзя уменьшить лимит ниже числа уже записанных клиентов');
      }
      this.db.prepare('UPDATE admins SET mode=?,capacity=?,time_zone=? WHERE user_id=?')
        .run(schedule.mode, schedule.capacity, schedule.timeZone, adminId);
      this.db.prepare('DELETE FROM work_days WHERE admin_id=?').run(adminId);
      const insert = this.db.prepare('INSERT INTO work_days (admin_id,weekday,start_min,end_min) VALUES (?,?,?,?)');
      for (const day of schedule.days) insert.run(adminId, day.weekday, day.start, day.end);
    });
  }

  private occupiedSlots(admin: Admin, day: string): Map<number, number> {
    // Include bookings retained from earlier versions of the weekly schedule.
    const rows = all<{ start_min: number; occupied: number }>(this.db.prepare(`
      SELECT start_min,occupied FROM slots WHERE admin_id=? AND day=? AND time_zone=? AND occupied>0
    `).all(admin.user_id, day, admin.time_zone));
    return new Map(rows.map(slot => [slot.start_min, slot.occupied]));
  }

  availability(slug: string, day: string): SlotAvailability[] {
    const admin = this.getAdminBySlug(slug);
    if (!admin) throw new DomainError('not_found', 'Календарь не найден');
    validateBookableDate(day, admin.time_zone, this.clock());
    const work = one<WorkDay>(this.db.prepare(`
      SELECT weekday,start_min as start,end_min as end FROM work_days WHERE admin_id=? AND weekday=?
    `).get(admin.user_id, dayOfWeek(day)));
    if (!work) return [];
    const counts = this.occupiedSlots(admin, day);
    const capacity = admin.mode === 'individual' ? 1 : admin.capacity;
    return slotStarts(work.start, work.end)
      .filter(start => {
        if (overlapsOtherSlot(counts, start)) return false;
        const instant = resolveSlotInstant(day, start, admin.time_zone);
        return instant !== undefined && instant > this.now();
      })
      .map(start => {
        const booked = counts.get(start) ?? 0;
        return { start, label: fromMinutes(start), booked, capacity, free: Math.max(0, capacity - booked) };
      });
  }

  book(input: {
    slug: string; day: string; start: number; firstName: string; lastName: string; phone: string
  }): { bookingId: string; userId: string; eventId: string } {
    const first = validateName(input.firstName, 'Имя');
    const last = validateName(input.lastName, 'Фамилия');
    const phone = validatePhone(input.phone);
    if (!Number.isInteger(input.start) || input.start < 0 || input.start >= 1440) {
      throw new DomainError('invalid_time', 'Неверное время');
    }
    return this.transaction(() => {
      const admin = this.getAdminBySlug(input.slug);
      if (!admin) throw new DomainError('not_found', 'Календарь не найден');
      const instant = validateFutureSlot(input.day, input.start, admin.time_zone, this.clock());
      const work = one<WorkDay>(this.db.prepare(`
        SELECT weekday,start_min as start,end_min as end FROM work_days WHERE admin_id=? AND weekday=?
      `).get(admin.user_id, dayOfWeek(input.day)));
      if (!work || !slotStarts(work.start, work.end).includes(input.start) ||
          overlapsOtherSlot(this.occupiedSlots(admin, input.day), input.start)) {
        throw new DomainError('invalid_slot', 'Время больше не доступно для записи');
      }
      const user = this.getOrCreateUser(first, last, phone);
      const slotId = slotKey(admin.user_id, input.day, input.start, admin.time_zone);
      this.db.prepare(`
        INSERT INTO slots (id,admin_id,day,start_min,time_zone,starts_at) VALUES (?,?,?,?,?,?)
        ON CONFLICT(id) DO NOTHING
      `).run(slotId, admin.user_id, input.day, input.start, admin.time_zone, instant);
      const duplicate = one<{ id: string }>(this.db.prepare(`
        SELECT id FROM bookings WHERE slot_id=? AND user_id=? AND status='active'
      `).get(slotId, user.id));
      if (duplicate) throw new DomainError('already_booked', 'Вы уже записаны на это время');
      const max = admin.mode === 'individual' ? 1 : admin.capacity;
      const result = this.db.prepare('UPDATE slots SET occupied=occupied+1 WHERE id=? AND occupied < ?').run(slotId, max);
      if (Number(result.changes) !== 1) throw new DomainError('slot_full', 'Все места на это время уже заняты');
      const bookingId = randomUUID();
      const now = this.now();
      this.db.prepare(`
        INSERT INTO bookings(id,slot_id,user_id,first_name,last_name,phone_snapshot,status,created_at)
        VALUES (?,?,?,?,?,?,?,?)
      `).run(bookingId, slotId, user.id, first, last, phone, 'active', now);
      const eventId = randomUUID();
      const payload = JSON.stringify({
        id: eventId, type: 'booking.created', occurredAt: new Date(now).toISOString(),
        booking: {
          id: bookingId, administratorId: admin.user_id, calendarSlug: admin.slug,
          businessName: admin.business_name, date: input.day, startTime: fromMinutes(input.start),
          durationMinutes: 60, timeZone: admin.time_zone,
          client: { firstName: first, lastName: last, phone }
        }
      });
      this.db.prepare(`
        INSERT INTO webhook_outbox(id,booking_id,payload_json,status,attempts,next_attempt_at)
        VALUES (?,?,?,?,?,?)
      `).run(eventId, bookingId, payload, 'pending', 0, now);
      return { bookingId, userId: user.id, eventId };
    });
  }

  cancelBooking(userId: string, bookingId: string): void {
    this.transaction(() => {
      const booking = one<{ id: string; slot_id: string; status: string; starts_at: number; user_id: string }>(
        this.db.prepare('SELECT b.id,b.slot_id,b.status,b.user_id,s.starts_at FROM bookings b JOIN slots s ON s.id=b.slot_id WHERE b.id=?').get(bookingId)
      );
      if (!booking || booking.user_id !== userId) throw new DomainError('not_found', 'Запись не найдена');
      if (booking.status !== 'active') throw new DomainError('already_cancelled', 'Запись уже отменена');
      const now = this.now();
      if (booking.starts_at <= now) throw new DomainError('visit_started', 'Отмена возможна только до начала визита');
      this.db.prepare("UPDATE bookings SET status='cancelled',cancelled_at=? WHERE id=? AND status='active'")
        .run(now, bookingId);
      const result = this.db.prepare('UPDATE slots SET occupied=occupied-1 WHERE id=? AND occupied>0').run(booking.slot_id);
      if (Number(result.changes) !== 1) throw new Error('Inconsistent slot occupancy during cancellation');
    });
  }

  listCustomerBookings(userId: string): CustomerBooking[] {
    const now = this.now();
    return all<CustomerBooking>(this.db.prepare(`
      SELECT b.id,s.day,s.start_min,${VISIT_STATUS} AS status,b.created_at,a.business_name,s.time_zone,a.slug,
        u.first_name AS admin_first_name,u.last_name AS admin_last_name
      FROM bookings b JOIN slots s ON b.slot_id=s.id
      JOIN admins a ON s.admin_id=a.user_id JOIN users u ON u.id=a.user_id
      WHERE b.user_id=? ${VISIT_ORDER}
    `).all({ $now: now, $cutoff: now - VISIT_MS }, userId));
  }

  listAdminBookings(adminId: string): AdminBooking[] {
    const now = this.now();
    return all<AdminBooking>(this.db.prepare(`
      SELECT b.id,s.day,s.start_min,s.time_zone,${VISIT_STATUS} AS status,b.first_name,b.last_name,b.phone_snapshot as phone
      FROM bookings b JOIN slots s ON b.slot_id=s.id WHERE s.admin_id=?
      ${VISIT_ORDER} LIMIT 100
    `).all({ $now: now, $cutoff: now - VISIT_MS }, adminId));
  }

  outboxStats(adminId: string): { pending: number; delivered: number } {
    const rows = all<{ status: string; total: number }>(this.db.prepare(`
      SELECT o.status,COUNT(*) AS total FROM webhook_outbox o
      JOIN bookings b ON b.id=o.booking_id JOIN slots s ON s.id=b.slot_id
      WHERE s.admin_id=? GROUP BY o.status
    `).all(adminId));
    return {
      pending: rows.find(row => row.status === 'pending')?.total ?? 0,
      delivered: rows.find(row => row.status === 'delivered')?.total ?? 0
    };
  }

  pendingEvents(limit = 10, adminId?: string, force = false): OutboxEvent[] {
    if (adminId) return all<OutboxEvent>(this.db.prepare(`
      SELECT o.id,o.payload_json,o.attempts,o.status,o.next_attempt_at,o.last_error
      FROM webhook_outbox o JOIN bookings b ON b.id=o.booking_id JOIN slots s ON s.id=b.slot_id
      WHERE o.status='pending' AND s.admin_id=? AND (?=1 OR o.next_attempt_at<=?)
      ORDER BY o.next_attempt_at LIMIT ?
    `).all(adminId, force ? 1 : 0, this.now(), limit));
    return all<OutboxEvent>(this.db.prepare(`
      SELECT id,payload_json,attempts,status,next_attempt_at,last_error FROM webhook_outbox
      WHERE status='pending' AND next_attempt_at<=? ORDER BY next_attempt_at LIMIT ?
    `).all(this.now(), limit));
  }

  getEvent(id: string): OutboxEvent | undefined {
    return one<OutboxEvent>(this.db.prepare('SELECT * FROM webhook_outbox WHERE id=?').get(id));
  }

  markWebhookDelivered(id: string): void {
    this.db.prepare("UPDATE webhook_outbox SET status='delivered',attempts=attempts+1,delivered_at=?,last_error=NULL WHERE id=? AND status='pending'")
      .run(this.now(), id);
  }

  markWebhookFailed(id: string, reason: string): void {
    const event = this.getEvent(id);
    if (!event || event.status !== 'pending') return;
    const next = this.now() + Math.min(60_000, (2 ** Math.min(event.attempts, 6)) * 2_000);
    this.db.prepare('UPDATE webhook_outbox SET attempts=attempts+1,next_attempt_at=?,last_error=? WHERE id=? AND status=\'pending\'')
      .run(next, reason.slice(0, 500), id);
  }

  receiveWebhook(eventId: string, payload: string): void {
    this.db.prepare('INSERT OR IGNORE INTO webhook_receipts(event_id,payload_json,received_at) VALUES (?,?,?)')
      .run(eventId, payload, this.now());
  }

  receivedWebhooks(adminId: string): Receipt[] {
    return all<Receipt>(this.db.prepare(`
      SELECT r.event_id,r.payload_json,r.received_at FROM webhook_receipts r
      JOIN webhook_outbox o ON r.event_id=o.id
      JOIN bookings b ON o.booking_id=b.id JOIN slots s ON b.slot_id=s.id
      WHERE s.admin_id=? ORDER BY r.received_at DESC LIMIT 20
    `).all(adminId));
  }

  getBooking(id: string): { id: string; status: VisitStatus; slot_id: string } | undefined {
    const now = this.now();
    return one<{ id: string; status: VisitStatus; slot_id: string }>(this.db.prepare(`
      SELECT b.id,${VISIT_STATUS} AS status,b.slot_id FROM bookings b JOIN slots s ON s.id=b.slot_id WHERE b.id=?
    `).get({ $now: now, $cutoff: now - VISIT_MS }, id));
  }
}

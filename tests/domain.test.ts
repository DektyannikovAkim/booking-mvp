import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  addDays, dayOfWeek, DomainError, localClock, slotStarts, toMinutes, validateDay,
  validateName, validatePhone, validateSchedule, validateFutureSlot, verifyDemoCode
} from '../src/domain.js';

const now = new Date('2026-12-24T09:00:00.000Z');

test('international phone normalization and rejection', () => {
  assert.equal(validatePhone('+7 (999) 123-45-67'), '+79991234567');
  assert.throws(() => validatePhone('89991234567'), { code: 'invalid_phone' });
  assert.throws(() => validatePhone('+000'), { code: 'invalid_phone' });
});

test('invalid names and HTML payload are rejected', () => {
  assert.equal(validateName('  Иван    Петров ', 'Имя'), 'Иван Петров');
  assert.throws(() => validateName('<script>', 'Имя'), { code: 'invalid_name' });
});

test('demo confirmation code', () => {
  assert.doesNotThrow(() => verifyDemoCode('0000'));
  assert.throws(() => verifyDemoCode('1234'), { code: 'invalid_code' });
});

test('date validation, arithmetic and ISO weekdays', () => {
  assert.equal(dayOfWeek('2026-12-24'), 4);
  assert.equal(dayOfWeek('2026-12-27'), 7);
  assert.equal(addDays('2026-12-31', 1), '2027-01-01');
  assert.throws(() => validateDay('2026-02-29'), { code: 'invalid_date' });
});

test('no fractional slots: exactly 60 minutes from arbitrary start', () => {
  assert.deepEqual(slotStarts(toMinutes('09:30'), toMinutes('12:00')), [570, 630]);
  assert.deepEqual(slotStarts(540, 599), []);
});

test('timezone respects local day and rejects past slots', () => {
  assert.deepEqual(localClock(now, 'Europe/Moscow'), { day: '2026-12-24', minutes: 720 });
  assert.deepEqual(localClock(now, 'UTC'), { day: '2026-12-24', minutes: 540 });
  assert.throws(() => validateFutureSlot('2026-12-24', 720, 'Europe/Moscow', now), { code: 'slot_in_past' });
  assert.doesNotThrow(() => validateFutureSlot('2026-12-25', 600, 'Europe/Moscow', now));
  assert.throws(() => validateFutureSlot('2027-02-01', 600, 'Europe/Moscow', now), { code: 'date_out_of_range' });
});

test('schedule validates unique workdays and group capacity', () => {
  const base = { mode: 'individual' as const, capacity: 100, timeZone: 'Europe/Moscow', days: [{ weekday: 1, start: 540, end: 600 }] };
  assert.equal(validateSchedule(base).capacity, 1);
  assert.throws(() => validateSchedule({ ...base, days: [] }), { code: 'no_working_days' });
  assert.throws(() => validateSchedule({ ...base, days: [base.days[0]!, base.days[0]!] }), { code: 'invalid_weekday' });
  assert.equal(validateSchedule({ ...base, mode: 'group', capacity: 100 }).capacity, 100);
  assert.throws(() => validateSchedule({ ...base, mode: 'group', capacity: 101 }), { code: 'invalid_capacity' });
  assert.throws(() => validateSchedule({ ...base, days: [{ weekday: 1, start: 540, end: 590 }] }), { code: 'invalid_hours' });
});

test('DomainError exposes an intentional public error code', () => {
  const err = new DomainError('slot_full', 'Мест нет');
  assert.equal(err.code, 'slot_full');
});

test('DST gaps and repeated hours are excluded rather than double-booked', async () => {
  const { resolveSlotInstant } = await import('../src/domain.js');
  assert.equal(resolveSlotInstant('2026-03-29', 120, 'Europe/Madrid'), undefined); // gap: 02:00 -> 03:00
  assert.equal(resolveSlotInstant('2026-10-25', 120, 'Europe/Madrid'), undefined); // twice: 02:00
  assert.equal(typeof resolveSlotInstant('2026-03-29', 540, 'Europe/Madrid'), 'number');
});

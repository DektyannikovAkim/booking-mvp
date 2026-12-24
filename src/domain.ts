/** Pure domain functions: booking rules are independent of HTTP and SQLite. */
export const SLOT_MINUTES = 60;
export const BOOKING_HORIZON_DAYS = 30;
export const OTP_DEMO = '0000';

export class DomainError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = 'DomainError';
  }
}

export function validateName(value: unknown, label: string): string {
  if (typeof value !== 'string') throw new DomainError('invalid_name', `${label}: укажите текст`);
  const normalized = value.trim().replace(/\s+/gu, ' ');
  if (normalized.length < 2 || normalized.length > 80 || /[<>\u0000-\u001f]/u.test(normalized)) {
    throw new DomainError('invalid_name', `${label}: 2–80 символов`);
  }
  return normalized;
}

export function stripPhoneFormatting(value: string): string {
  return value.replace(/[ ()-]/g, '');
}

export function validatePhone(value: unknown): string {
  if (typeof value !== 'string') throw new DomainError('invalid_phone', 'Укажите телефон');
  const phone = stripPhoneFormatting(value);
  if (!/^\+[1-9]\d{7,14}$/.test(phone) || (phone.startsWith('+7') && phone.length !== 12)) {
    throw new DomainError('invalid_phone', 'Телефон в международном формате, например +79991234567');
  }
  return phone;
}

export function verifyDemoCode(value: unknown): void {
  if (value !== OTP_DEMO) throw new DomainError('invalid_code', 'Неверный тестовый код');
}

export function validateTimeZone(value: unknown): string {
  if (typeof value !== 'string' || value.length > 80) throw new DomainError('invalid_timezone', 'Некорректный часовой пояс');
  try { new Intl.DateTimeFormat('en-US', { timeZone: value }); }
  catch { throw new DomainError('invalid_timezone', 'Некорректный часовой пояс'); }
  return value;
}

export function toMinutes(value: unknown): number {
  if (typeof value !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) {
    throw new DomainError('invalid_time', 'Время в формате ЧЧ:ММ');
  }
  const [hours, minutes] = value.split(':').map(Number);
  return (hours ?? 0) * 60 + (minutes ?? 0);
}

export function fromMinutes(total: number): string {
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

export function validateDay(day: unknown): string {
  if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day)) {
    throw new DomainError('invalid_date', 'Некорректная дата');
  }
  const parsed = new Date(`${day}T12:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== day) {
    throw new DomainError('invalid_date', 'Несуществующая дата');
  }
  return day;
}

export function addDays(day: string, offset: number): string {
  const date = new Date(`${day}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + offset);
  return date.toISOString().slice(0, 10);
}

export function dayOfWeek(day: string): number {
  const weekday = new Date(`${day}T12:00:00Z`).getUTCDay();
  return weekday === 0 ? 7 : weekday;
}

export function localClock(now: Date, timeZone: string): { day: string; minutes: number } {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  }).formatToParts(now);
  const pick = (type: string): number => Number(parts.find(p => p.type === type)?.value);
  return {
    day: `${pick('year')}-${String(pick('month')).padStart(2, '0')}-${String(pick('day')).padStart(2, '0')}`,
    minutes: pick('hour') * 60 + pick('minute')
  };
}

export function validateBookableDate(day: string, timeZone: string, now: Date): void {
  validateDay(day);
  const today = localClock(now, timeZone).day;
  if (day < today || day >= addDays(today, BOOKING_HORIZON_DAYS)) {
    throw new DomainError('date_out_of_range', 'Запись доступна только на ближайшие 30 дней');
  }
}

/** Resolves a local wall-clock slot to one unambiguous UTC instant.
 * Returns undefined for DST gaps and repeated clock-hours. */
export function resolveSlotInstant(day: string, startMinutes: number, timeZone: string): number | undefined {
  validateDay(day);
  validateTimeZone(timeZone);
  const [year, month, dayOfMonth] = day.split('-').map(Number);
  const localEpoch = Date.UTC(year!, month! - 1, dayOfMonth!, Math.floor(startMinutes / 60), startMinutes % 60);
  const offsets = new Set<number>();
  for (const delta of [-86_400_000, -3_600_000, 0, 3_600_000, 86_400_000]) {
    const epoch = localEpoch + delta;
    const local = localClock(new Date(epoch), timeZone);
    const asUtc = Date.parse(`${local.day}T00:00:00Z`) + local.minutes * 60_000;
    offsets.add(asUtc - epoch);
  }
  const matches = [...offsets].map(offset => localEpoch - offset).filter(epoch => {
    const local = localClock(new Date(epoch), timeZone);
    return local.day === day && local.minutes === startMinutes;
  });
  return matches.length === 1 ? matches[0] : undefined;
}

export function validateFutureSlot(day: string, startMinutes: number, timeZone: string, now: Date): number {
  validateBookableDate(day, timeZone, now);
  const instant = resolveSlotInstant(day, startMinutes, timeZone);
  if (instant === undefined) {
    throw new DomainError('invalid_slot', 'Этот час недоступен из-за перехода на летнее или зимнее время');
  }
  if (instant <= now.getTime()) {
    throw new DomainError('slot_in_past', 'На прошедшее время записаться нельзя');
  }
  return instant;
}

export function slotStarts(start: number, end: number): number[] {
  const result: number[] = [];
  for (let minute = start; minute + SLOT_MINUTES <= end; minute += SLOT_MINUTES) result.push(minute);
  return result;
}

export type WorkDay = { weekday: number; start: number; end: number };
export type Schedule = { mode: 'individual' | 'group'; capacity: number; timeZone: string; days: WorkDay[] };

export function validateSchedule(input: Schedule): Schedule {
  if (input.mode !== 'individual' && input.mode !== 'group') throw new DomainError('invalid_mode', 'Неверный формат записи');
  const capacity = input.mode === 'individual' ? 1 : input.capacity;
  if (!Number.isInteger(capacity) || capacity < (input.mode === 'group' ? 2 : 1) || capacity > 100) throw new DomainError('invalid_capacity', 'В группе допускается от 2 до 100 участников');
  if (input.days.length === 0) throw new DomainError('no_working_days', 'Выберите хотя бы один рабочий день');
  const seen = new Set<number>();
  for (const day of input.days) {
    if (!Number.isInteger(day.weekday) || day.weekday < 1 || day.weekday > 7 || seen.has(day.weekday)) {
      throw new DomainError('invalid_weekday', 'Ошибка в списке рабочих дней');
    }
    seen.add(day.weekday);
    if (!Number.isInteger(day.start) || !Number.isInteger(day.end) || day.start < 0 || day.end > 1439 || day.end - day.start < 60) {
      throw new DomainError('invalid_hours', 'Рабочее время должно включать минимум 60 минут в пределах одного дня');
    }
  }
  return { mode: input.mode, capacity, timeZone: validateTimeZone(input.timeZone), days: input.days };
}

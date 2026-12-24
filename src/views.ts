import { createHash } from 'node:crypto';
import { formatPhone } from './phone.js';
import { readFileSync } from 'node:fs';
import { addDays, BOOKING_HORIZON_DAYS, fromMinutes, localClock } from './domain.js';
import type { Admin, BookingStore, CustomerBooking, SlotAvailability, User, VisitStatus } from './db.js';

// Pin the optional formatter in CSP. Never interpolate user data into the script.
const phoneScript = readFileSync(new URL('./phone.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
export const phoneScriptHash = createHash('sha256').update(phoneScript).digest('base64');

const scheduleScript = `const form = document.querySelector('form[action="/admin/settings"]');
const capacity = form.elements.namedItem('capacity');
function syncSchedule() {
  capacity.disabled = form.elements.namedItem('mode').value !== 'group';
  capacity.closest('label').hidden = capacity.disabled;
  for (const row of form.querySelectorAll('.day-row')) {
    const off = !row.querySelector('input[type="checkbox"]').checked;
    for (const time of row.querySelectorAll('input[type="time"]')) time.disabled = off;
  }
}
form.addEventListener('change', syncSchedule);
window.addEventListener('pageshow', syncSchedule);
syncSchedule();`;
export const scheduleScriptHash = createHash('sha256').update(scheduleScript).digest('base64');

// Keep the demo self-contained without additional HTTP routes or third-party assets.
const dancePhoto = `<img class="dance-photo" alt="" width="2172" height="724"
  src="data:image/webp;base64,${readFileSync(new URL('../../public/dance.webp', import.meta.url)).toString('base64')}">`;
const lineIcon = (path: string) => `<svg aria-hidden="true" viewBox="0 0 40 40" width="40" height="40"
  fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="${path}"/></svg>`;

const visitLabels: Record<VisitStatus, string> = {
  active: 'Подтверждена', in_progress: 'Идёт визит', completed: 'Завершена', cancelled: 'Отменена'
};
const WEEK_DAYS = ['Понедельник', 'Вторник', 'Среда', 'Четверг', 'Пятница', 'Суббота', 'Воскресенье'];
const ZONES = ['Europe/Moscow', 'Europe/Madrid', 'Europe/Berlin', 'Asia/Almaty', 'Asia/Yekaterinburg', 'UTC'];
const messages: Record<string, string> = {
  booked_login: 'Запись подтверждена. Войдите по телефону, чтобы открыть личный кабинет.',
  registered_login: 'Регистрация завершена. Войдите по телефону, чтобы настроить расписание.',
  registered: 'Регистрация завершена. Теперь настройте расписание.',
  signed_in: 'Вы вошли в аккаунт.',
  settings_saved: 'Расписание сохранено. Ссылка уже доступна клиентам.',
  booked: 'Запись подтверждена! Она появилась в вашем личном кабинете.',
  cancelled: 'Запись отменена. Освободившееся место снова доступно.',
  logged_out: 'Вы вышли из аккаунта.',
  retried: 'Повторная отправка webhook запущена.',
};
const errors: Record<string, string> = {
  invalid_code: 'Неверный код. Для тестирования используйте 0000.',
  invalid_name: 'Проверьте имя и фамилию (от 2 до 80 символов).',
  account_mismatch: 'Вы вошли под другим номером. Чтобы сменить аккаунт, сначала выйдите.',
  invalid_phone: 'Нужен номер в международном формате, например +7 999 123-45-67.',
  already_admin: 'Аккаунт администратора уже существует. Войдите.',
  not_found: 'Запись или аккаунт не найден.',
  invalid_business: 'Проверьте название бизнеса (не более 120 символов).',
  invalid_capacity: 'Количество мест должно быть от 2 до 100.',
  capacity_too_low: 'Нельзя снизить лимит: на одном из интервалов уже записано больше клиентов.',
  invalid_hours: 'Каждый рабочий день должен включать минимум 60 минут.',
  no_working_days: 'Выберите хотя бы один рабочий день.',
  timezone_locked: 'Нельзя менять часовой пояс, пока есть активные записи.',
  invalid_slot: 'Время больше недоступно. Выберите другой интервал.',
  slot_full: 'Места закончились. Попробуйте другое время.',
  already_booked: 'Вы уже записаны на это время.',
  slot_in_past: 'Нельзя записаться на прошедшее время.',
  date_out_of_range: 'Запись возможна на ближайшие 30 дней.',
  visit_started: 'Отменить запись можно только до начала визита.',
  already_cancelled: 'Эта запись уже отменена.',
  invalid_request: 'Проверьте заполнение формы и попробуйте ещё раз.',
  csrf: 'Страница устарела. Обновите её и повторите действие.',
  forbidden: 'Недостаточно прав для этого действия.',
  busy: 'Сервис занят, попробуйте ещё раз.',
};

export function h(value: unknown): string {
  return String(value ?? '').replace(/[&<>"']/g, symbol => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[symbol] ?? symbol);
}
const csrfField = (token: string): string => `<input type="hidden" name="_csrf" value="${h(token)}">`;
const icon = (character: string, label: string) => `<span class="mini-icon" aria-label="${h(label)}">${character}</span>`;

function banner(params: URLSearchParams): string {
  const notice = params.get('notice') || '';
  const error = params.get('error') || '';
  if (notice in messages) return `<div role="status" class="alert alert-success">${h(messages[notice] ?? '')}</div>`;
  if (error in errors) return `<div role="alert" class="alert alert-error">${h(errors[error] ?? '')}</div>`;
  return '';
}

export function layout(title: string, content: string, user: User | undefined, admin: Admin | undefined,
  csrf: string, query: URLSearchParams): string {
  const right = user ? `
    <a class="nav-link" href="/me">Мои записи</a>
    ${admin ? '<a class="nav-link" href="/admin">Управление расписанием</a>' : '<a class="nav-link" href="/register">Создать свой календарь</a>'}
    <form method="post" action="/logout" class="inline-form">${csrfField(csrf)}<button class="nav-link nav-logout" type="submit">Выйти</button></form>
  ` : '<a class="nav-link how-link" href="/#how">Как это работает</a><a class="nav-link" href="/login">Войти</a><a href="/register" class="button button-small">Создать календарь</a>';
  return `<!doctype html><html lang="ru"><head>
    <meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <title>${h(title)} · Время для вас</title>
    <meta name="description" content="Простая запись к специалистам и управление расписанием.">
    <link rel="stylesheet" href="/styles.css">
    ${content.includes('type="tel"') ? `<script type="module">${phoneScript}</script>` : ''}
  </head><body>
  <div class="site-shell"><header class="topbar"><a class="brand" href="/" aria-label="Время для вас, главная">
    <svg aria-hidden="true" viewBox="0 0 151 53" width="151" height="53">
      <g fill="none" stroke="currentColor" stroke-width="4.3" stroke-linecap="round" stroke-linejoin="round">
        <path d="M4 26V6h11a5 5 0 0 1 0 10H4m11 0h1a5 5 0 0 1 0 10H4 M29 38V16a10 10 0 1 1 10 10 10 10 0 0 1-10-10 M74 24a10.5 10.5 0 1 1 3-8H57 M85 26V6l12 16 12-16v20 M137 26V6h-11a6 6 0 0 0 0 12h11m-10 0-8 8"/>
      </g>
      <text x="50" y="46" fill="#687175" font-size="18" letter-spacing="2">для вас</text>
    </svg>
  </a><nav class="navigation" aria-label="Главное меню">${right}</nav></header>
  <main id="content">${banner(query)}${content}</main>
  <footer class="footer"><span>Время для вас · демонстрационный прототип</span><span>Код подтверждения для тестирования: <strong>0000</strong></span></footer>
  </div></body></html>`;
}

export function home(): string {
  return `<section class="hero">
    ${dancePhoto}
    <div class="hero-copy"><h1>Ваше время <br>для танцев</h1>
      <p>Онлайн-запись на индивидуальные<br>и групповые занятия</p>
    </div>
  </section>
  <div class="actions">
    <a class="button button-outline" href="/register">Создать календарь</a>
    <a class="button button-outline" href="/login">Войти в личный кабинет</a>
  </div>
  <section id="how"><h2 class="ruled">Как это работает</h2>
  <div class="features">
    <div>${lineIcon('M6 8h28v26H6z M6 16h28 M13 5v6 M27 5v6 M12 22h3m4 0h3m4 0h3M12 28h3m4 0h3')}
      <h3>Настройте расписание</h3><p>Выберите рабочие дни, время занятий и число мест в группе.</p></div>
    <div>${lineIcon('M16 24l8-8 M18 12l5-5a7 7 0 0 1 10 10l-6 6a7 7 0 0 1-10 0 M22 28l-5 5A7 7 0 0 1 7 23l6-6a7 7 0 0 1 10 0')}
      <h3>Поделитесь ссылкой</h3><p>Отправьте ученикам ссылку на свой календарь со свободными часами.</p></div>
    <div>${lineIcon('M22 12a6 6 0 1 1-12 0 6 6 0 1 1 12 0 M22 24a13 13 0 0 0-18 10h16 M24 29l4 4 9-11')}
      <h3>Принимайте записи</h3><p>Ученики сами выбирают время и могут отменить запись до начала занятия.</p></div>
  </div></section>`;
}

function formFrame(title: string, subtitle: string, form: string, aside: string): string {
  return `<div class="form-layout"><section class="surface form-panel"><h1 class="page-title">${title}</h1>
    <p class="section-description">${subtitle}</p>${form}</section><aside class="aside-panel">${dancePhoto}<p>${aside}</p></aside></div>`;
}

export function register(csrf: string, user?: User): string {
  return formFrame('Создайте свой календарь', 'Заполните несколько полей. Код подтверждения пока тестовый.', `
  <form method="post" action="/register" class="form-grid">${csrfField(csrf)}
    <div class="two-cols"><label>Имя<input name="firstName" autocomplete="given-name" required minlength="2" maxlength="80" value="${h(user?.first_name)}" placeholder="Алексей"></label>
    <label>Фамилия<input name="lastName" autocomplete="family-name" required minlength="2" maxlength="80" value="${h(user?.last_name)}" placeholder="Петров"></label></div>
    <label>Номер телефона<input name="phone" ${user ? 'readonly' : ''} value="${h(formatPhone(user?.phone ?? ''))}" type="tel" autocomplete="tel" required placeholder="+7 999 123-45-67"></label>
    <label>Название бизнеса <small>(необязательно)</small><input name="businessName" maxlength="120" placeholder="Например, Студия танцев"></label>
    <label>Код подтверждения<input name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{4}" maxlength="4" required value="0000"></label>
    <button class="button button-block" type="submit">Зарегистрироваться <span aria-hidden="true">↗</span></button>
    <p class="field-note">Уже зарегистрированы? <a href="/login">Войти</a></p>
  </form>`, 'Настройте расписание занятий и отправьте ссылку ученикам.');
}

export function login(csrf: string): string {
  return formFrame('С возвращением!', 'Единый вход для клиентов и администраторов.', `
    <form method="post" action="/login" class="form-grid">${csrfField(csrf)}
      <label>Номер телефона<input name="phone" type="tel" autocomplete="tel" required placeholder="+7 999 123-45-67"></label>
      <label>Код подтверждения<input name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{4}" maxlength="4" required value="0000"></label>
      <button class="button button-block" type="submit">Войти <span aria-hidden="true">↗</span></button>
      <p class="field-note">Нет календаря? <a href="/register">Создать бесплатно</a></p>
    </form>`, 'Все ваши записи в одном месте.');
}

const dayPlural = (n: number) => n === 1 ? 'место' : n < 5 ? 'места' : 'мест';

export function bookingPage(store: BookingStore, admin: Admin, date: string, slots: SlotAvailability[],
  csrf: string, user?: User): string {
  const localToday = localClock(new Date(store.now()), admin.time_zone).day;
  const buttons = Array.from({ length: BOOKING_HORIZON_DAYS }, (_, index) => {
    const day = addDays(localToday, index);
    const d = new Date(`${day}T12:00:00Z`);
    const label = new Intl.DateTimeFormat('ru-RU', { weekday: 'short', timeZone: 'UTC' }).format(d);
    return `<a class="date-chip ${date === day ? 'selected' : ''}" href="/b/${encodeURIComponent(admin.slug)}?date=${day}" ${date === day ? 'aria-current="date"' : ''}>
      <span>${h(label)}</span><strong>${d.getUTCDate()}</strong><small>${h(new Intl.DateTimeFormat('ru-RU', { month: 'short', timeZone: 'UTC' }).format(d))}</small></a>`;
  }).join('');
  const free = slots.filter(s => s.free > 0);
  const times = slots.length ? `<div class="slot-grid">${slots.map(slot => slot.free
    ? `<label class="slot-pill"><input type="radio" name="start" value="${slot.start}" form="booking" required>
        <strong>${h(slot.label)}</strong><small>${slot.free} ${dayPlural(slot.free)} свободно</small></label>`
    : `<div class="slot-pill is-full"><strong>${h(slot.label)}</strong><small>Мест нет</small></div>`
  ).join('')}</div>` : `<div class="empty-state">На этот день свободного расписания нет. Выберите другую дату.</div>`;
  const switchAccount = user ? `<form method="post" action="/logout">${csrfField(csrf)}
    <input type="hidden" name="calendar" value="${h(admin.slug)}"><input type="hidden" name="day" value="${h(date)}">
    <button class="nav-link" type="submit">Сменить аккаунт</button></form>` : '';
  const booking = free.length ? `<div class="surface booking-form"><h2>Записаться</h2><p class="section-description">Нажмите на свободное время и подтвердите запись на ${h(formatDate(date))}.</p>${switchAccount}
    <form id="booking" method="post" action="/book" class="form-grid">${csrfField(csrf)}
      <input type="hidden" name="slug" value="${h(admin.slug)}"><input type="hidden" name="day" value="${h(date)}">
      <div class="two-cols"><label>Имя<input name="firstName" minlength="2" maxlength="80" required autocomplete="given-name" value="${h(user?.first_name)}"></label>
      <label>Фамилия<input name="lastName" minlength="2" maxlength="80" required autocomplete="family-name" value="${h(user?.last_name)}"></label></div>
      <label>Телефон<input type="tel" name="phone" ${user ? 'readonly' : ''} required autocomplete="tel" placeholder="+7 999 123-45-67" value="${h(formatPhone(user?.phone ?? ''))}"></label>
      <label>Код подтверждения<input name="code" inputmode="numeric" pattern="[0-9]{4}" maxlength="4" required value="0000"></label>
      <button type="submit" class="button button-block">Подтвердить запись <span aria-hidden="true">↗</span></button>
      <p class="field-note">Продолжительность визита: 60 минут. Код для демонстрации: 0000.</p>
    </form></div>` : `<div class="surface booking-form"><h2>Свободных мест нет</h2><p>Попробуйте выбрать другой день.</p></div>`;
  return `<div class="booking-header"><div><span class="eyebrow">ОНЛАЙН-ЗАПИСЬ</span><h1 class="page-title">${h(admin.business_name || `${admin.first_name} ${admin.last_name}`)}</h1>
      <p class="section-description">${h(admin.first_name)} ${h(admin.last_name)} · ${admin.mode === 'group' ? `Групповая запись до ${admin.capacity} чел.` : 'Индивидуальная запись'} · 60 мин</p></div>
      <span class="timezone">${icon('◷', 'Часовой пояс')} ${h(admin.time_zone)}</span></div>
    <div class="booking-columns"><section><div class="surface calendar-box"><h2>Выберите дату</h2><div class="dates">${buttons}</div>
      <div class="section-separator"></div><h2>Выберите время</h2>${times}</div></section>${booking}</div>`;
}

export function dashboard(store: BookingStore, admin: Admin, csrf: string): string {
  const days = new Map(store.getWorkDays(admin.user_id).map(d => [d.weekday, d]));
  const dayRows = WEEK_DAYS.map((day, index) => {
    const n = index + 1;
    const val = days.get(n);
    return `<div class="day-row"><label class="day-label"><input type="checkbox" name="day_${n}" ${val ? 'checked' : ''}><span>${day}</span></label>
      <span class="day-off">Выходной</span><div class="time-pair"><label><span class="sr-only">Начало ${day}</span><input type="time" name="start_${n}" value="${fromMinutes(val?.start ?? 540)}"></label>
      <span aria-hidden="true">—</span><label><span class="sr-only">Конец ${day}</span><input type="time" name="end_${n}" value="${fromMinutes(val?.end ?? 1080)}"></label></div></div>`;
  }).join('');
  const list = store.listAdminBookings(admin.user_id);
  const stats = store.outboxStats(admin.user_id);
  const calendarUrl = `/b/${admin.slug}`;
  const records = list.length ? `<div class="table-scroll"><table><thead><tr><th>Дата и время</th><th>Клиент</th><th>Телефон</th><th>Статус</th></tr></thead><tbody>${list.map(row => `
      <tr><td>${h(formatDate(row.day))}, ${fromMinutes(row.start_min)} · ${h(row.time_zone)}</td><td>${h(row.first_name)} ${h(row.last_name)}</td><td>${h(formatPhone(row.phone))}</td><td><span class="status ${row.status === 'active' ? 'positive' : ''}">${visitLabels[row.status]}</span></td></tr>
    `).join('')}</tbody></table></div>` : `<p class="empty-state">Пока ни одной записи. Отправьте клиентам ссылку на календарь.</p>`;
  return `<section class="dashboard-heading"><div><span class="eyebrow">РАБОЧЕЕ ПРОСТРАНСТВО</span>
      <h1 class="page-title">${h(admin.business_name || 'Ваш календарь')}</h1><p class="section-description">Управляйте расписанием, ссылкой и записями клиентов.</p></div>
      <a class="button button-outline" href="${calendarUrl}" target="_blank" rel="noopener">Открыть календарь ↗</a></section>
      <div class="link-share"><div><span class="field-note">ВАША ССЫЛКА ДЛЯ КЛИЕНТОВ</span><p><a href="${calendarUrl}">${h(calendarUrl)}</a></p></div><span class="status positive">Активна</span></div>
      <div class="admin-columns"><section class="surface settings-panel"><h2>Настройки расписания</h2><p class="section-description">Один интервал записи длится ровно 60 минут.</p>
      <form method="post" action="/admin/settings" class="form-grid">${csrfField(csrf)}
        <fieldset class="no-border"><legend>Еженедельное расписание</legend><p class="field-note">Отметьте рабочие дни и укажите часы. Расписание повторяется каждую неделю.</p><div class="day-list">${dayRows}</div></fieldset>
        <fieldset class="no-border"><legend>Формат записи</legend><div class="radio-cards">
          <label><input type="radio" name="mode" value="individual" ${admin.mode === 'individual' ? 'checked' : ''}> Индивидуальная · 1 клиент</label>
          <label><input type="radio" name="mode" value="group" ${admin.mode === 'group' ? 'checked' : ''}> Групповая · несколько клиентов</label>
        </div></fieldset>
        <label>Максимальное количество участников в группе (от 2 до 100)<input type="number" name="capacity" min="2" max="100" value="${Math.max(2, admin.capacity)}" required></label>
        <label>Часовой пояс<select name="timezone">${ZONES.map(zone => `<option value="${zone}" ${zone === admin.time_zone ? 'selected' : ''}>${zone}</option>`).join('')}</select></label>
        <button class="button" type="submit">Сохранить расписание</button>
      </form><script type="module">${scheduleScript}</script></section><aside class="surface info-panel"><span class="eyebrow">ИНТЕГРАЦИЯ</span><h2>Webhook</h2>
      <p class="section-description">После записи создаётся событие и отправляется во внешнюю систему. Неудачные отправки повторяются.</p>
      <div class="stat-row"><span>Доставлено</span><strong>${stats.delivered}</strong></div><div class="stat-row"><span>Ожидает отправки</span><strong>${stats.pending}</strong></div>
      <form method="post" action="/admin/retry">${csrfField(csrf)}<button type="submit" class="button button-outline button-block">Повторить отправку</button></form>
      <p class="field-note">Встроенный демонстрационный приёмник доступен в <a href="/admin/webhooks">журнале webhook</a>.</p></aside></div>
      <section class="surface records-panel"><div class="section-header"><h2>Записи клиентов</h2><span class="field-note">До 100 записей · сначала ближайшие</span></div>${records}</section>`;
}

function formatDate(day: string): string {
  return new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })
    .format(new Date(`${day}T12:00:00Z`));
}

export function appointments(records: CustomerBooking[], csrf: string): string {
  const cards = records.length ? records.map(record => `<article class="appointment-card"><div><span class="eyebrow">${visitLabels[record.status]}</span>
      <h2>${h(record.business_name || `${record.admin_first_name} ${record.admin_last_name}`)}</h2>
      <p>${h(formatDate(record.day))} · <strong>${fromMinutes(record.start_min)}</strong> · ${h(record.time_zone)}</p>
      <a class="small-link" href="/b/${encodeURIComponent(record.slug)}">Календарь специалиста ↗</a></div>
      <div class="appointment-actions">${record.status === 'active' ? `<form method="post" action="/cancel">${csrfField(csrf)}<input type="hidden" name="bookingId" value="${h(record.id)}">
      <button class="button button-outline" type="submit">Отменить запись</button></form>` : ''}</div></article>`).join('')
    : `<div class="empty-state">У вас пока нет записей. Попросите ссылку на календарь у специалиста.</div>`;
  return `<section class="dashboard-heading"><div><span class="eyebrow">ЛИЧНЫЙ КАБИНЕТ</span><h1 class="page-title">Мои записи</h1>
    <p class="section-description">Здесь собраны все ваши бронирования у разных специалистов.</p></div></section>
    <div class="appointment-list">${cards}</div>`;
}

export function webhooksPage(store: BookingStore, adminId: string): string {
  const items = store.receivedWebhooks(adminId);
  return `<section class="dashboard-heading"><div><span class="eyebrow">ИНТЕГРАЦИЯ · DEMO</span><h1 class="page-title">Полученные webhook</h1>
  <p class="section-description">Приёмник проверяет HMAC-подпись и сохраняет события без дублирования.</p></div><a class="button button-outline" href="/admin">← К расписанию</a></section>
  <section class="surface records-panel">${items.length ? items.map(item => {
    let summary = 'booking.created';
    try { const json = JSON.parse(item.payload_json) as { booking?: { date?: string; startTime?: string } };
      summary = `booking.created · ${json.booking?.date ?? ''} ${json.booking?.startTime ?? ''}`;
    } catch { /* malformed JSON will still be preserved in the DB */ }
    return `<div class="webhook-row"><div><strong>${h(summary)}</strong><p class="field-note">Event ID: <code>${h(item.event_id)}</code></p></div><span class="status positive">Принято</span></div>`;
  }).join('') : '<p class="empty-state">Событий пока нет. Создайте тестовую запись.</p>'}</section>`;
}

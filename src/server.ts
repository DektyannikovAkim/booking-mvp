import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { readFileSync } from 'node:fs';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { readConfig } from './config.js';
import { BookingStore, type Admin, type User } from './db.js';
import { DomainError, localClock, stripPhoneFormatting, toMinutes, verifyDemoCode, type WorkDay } from './domain.js';
import { appointments, bookingPage, dashboard, home, layout, login, phoneScriptHash, register, scheduleScriptHash, webhooksPage } from './views.js';
import { signatureValid, WebhookDispatcher } from './webhooks.js';

const CONTENT_LIMIT = 16_384;
const SESSION_COOKIE = 'booking_session';
const CSRF_COOKIE = 'booking_csrf';
// CSS is loaded from the project directory so it also works after TypeScript compilation.
const CSS = readFileSync(fileURLToPath(new URL('../../public/styles.css', import.meta.url)), 'utf8');

export type ServerConfig = {
  store: BookingStore;
  demoPassword?: string;
  webhookUrl?: string;
  webhookSecret?: string;
  publicBaseUrl?: string;
  /** Automatic outbox retries; disable in unit tests to avoid lingering timers. */
  periodicRetries?: boolean;
  localOnly?: boolean;
};

function cookies(req: IncomingMessage): Record<string, string> {
  const result: Record<string, string> = {};
  for (const piece of (req.headers.cookie ?? '').split(';')) {
    const index = piece.indexOf('=');
    if (index < 0) continue;
    const name = piece.slice(0, index).trim();
    const value = piece.slice(index + 1).trim();
    if (name) result[name] = value;
  }
  return result;
}

function setCookie(res: ServerResponse, name: string, value: string, maxAge: number, secure: boolean): void {
  const attributes = [`${name}=${value}`, 'Path=/', 'HttpOnly', 'SameSite=Lax', `Max-Age=${maxAge}`];
  if (secure) attributes.push('Secure');
  const prev = res.getHeader('Set-Cookie');
  const all = Array.isArray(prev) ? [...prev] : prev ? [String(prev)] : [];
  res.setHeader('Set-Cookie', [...all, attributes.join('; ')]);
}

function ensureCsrf(req: IncomingMessage, res: ServerResponse, secure: boolean): string {
  const existing = cookies(req)[CSRF_COOKIE];
  if (existing && /^[a-f0-9]{64}$/.test(existing)) return existing;
  const token = randomBytes(32).toString('hex');
  setCookie(res, CSRF_COOKIE, token, 86400 * 7, secure);
  return token;
}

function respond(res: ServerResponse, status: number, html: string): void {
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
  res.end(html);
}

function redirect(res: ServerResponse, destination: string): void {
  res.writeHead(303, { Location: destination, 'cache-control': 'no-store' });
  res.end();
}

async function getRawBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of req) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    length += bytes.length;
    if (length > CONTENT_LIMIT) throw new DomainError('invalid_request', 'Размер запроса превышен');
    chunks.push(bytes);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function formBody(req: IncomingMessage): Promise<URLSearchParams> {
  if (!(req.headers['content-type'] ?? '').startsWith('application/x-www-form-urlencoded')) {
    throw new DomainError('invalid_request', 'Неподдерживаемый тип содержимого');
  }
  return new URLSearchParams(await getRawBody(req));
}

function checkCsrf(req: IncomingMessage, data: URLSearchParams, canonicalBase: string): void {
  const expected = cookies(req)[CSRF_COOKIE];
  const provided = data.get('_csrf');
  if (!expected || !provided || expected !== provided || !/^[a-f0-9]{64}$/.test(expected)) {
    throw new DomainError('csrf', 'Неправильный CSRF token');
  }
  const source = req.headers.origin ?? req.headers.referer;
  if (!source || URL.parse(source)?.origin !== new URL(canonicalBase).origin) {
    throw new DomainError('csrf', 'Нет подтверждения источника запроса');
  }
}

function field(data: URLSearchParams, name: string): string {
  return data.get(name) ?? '';
}

function positiveInt(value: string): number {
  const result = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(result)) throw new DomainError('invalid_request', 'Некорректное число');
  return result;
}

function fail(res: ServerResponse, error: unknown, path: string): void {
  if (!(error instanceof DomainError) || error.code === 'forbidden') throw error;
  redirect(res, `${path}${path.includes('?') ? '&' : '?'}error=${encodeURIComponent(error.code)}`);
}

function respondError(res: ServerResponse, error: unknown): void {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  if (error instanceof DomainError) {
    res.statusCode = ['csrf', 'forbidden'].includes(error.code) ? 403 : 400;
    res.end(error.message);
  } else if (error instanceof Error && /database is locked|SQLITE_BUSY/i.test(error.message)) {
    res.writeHead(503, { 'Retry-After': '1' });
    res.end('Сервис временно занят. Повторите попытку позже.');
  } else {
    console.error('Unexpected server error:', error);
    res.writeHead(500);
    res.end('Внутренняя ошибка сервера.');
  }
}

function userAdmin(store: BookingStore, req: IncomingMessage): { user?: User; admin?: Admin } {
  const user = store.userFromSession(cookies(req)[SESSION_COOKIE]);
  if (!user) return {};
  const admin = store.getAdminByUser(user.id);
  return { user, ...(admin ? { admin } : {}) };
}

function requireUser(user?: User): User {
  if (!user) throw new DomainError('forbidden', 'Войдите в аккаунт');
  return user;
}

function requireAdmin(admin?: Admin): Admin {
  if (!admin) throw new DomainError('forbidden', 'Нужен аккаунт администратора');
  return admin;
}

export function makeServer(config: ServerConfig): Server {
  const store = config.store;
  const secure = process.env.NODE_ENV === 'production' || config.publicBaseUrl?.startsWith('https://') === true;
  let port = 0;
  const secret = config.webhookSecret ?? process.env.WEBHOOK_SECRET ?? 'DEMO-ONLY-unsafe-secret';
  const dispatcher = new WebhookDispatcher(store, {
    secret,
    url: () => config.webhookUrl ?? `http://127.0.0.1:${port}/api/webhooks/demo`
  });
  function confirmCommitted(res: ServerResponse, userId: string, notice: 'registered' | 'booked'): void {
    try {
      setCookie(res, SESSION_COOKIE, store.createSession(userId), 7 * 86400, secure);
    } catch (error) {
      console.error('Session creation failed after commit:', error);
      redirect(res, '/login?notice=' + notice + '_login');
      return;
    }
    redirect(res, notice === 'registered' ? '/admin?notice=registered' : '/me?notice=booked');
  }

  const expectedAuth = config.demoPassword
    ? Buffer.from('Basic ' + Buffer.from('demo:' + config.demoPassword).toString('base64'))
    : undefined;
  const server = createServer(async (req, res) => {
    try {
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('X-Frame-Options', 'DENY');
      res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
      const script = req.method === 'GET' && /^(?:\/login|\/register|\/b\/)/.test(req.url ?? '')
        ? `'sha256-${phoneScriptHash}'`
        : req.method === 'GET' && /^\/admin(?:\?|$)/.test(req.url ?? '')
          ? `'sha256-${scheduleScriptHash}'` : "'none'";
      res.setHeader('Content-Security-Policy', `default-src 'self'; style-src 'self'; script-src ${script}; img-src 'self' data:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`);
      res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
      const host = req.headers.host ?? '127.0.0.1';
      if (config.localOnly && !config.publicBaseUrl &&
          host !== '127.0.0.1:' + port && host !== 'localhost:' + port &&
          !(port === 80 && ['127.0.0.1', 'localhost'].includes(host))) {
        throw new DomainError('forbidden', 'Недопустимый адрес сервера');
      }
      const base = config.publicBaseUrl ?? `http://${host}`;
      const url = URL.parse(req.url ?? '/', base);
      if (!url) throw new DomainError('invalid_request', 'Некорректный адрес');
      const path = url.pathname;
      // The internal receiver authenticates requests separately via HMAC.
      if (expectedAuth && !(path === '/api/webhooks/demo' && req.method === 'POST')) {
        const supplied = Buffer.from(req.headers.authorization ?? '');
        if (supplied.length !== expectedAuth.length || !timingSafeEqual(supplied, expectedAuth)) {
          res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Booking demo"', 'Cache-Control': 'no-store' });
          res.end('Demo access required');
          return;
        }
      }
      if (path === '/styles.css' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'text/css; charset=utf-8', 'cache-control': process.env.NODE_ENV === 'production' ? 'public,max-age=3600' : 'no-cache' });
        res.end(CSS);
        return;
      }
      if (path === '/health' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(JSON.stringify({ ok: true, service: 'booking-cto-mvp' }));
        return;
      }
      if (path === '/api/webhooks/demo' && req.method === 'POST') {
        const body = await getRawBody(req);
        const signature = req.headers['x-booking-signature'];
        const eventId = req.headers['x-event-id'];
        if (typeof eventId !== 'string' || !/^[0-9a-f-]{36}$/i.test(eventId) ||
            !signatureValid(body, typeof signature === 'string' ? signature : undefined, secret)) {
          res.writeHead(401); res.end('Invalid signature'); return;
        }
        try {
          const parsed = JSON.parse(body) as { id?: string; type?: string };
          if (parsed.id !== eventId || parsed.type !== 'booking.created') throw new Error('Bad payload');
        } catch { res.writeHead(400); res.end('Invalid payload'); return; }
        store.receiveWebhook(eventId, body);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"received":true}');
        return;
      }
      const { user, admin } = userAdmin(store, req);
      const csrf = ensureCsrf(req, res, secure);
      if (req.method === 'GET') {
        if (path === '/') { respond(res, 200, layout('Главная', home(), user, admin, csrf, url.searchParams)); return; }
        if (path === '/register') { respond(res, 200, layout('Регистрация', register(csrf, user), user, admin, csrf, url.searchParams)); return; }
        if (path === '/login') { respond(res, 200, layout('Вход', login(csrf), user, admin, csrf, url.searchParams)); return; }
        if (path === '/admin') {
          if (!admin) { redirect(res, '/login'); return; }
          respond(res, 200, layout('Панель администратора', dashboard(store, admin, csrf), user, admin, csrf, url.searchParams)); return;
        }
        if (path === '/admin/webhooks') {
          if (!admin) { redirect(res, '/login'); return; }
          respond(res, 200, layout('Webhook', webhooksPage(store, admin.user_id), user, admin, csrf, url.searchParams)); return;
        }
        if (path === '/me') {
          if (!user) { redirect(res, '/login'); return; }
          respond(res, 200, layout('Мои записи', appointments(store.listCustomerBookings(user.id), csrf), user, admin, csrf, url.searchParams)); return;
        }
        const match = /^\/b\/([A-Za-z0-9_-]{1,60})$/.exec(path);
        if (match) {
          const slug = match[1] ?? '';
          const target = store.getAdminBySlug(slug);
          if (!target) { respond(res, 404, layout('Не найдено', '<div class="empty-state">Календарь не найден.</div>', user, admin, csrf, url.searchParams)); return; }
          const date = url.searchParams.get('date') ?? localClock(new Date(store.now()), target.time_zone).day;
          try {
            const available = store.availability(slug, date);
            respond(res, 200, layout('Онлайн-запись', bookingPage(store, target, date, available, csrf, user), user, admin, csrf, url.searchParams));
          } catch (error) {
            if (!(error instanceof DomainError) || !['invalid_date', 'date_out_of_range'].includes(error.code)) throw error;
            redirect(res, `/b/${slug}?error=date_out_of_range`);
          }
          return;
        }
        respond(res, 404, layout('Не найдено', '<div class="empty-state">Такой страницы нет.</div>', user, admin, csrf, url.searchParams));
        return;
      }
      if (req.method !== 'POST') { res.writeHead(405, { Allow: 'GET, POST' }); res.end(); return; }
      if (!['/register', '/login', '/logout', '/admin/settings', '/book', '/cancel', '/admin/retry'].includes(path)) {
        res.writeHead(404); res.end(); return;
      }
      const data = await formBody(req);
      checkCsrf(req, data, base);
      if (user && ['/book', '/register', '/login'].includes(path)) {
        const phone = stripPhoneFormatting(field(data, 'phone'));
        if (phone !== user.phone) {
          const slug = field(data, 'slug');
          const back = path === '/book' && /^[-\w]{1,60}$/.test(slug) ? '/b/' + slug : '/me';
          redirect(res, back + '?error=account_mismatch');
          return;
        }
      }
      if (path === '/register') {
        try {
          verifyDemoCode(field(data, 'code'));
          const created = store.registerAdmin({
            firstName: field(data, 'firstName'), lastName: field(data, 'lastName'),
            phone: field(data, 'phone'), businessName: field(data, 'businessName')
          });
          confirmCommitted(res, created.user.id, 'registered');
        } catch (error) { fail(res, error, '/register'); }
        return;
      }
      if (path === '/login') {
        try {
          verifyDemoCode(field(data, 'code'));
          const found = store.getUserByPhone(field(data, 'phone'));
          if (!found) throw new DomainError('not_found', 'Аккаунт не найден');
          setCookie(res, SESSION_COOKIE, store.createSession(found.id), 7 * 86400, secure);
          redirect(res, `${store.getAdminByUser(found.id) ? '/admin' : '/me'}?notice=signed_in`);
        } catch (error) { fail(res, error, '/login'); }
        return;
      }
      if (path === '/logout') {
        store.logout(cookies(req)[SESSION_COOKIE]);
        setCookie(res, SESSION_COOKIE, '', 0, secure);
        const slug = field(data, 'calendar');
        const day = field(data, 'day');
        redirect(res, /^[-\w]{1,60}$/.test(slug) && /^\d{4}-\d{2}-\d{2}$/.test(day)
          ? '/b/' + slug + '?date=' + day : '/?notice=logged_out');
        return;
      }
      if (path === '/admin/settings') {
        try {
          const owner = requireAdmin(admin);
          const days: WorkDay[] = [];
          for (let weekday = 1; weekday <= 7; weekday++) {
            if (data.has(`day_${weekday}`)) days.push({
              weekday, start: toMinutes(field(data, `start_${weekday}`)), end: toMinutes(field(data, `end_${weekday}`))
            });
          }
          const mode = field(data, 'mode') as 'individual' | 'group';
          store.updateSchedule(owner.user_id, {
            mode, capacity: mode === 'individual' ? 1 : positiveInt(field(data, 'capacity')),
            timeZone: field(data, 'timezone'), days
          });
          redirect(res, '/admin?notice=settings_saved');
        } catch (error) { fail(res, error, '/admin'); }
        return;
      }
      if (path === '/book') {
        const slug = field(data, 'slug');
        const back = /^[-\w]{1,60}$/.test(slug) ? `/b/${slug}` : '/';
        try {
          verifyDemoCode(field(data, 'code'));
          const booked = store.book({
            slug, day: field(data, 'day'), start: positiveInt(field(data, 'start')),
            firstName: field(data, 'firstName'), lastName: field(data, 'lastName'),
            phone: field(data, 'phone')
          });
          confirmCommitted(res, booked.userId, 'booked');
          dispatcher.enqueue(booked.eventId);
        } catch (error) { fail(res, error, `${back}?date=${encodeURIComponent(field(data, 'day'))}`); }
        return;
      }
      if (path === '/cancel') {
        try {
          store.cancelBooking(requireUser(user).id, field(data, 'bookingId'));
          redirect(res, '/me?notice=cancelled');
        } catch (error) { fail(res, error, '/me'); }
        return;
      }
      if (path === '/admin/retry') {
        try {
          const owner = requireAdmin(admin);
          dispatcher.retry(owner.user_id);
          redirect(res, '/admin?notice=retried');
        } catch (error) { fail(res, error, '/admin'); }
        return;
      }
      res.writeHead(404); res.end();
    } catch (error) {
      if (res.headersSent) res.destroy();
      else respondError(res, error);
    }
  });
  const retryDue = () => {
    try { dispatcher.retry(); }
    catch (error) { console.error('Webhook retry scan failed', error); }
  };
  let timer: NodeJS.Timeout | undefined;
  server.on('listening', () => {
    const address = server.address();
    if (typeof address === 'object' && address) port = address.port;
    if (config.periodicRetries) {
      retryDue();
      timer = setInterval(retryDue, 15_000);
      timer.unref();
    }
  });
  server.on('close', () => {
    clearInterval(timer);
    dispatcher.stop();
  });
  return server;
}

// Starts only when executed directly, not when imported by HTTP tests.
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const { host, port, path, ...options } = readConfig(process.env);
  const store = new BookingStore(path);
  const server = makeServer({ store, ...options, localOnly: host === '127.0.0.1', periodicRetries: true });
  server.listen(port, host, () => {
    console.log(`Booking MVP ready at ${options.publicBaseUrl ?? 'http://' + host + ':' + port}`);
    console.warn('Demo OTP 0000. Use synthetic data only.');
  });
  const stop = (): void => { server.close(() => { store.close(); process.exit(0); }); };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

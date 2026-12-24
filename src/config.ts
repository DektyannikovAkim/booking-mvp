function parseUrl(value: string, key: string): URL {
  const url = URL.parse(value);
  if (!url || url.username || url.password || url.hash) throw new Error('Invalid ' + key);
  return url;
}

/** Validate before opening SQLite, including before any automatic migration. */
export function readConfig(env: NodeJS.ProcessEnv) {
  const host = env.HOST ?? '127.0.0.1';
  const production = env.NODE_ENV === 'production';
  if (host !== '127.0.0.1' && host !== '0.0.0.0') throw new Error('Invalid HOST');
  if ((host === '0.0.0.0' || production) && env.ALLOW_NETWORK_DEMO !== 'true') {
    throw new Error('Demo OTP 0000: network or production mode requires ALLOW_NETWORK_DEMO=true');
  }
  const port = Number(env.PORT ?? 3000);
  if (!/^\d+$/.test(env.PORT ?? '3000') || port < 1 || port > 65535) throw new Error('Invalid PORT');
  const path = env.DB_PATH ?? './data/booking.db';
  if (!path.trim()) throw new Error('Invalid DB_PATH');

  const base = env.PUBLIC_BASE_URL === undefined ? undefined : parseUrl(env.PUBLIC_BASE_URL, 'PUBLIC_BASE_URL');
  if (base && (base.protocol !== 'https:' || base.pathname !== '/' || base.search)) {
    throw new Error('PUBLIC_BASE_URL must be an HTTPS origin');
  }
  if (production && !base) throw new Error('PUBLIC_BASE_URL is required in production');

  const webhook = env.WEBHOOK_URL === undefined ? undefined : parseUrl(env.WEBHOOK_URL, 'WEBHOOK_URL');
  if (webhook && webhook.protocol !== 'https:') throw new Error('WEBHOOK_URL must use HTTPS');
  const secret = env.WEBHOOK_SECRET;
  if ((webhook || production || secret !== undefined) &&
      (!secret?.trim() || secret === 'replace-this-with-a-long-random-secret' || secret === 'DEMO-ONLY-unsafe-secret')) {
    throw new Error('Set a custom WEBHOOK_SECRET');
  }
  const demoPassword = env.DEMO_PASSWORD;
  if ((host === '0.0.0.0' || base || production || demoPassword !== undefined) &&
      (!demoPassword || !/^[!-~]{16,128}$/.test(demoPassword) || demoPassword === secret)) {
    throw new Error('Set a separate DEMO_PASSWORD (16–128 printable ASCII characters without spaces)');
  }
  return {
    ...(demoPassword && { demoPassword }),
    host, port, path,
    ...(base && { publicBaseUrl: base.origin }),
    ...(webhook && { webhookUrl: webhook.href }),
    ...(secret && { webhookSecret: secret })
  };
}

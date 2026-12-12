// Server-side identity for the Mini App. The client sends Telegram's signed initData; we verify the HMAC
// with the bot token. Nothing the browser says about its role is trusted: roles come from the database.
import crypto from 'node:crypto';

const MAX_AGE_SECONDS = 24 * 3600;

export function verifyInitData(initData, botToken, nowSeconds = Math.floor(Date.now() / 1000)) {
  if (!initData || !botToken) return null;
  const params = new URLSearchParams(initData);
  const hash = params.get('hash');
  if (!hash) return null;
  params.delete('hash');

  const dataCheckString = [...params.entries()]
    .map(([k, v]) => [k, v])
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');

  const secret = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
  const expected = crypto.createHmac('sha256', secret).update(dataCheckString).digest('hex');
  const a = Buffer.from(expected, 'hex');
  const b = Buffer.from(hash, 'hex');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;

  const authDate = Number(params.get('auth_date'));
  if (!authDate || nowSeconds - authDate > MAX_AGE_SECONDS) return null;

  let user;
  try {
    user = JSON.parse(params.get('user') || 'null');
  } catch {
    return null;
  }
  if (!user || typeof user.id !== 'number') return null;
  return { telegramId: user.id, firstName: user.first_name ?? '', lastName: user.last_name ?? '' };
}

// Local development only: lets you open the Mini App in a normal browser without Telegram.
// Refused in production, and off unless DEV_AUTH=1 is set explicitly.
export function devIdentity(headerValue) {
  if (process.env.DEV_AUTH !== '1' || process.env.NODE_ENV === 'production') return null;
  const id = Number(headerValue);
  return Number.isInteger(id) && id > 0 ? { telegramId: id, firstName: 'Dev', lastName: '' } : null;
}

// Helper for tests: build a correctly signed initData string.
export function signInitData(fields, botToken) {
  const params = new URLSearchParams(fields);
  const dataCheckString = [...params.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');
  const secret = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
  params.set('hash', crypto.createHmac('sha256', secret).update(dataCheckString).digest('hex'));
  return params.toString();
}

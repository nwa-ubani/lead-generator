import { type Env, HttpError } from './types.ts';
import { constantTimeEqual, hashPassword, randomToken, sha256Hex } from './crypto.ts';
import { audit, now, normEmail, validEmail } from './util.ts';

export const COOKIE = '__Host-gmnc';
const SESSION_TTL = 60 * 60 * 24 * 14;

export async function rateLimit(env: Env, key: string, limit: number, windowSec: number) {
  const t = now();
  const row = await env.DB.prepare('SELECT n, window_start FROM rate_limits WHERE k=?').bind(key).first<{ n: number; window_start: number }>();
  if (!row || t - row.window_start >= windowSec) {
    await env.DB.prepare('INSERT INTO rate_limits(k,n,window_start) VALUES(?,1,?) ON CONFLICT(k) DO UPDATE SET n=1, window_start=excluded.window_start').bind(key, t).run();
    return;
  }
  if (row.n >= limit) throw new HttpError(429, 'Too many requests. Wait a minute and try again.');
  await env.DB.prepare('UPDATE rate_limits SET n=n+1 WHERE k=?').bind(key).run();
}

function cookieOf(req: Request, name: string) {
  const c = req.headers.get('Cookie') ?? '';
  for (const part of c.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return v.join('=');
  }
  return '';
}

export function sessionCookie(token: string, maxAge: number, secure: boolean) {
  // __Host- prefix requires Secure; plain-http local dev uses an unprefixed fallback name.
  const name = secure ? COOKIE : 'gmnc-dev';
  return `${name}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;
}

export const isSecure = (req: Request) => new URL(req.url).protocol === 'https:';

export async function currentUser(env: Env, req: Request): Promise<{ id: number; email: string } | null> {
  const token = cookieOf(req, COOKIE) || cookieOf(req, 'gmnc-dev');
  if (!token) return null;
  const h = await sha256Hex(token);
  const row = await env.DB.prepare(
    'SELECT u.id, u.email, s.expires_at FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?',
  ).bind(h).first<{ id: number; email: string; expires_at: number }>();
  if (!row || row.expires_at < now()) return null;
  return { id: row.id, email: row.email };
}

export async function requireUser(env: Env, req: Request) {
  const u = await currentUser(env, req);
  if (!u) throw new HttpError(401, 'Sign in required');
  return u;
}

/** Mutating requests must come from our own pages: same Origin, custom header, JSON body. */
export function checkCsrf(req: Request) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return;
  const origin = req.headers.get('Origin');
  const url = new URL(req.url);
  if (origin && origin !== url.origin) throw new HttpError(403, 'Cross-origin request blocked');
  if (req.headers.get('X-GMNC') !== '1') throw new HttpError(403, 'Missing request header');
}

export function ip(req: Request) {
  return req.headers.get('CF-Connecting-IP') ?? 'local';
}

export async function setupOwner(env: Env, req: Request, body: Record<string, any>) {
  await rateLimit(env, 'setup:' + ip(req), 10, 600);
  const count = (await env.DB.prepare('SELECT count(*) c FROM users').first<{ c: number }>())!.c;
  if (count > 0) throw new HttpError(409, 'The owner account already exists. Sign in instead.');
  if (!env.SETUP_TOKEN || env.SETUP_TOKEN.length < 16) throw new HttpError(503, 'SETUP_TOKEN secret is not configured on the server.');
  if (!constantTimeEqual(String(body.setup_token ?? ''), env.SETUP_TOKEN)) throw new HttpError(403, 'Invalid setup token');
  const email = normEmail(String(body.email ?? ''));
  const password = String(body.password ?? '');
  if (!validEmail(email)) throw new HttpError(400, 'Enter a valid email address');
  if (password.length < 12) throw new HttpError(400, 'Password must be at least 12 characters');
  const { hash, salt } = await hashPassword(password);
  await env.DB.prepare('INSERT INTO users(email,pw_hash,pw_salt,created_at) VALUES(?,?,?,?)').bind(email, hash, salt, now()).run();
  await audit(env, 'owner_created', email, email);
}

export async function login(env: Env, req: Request, body: Record<string, any>) {
  const email = normEmail(String(body.email ?? ''));
  await rateLimit(env, 'login:' + ip(req), 20, 600);
  await rateLimit(env, 'login-user:' + email, 8, 600);
  const user = await env.DB.prepare('SELECT id, pw_hash, pw_salt FROM users WHERE email=?').bind(email).first<{ id: number; pw_hash: string; pw_salt: string }>();
  // Always hash, to keep timing similar for unknown emails.
  const { hash } = await hashPassword(String(body.password ?? ''), user?.pw_salt);
  if (!user || !constantTimeEqual(hash, user.pw_hash)) {
    await audit(env, 'login_failed', email.slice(0, 80), 'anonymous');
    throw new HttpError(401, 'Incorrect email or password');
  }
  const token = randomToken(32);
  await env.DB.prepare('INSERT INTO sessions(token_hash,user_id,expires_at,created_at) VALUES(?,?,?,?)').bind(await sha256Hex(token), user.id, now() + SESSION_TTL, now()).run();
  await env.DB.prepare('DELETE FROM sessions WHERE expires_at < ?').bind(now()).run();
  await audit(env, 'login', email, email);
  return { token, maxAge: SESSION_TTL };
}

export async function logout(env: Env, req: Request) {
  const token = cookieOf(req, COOKIE) || cookieOf(req, 'gmnc-dev');
  if (token) await env.DB.prepare('DELETE FROM sessions WHERE token_hash=?').bind(await sha256Hex(token)).run();
}

export async function changePassword(env: Env, userId: number, body: Record<string, any>) {
  const u = await env.DB.prepare('SELECT pw_hash, pw_salt FROM users WHERE id=?').bind(userId).first<{ pw_hash: string; pw_salt: string }>();
  if (!u) throw new HttpError(404, 'User not found');
  const { hash } = await hashPassword(String(body.current ?? ''), u.pw_salt);
  if (!constantTimeEqual(hash, u.pw_hash)) throw new HttpError(403, 'Current password is incorrect');
  const next = String(body.next ?? '');
  if (next.length < 12) throw new HttpError(400, 'New password must be at least 12 characters');
  const n = await hashPassword(next);
  await env.DB.prepare('UPDATE users SET pw_hash=?, pw_salt=? WHERE id=?').bind(n.hash, n.salt, userId).run();
  await env.DB.prepare('DELETE FROM sessions WHERE user_id=?').bind(userId).run();
  await audit(env, 'password_changed', '', 'owner');
}

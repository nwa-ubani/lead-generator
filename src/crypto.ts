// Credential encryption (AES-256-GCM) and password hashing (PBKDF2) using Web Crypto.
const enc = new TextEncoder();
const dec = new TextDecoder();

export const b64 = (buf: ArrayBuffer | Uint8Array) => {
  const u = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = '';
  for (const b of u) s += String.fromCharCode(b);
  return btoa(s);
};
export const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
export const hex = (buf: ArrayBuffer) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');

export async function sha256Hex(s: string) {
  return hex(await crypto.subtle.digest('SHA-256', enc.encode(s)));
}

export function randomToken(bytes = 32) {
  return b64(crypto.getRandomValues(new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function aesKey(masterB64: string) {
  if (!masterB64) throw new Error('MASTER_KEY is not configured');
  const raw = unb64(masterB64);
  if (raw.length !== 32) throw new Error('MASTER_KEY must be 32 bytes, base64 encoded');
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

/** Output format: v1.<iv>.<ciphertext>. `aad` binds the ciphertext to its setting name. */
export async function encrypt(masterB64: string, plaintext: string, aad: string) {
  const key = await aesKey(masterB64);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(aad) }, key, enc.encode(plaintext));
  return `v1.${b64(iv)}.${b64(ct)}`;
}

export async function decrypt(masterB64: string, blob: string, aad: string) {
  const [v, iv, ct] = blob.split('.');
  if (v !== 'v1' || !iv || !ct) throw new Error('Unsupported ciphertext');
  const key = await aesKey(masterB64);
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(iv), additionalData: enc.encode(aad) }, key, unb64(ct));
  return dec.decode(pt);
}

// Cloudflare Workers caps PBKDF2 at 100,000 iterations.
const ITER = 100_000;
export async function hashPassword(password: string, saltB64?: string) {
  const salt = saltB64 ? unb64(saltB64) : crypto.getRandomValues(new Uint8Array(16));
  const k = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: ITER }, k, 256);
  return { hash: b64(bits), salt: b64(salt) };
}

export function constantTimeEqual(a: string, b: string) {
  const x = enc.encode(a), y = enc.encode(b);
  if (x.length !== y.length) return false;
  let d = 0;
  for (let i = 0; i < x.length; i++) d |= x[i] ^ y[i];
  return d === 0;
}

export function mask(value: string): string {
  if (!value) return '';
  if (value.length < 12) return '••••••••';
  return '••••••••' + value.slice(-4);
}

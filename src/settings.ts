import { type Env, HttpError } from './types.ts';
import { decrypt, encrypt, mask } from './crypto.ts';
import { now } from './util.ts';

/** Settings that are encrypted at rest and never returned to the browser. */
export const SECRET_KEYS = new Set([
  'zoho_client_id', 'zoho_client_secret', 'zoho_refresh_token', 'zoho_access_token', 'tavily_api_key', 'ai_api_key',
]);

/** Keys the settings page may write. Everything else (tokens, account id) is written by the server only. */
export const WRITABLE_KEYS = new Set([
  'zoho_client_id', 'zoho_client_secret', 'zoho_accounts_url', 'zoho_mail_url',
  'tavily_api_key', 'tavily_daily_limit',
  'ai_provider', 'ai_base_url', 'ai_model', 'ai_api_key',
  'sender_address', 'bcc_address',
  'owner_timezone', 'daily_initial_limit', 'daily_followup_limit',
  'followup_gap_days', 'max_followups', 'send_window_start', 'send_window_end',
  'auto_discovery', 'discovery_credit_budget', 'research_credit_budget', 'research_reserve', 'min_deal_value_usd', 'business_profile', 'email_signature', 'discovery_strategy', 'discovery_modes',
]);

const DEFAULTS: Record<string, string> = {
  zoho_accounts_url: 'https://accounts.zoho.com',
  zoho_mail_url: 'https://mail.zoho.com',
  sender_address: 'hello@grownownow.com',
  bcc_address: '',
  owner_timezone: 'Africa/Lagos',
  mode: 'manual',
  paused: '0',
  send_enabled: '0',            // live sending stays off until the owner approves the first campaign
  campaign_approved: '0',
  daily_initial_limit: '5',
  daily_followup_limit: '5',
  followup_gap_days: '4',
  max_followups: '2',
  send_window_start: '9',
  send_window_end: '16',
  tavily_daily_limit: '20',
  auto_discovery: '0',
  discovery_credit_budget: '12',
  research_credit_budget: '6',
  research_reserve: '8',
  min_deal_value_usd: '0',
  ai_provider: 'none',
  ai_base_url: 'https://api.openai.com/v1',
  ai_model: '',
  email_signature: 'GrowNowNow\nhttps://grownownow.com/retention',
  discovery_strategy: 'balanced',
  discovery_modes: '["explicit"]',
};

// D1 on the free plan allows ~50 queries per invocation, so settings are read in one query and cached briefly.
type Row = { v: string; enc: number };
let cache: { db: Env['DB']; at: number; rows: Map<string, Row> } | null = null;
async function allRows(env: Env): Promise<Map<string, Row>> {
  if (cache && cache.db === env.DB && Date.now() - cache.at < 3000) return cache.rows;
  const rows = (await env.DB.prepare('SELECT k, v, enc FROM settings').all<{ k: string; v: string; enc: number }>()).results;
  cache = { db: env.DB, at: Date.now(), rows: new Map(rows.map((r) => [r.k, { v: r.v, enc: r.enc }])) };
  return cache.rows;
}
export function invalidateSettings() { cache = null; }

export async function getSetting(env: Env, key: string): Promise<string> {
  const row = (await allRows(env)).get(key);
  if (!row) return DEFAULTS[key] ?? '';
  if (row.enc) {
    try { return await decrypt(env.MASTER_KEY, row.v, key); }
    catch { throw new HttpError(500, `Stored credential "${key}" cannot be decrypted. MASTER_KEY may have changed; re-enter the credential.`); }
  }
  return row.v;
}

export async function setSetting(env: Env, key: string, value: string) {
  const isSecret = SECRET_KEYS.has(key);
  const stored = isSecret && value !== '' ? await encrypt(env.MASTER_KEY, value, key) : value;
  await env.DB.prepare(
    'INSERT INTO settings(k,v,enc,updated_at) VALUES(?,?,?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v, enc=excluded.enc, updated_at=excluded.updated_at',
  ).bind(key, stored, isSecret && value !== '' ? 1 : 0, now()).run();
  invalidateSettings();
}

export async function deleteSetting(env: Env, key: string) {
  await env.DB.prepare('DELETE FROM settings WHERE k = ?').bind(key).run();
  invalidateSettings();
}

export async function getMany(env: Env, keys: string[]): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const k of keys) out[k] = await getSetting(env, k);
  return out;
}

/** Settings page view: secrets are reported only as set/not set plus a short masked tail. */
export async function publicSettings(env: Env) {
  invalidateSettings();
  const stored = await allRows(env);
  const out: Record<string, any> = {};
  for (const key of WRITABLE_KEYS) {
    const row = stored.get(key);
    if (SECRET_KEYS.has(key)) {
      let plain = '';
      if (row?.enc) { try { plain = await decrypt(env.MASTER_KEY, row.v, key); } catch { plain = ''; } }
      out[key] = { set: !!row && row.v !== '', masked: mask(plain) };
    } else {
      out[key] = row?.v ?? DEFAULTS[key] ?? '';
    }
  }
  for (const k of ['mode', 'paused', 'send_enabled', 'campaign_approved']) out[k] = stored.get(k)?.v ?? DEFAULTS[k];
  out.zoho_connected = stored.has('zoho_refresh_token');
  out.zoho_account_id_set = stored.has('zoho_account_id');
  return out;
}

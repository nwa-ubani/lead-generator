import type { Env } from './types.ts';
import { classifyInbound } from './ai.ts';
import { audit, emailDomain, now } from './util.ts';
import { listMessages, type MailItem } from './zoho.ts';
import { setSetting } from './settings.ts';

const FREE_MAIL = new Set(['gmail.com', 'yahoo.com', 'outlook.com', 'hotmail.com', 'icloud.com', 'proton.me', 'protonmail.com', 'aol.com', 'live.com', 'zoho.com', 'yandex.com', 'mail.com']);

export async function setState(env: Env, k: string, v: string) {
  await env.DB.prepare('INSERT INTO sync_state(k,v,updated_at) VALUES(?,?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v, updated_at=excluded.updated_at').bind(k, v, now()).run();
}

export async function syncStatus(env: Env) {
  const rows = (await env.DB.prepare('SELECT k, v, updated_at FROM sync_state').all<any>()).results;
  const m = Object.fromEntries(rows.map((r) => [r.k, r]));
  return { lastOkAt: Number(m.last_ok?.v ?? 0), lastError: m.last_error?.v ?? '', lastErrorAt: m.last_error?.updated_at ?? 0 };
}

async function suppress(env: Env, value: string, kind: 'email' | 'domain', reason: string, source: string) {
  await env.DB.prepare('INSERT OR IGNORE INTO suppressions(value,kind,reason,source,created_at) VALUES(?,?,?,?,?)').bind(value, kind, reason, source, now()).run();
}

/**
 * Reads Inbox and Sent from Zoho, stores them, then applies reply/bounce/opt-out effects.
 * Throws if either folder cannot be read: callers treat a throw as "sync failed" and fail closed.
 */
export async function syncMailbox(env: Env): Promise<{ inbox: number; sent: number; replies: number }> {
  let inbox: MailItem[], sent: MailItem[];
  try {
    inbox = await listMessages(env, 'inbox', 50);
    sent = await listMessages(env, 'sent', 50);
  } catch (e: any) {
    await setState(env, 'last_error', String(e.message).slice(0, 300));
    throw e;
  }
  const all = [...inbox, ...sent];
  const have = new Set<string>();
  if (all.length) {
    const rows = (await env.DB.prepare('SELECT folder, zoho_message_id FROM mail_events WHERE occurred_at > ?').bind(now() - 30 * 86400).all<any>()).results;
    for (const r of rows) have.add(r.folder + ':' + r.zoho_message_id);
  }
  const fresh = all.filter((m) => !have.has(m.folder + ':' + m.id));
  const prospects = (await env.DB.prepare("SELECT id, contact_email, domain, status FROM prospects WHERE contact_email<>''").all<any>()).results;
  const byEmail = new Map<string, any>(prospects.map((p) => [String(p.contact_email).toLowerCase(), p]));
  const byDomain = new Map<string, any[]>();
  for (const p of prospects) { const d = emailDomain(p.contact_email); if (d && !FREE_MAIL.has(d)) byDomain.set(d, [...(byDomain.get(d) ?? []), p]); }
  const sentThreads = new Map<string, number>();
  for (const r of (await env.DB.prepare("SELECT prospect_id, zoho_thread_id FROM messages WHERE zoho_thread_id<>''").all<any>()).results) sentThreads.set(r.zoho_thread_id, r.prospect_id);

  let replies = 0;
  const stmts: D1PreparedStatement[] = [];
  for (const m of fresh) {
    let cls = '', pid = 0;
    if (m.folder === 'inbox') {
      cls = classifyInbound(m.from, m.subject, m.snippet);
      let p = byEmail.get(m.from) ?? (m.threadId && sentThreads.has(m.threadId) ? prospects.find((x) => x.id === sentThreads.get(m.threadId)) : undefined);
      if (!p) { const d = emailDomain(m.from); const list = byDomain.get(d); if (list?.length === 1 || (list && list.length)) p = list[0]; }
      if (!p && cls === 'bounce') {
        const text = (m.subject + ' ' + m.snippet).toLowerCase();
        p = prospects.find((x) => text.includes(String(x.contact_email).toLowerCase()));
      }
      if (p) {
        pid = p.id;
        const eff = cls === 'other' || cls === 'question' || cls === 'price' || cls === 'interested' || cls === 'objection' ? 'reply' : cls;
        cls = eff;
        await applyEffect(env, p, eff, m);
        if (eff !== 'auto_reply') replies++;
      }
    }
    stmts.push(env.DB.prepare(
      'INSERT OR IGNORE INTO mail_events(zoho_message_id,folder,from_addr,to_addr,subject,snippet,thread_id,occurred_at,classification,prospect_id,handled,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,1,?)',
    ).bind(m.id, m.folder, m.from, m.to, m.subject.slice(0, 300), m.snippet.slice(0, 600), m.threadId, m.at, cls, pid, now()));
  }
  for (let i = 0; i < stmts.length; i += 40) await env.DB.batch(stmts.slice(i, i + 40));

  // Reconcile sends whose outcome was unknown: a matching item in Sent proves it left.
  const unc = (await env.DB.prepare("SELECT id, to_email, updated_at FROM messages WHERE status='uncertain'").all<any>()).results;
  for (const u of unc) {
    const hit = sent.find((s) => s.to === String(u.to_email).toLowerCase() && s.at >= u.updated_at - 600);
    if (hit) {
      await env.DB.prepare("UPDATE messages SET status='sent', sent_at=?, zoho_message_id=?, error='Confirmed in Zoho Sent folder', updated_at=? WHERE id=?").bind(hit.at, hit.id, now(), u.id).run();
      await env.DB.prepare("UPDATE prospects SET status='contacted', updated_at=? WHERE id=(SELECT prospect_id FROM messages WHERE id=?)").bind(now(), u.id).run();
    }
  }
  await setState(env, 'last_ok', String(now()));
  await setState(env, 'last_error', '');
  return { inbox: inbox.length, sent: sent.length, replies };
}

async function applyEffect(env: Env, p: any, cls: string, m: MailItem) {
  const email = String(p.contact_email).toLowerCase();
  const dom = emailDomain(email);
  const stopQueued = () => env.DB.prepare("UPDATE messages SET status='cancelled', error='Stopped: recipient replied or opted out', updated_at=? WHERE prospect_id=? AND status IN ('pending_approval','scheduled') AND kind<>'reply'").bind(now(), p.id);
  if (cls === 'auto_reply') {
    await env.DB.prepare("UPDATE messages SET scheduled_at=scheduled_at+604800, updated_at=? WHERE prospect_id=? AND status='scheduled' AND kind='followup'").bind(now(), p.id).run();
    await audit(env, 'auto_reply_snooze', `prospect ${p.id}`);
    return;
  }
  const map: Record<string, string> = { reply: 'replied', decline: 'declined', unsubscribe: 'unsubscribed', bounce: 'bounced' };
  const status = map[cls] ?? 'replied';
  if (['won', 'lost'].includes(p.status)) return;
  await env.DB.batch([
    env.DB.prepare('UPDATE prospects SET status=?, updated_at=? WHERE id=?').bind(status, now(), p.id),
    stopQueued(),
    env.DB.prepare('INSERT OR IGNORE INTO suppressions(value,kind,reason,source,created_at) VALUES(?,?,?,?,?)').bind(email, 'email', status, 'mailbox sync ' + m.id, now()),
    ...((cls === 'unsubscribe' || cls === 'decline') && dom && !FREE_MAIL.has(dom)
      ? [env.DB.prepare('INSERT OR IGNORE INTO suppressions(value,kind,reason,source,created_at) VALUES(?,?,?,?,?)').bind('@' + dom, 'domain', status, 'mailbox sync ' + m.id, now())]
      : []),
  ]);
  await audit(env, 'suppressed', `prospect ${p.id}: ${status}`);
}
export { setSetting, suppress };

export async function getState(env: Env, k: string): Promise<{ v: string; at: number } | null> {
  const r = await env.DB.prepare('SELECT v, updated_at FROM sync_state WHERE k=?').bind(k).first<any>();
  return r ? { v: r.v, at: r.updated_at } : null;
}

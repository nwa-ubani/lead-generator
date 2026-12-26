import { type Env, HttpError } from './types.ts';
import { getSetting } from './settings.ts';
import { classifyInbound } from './ai.ts';
import { audit, domainOf, emailDomain, now } from './util.ts';
import { listMessages, getFolders } from './zoho.ts';
import { analyzeHistory, CATEGORY_LABEL, recoveryDraft, type RecCandidate } from './recovery-core.ts';
import { listOffers } from './offers.ts';
import { matchOffers } from './offers-core.ts';
import { inferSegment } from './discovery-core.ts';
import { createReplyDraft, control } from './outreach.ts';
import { getState, setState } from './sync.ts';

import { isStaging } from './staging.ts';
import { businessMailDomain } from './contact-integrity.ts';
const PAGE = 100;
const STATUS_FOR: Record<string, string> = { unanswered_enquiry: 'replied', unfinished_negotiation: 'in_conversation', interested_gone_quiet: 'in_conversation', sent_no_reply: 'contacted' };

export interface RecoveryReport {
  scanned: { inbox: number; sent: number }; complete: { inbox: boolean; sent: boolean }; oldestSeen: string;
  candidates: { email: string; category: string; label: string; daysIdle: number; score: number; prospectId: number; created: boolean }[];
  created: number; updated: number; skipped: Record<string, number>; stopped: number; analysed: number;
}

/**
 * Reads older Zoho Inbox and Sent history (a limited number of pages per run, continuing where the last run stopped),
 * then finds conversations worth reviving. Uses no Tavily credits and sends nothing.
 */
export async function runRecovery(env: Env, opts: { pages?: number } = {}): Promise<RecoveryReport> {
  if (isStaging(env)) throw new HttpError(403, 'Historical mailbox recovery is disabled in staging. Only the new test conversation can be synced.');
  if (!(await getSetting(env, 'zoho_refresh_token'))) throw new HttpError(400, 'Opportunity recovery reads your Zoho mailbox, and Zoho is not connected. Open Integrations > Zoho Mail, finish the authorization code exchange and run Test connection.', { code: 'zoho_not_connected' });
  const pages = Math.max(1, Math.min(3, opts.pages ?? 2));
  const folders = await getFolders(env);
  const rep: RecoveryReport = { scanned: { inbox: 0, sent: 0 }, complete: { inbox: false, sent: false }, oldestSeen: '', candidates: [], created: 0, updated: 0, skipped: {}, stopped: 0, analysed: 0 };
  for (const folder of ['inbox', 'sent'] as const) {
    let start = Number((await getState(env, 'hist_' + folder))?.v ?? 1) || 1;
    for (let p = 0; p < pages; p++) {
      const items = await listMessages(env, folder, PAGE, start, folders);
      rep.scanned[folder] += items.length;
      const stmts = items.map((m) => env.DB.prepare('INSERT OR IGNORE INTO mail_events(zoho_message_id,folder,from_addr,to_addr,subject,snippet,thread_id,occurred_at,classification,prospect_id,handled,created_at) VALUES(?,?,?,?,?,?,?,?,?,0,1,?)')
        .bind(m.id, m.folder, m.from, m.to, m.subject.slice(0, 300), m.snippet.slice(0, 600), m.threadId, m.at, m.folder === 'inbox' ? classifyInbound(m.from, m.subject, m.snippet) : '', now()));
      for (let i = 0; i < stmts.length; i += 40) await env.DB.batch(stmts.slice(i, i + 40));
      if (items.length < PAGE) { rep.complete[folder] = true; start = 1; break; }
      start += PAGE;
    }
    await setState(env, 'hist_' + folder, String(start));
  }
  const cutoff = now() - 365 * 86400;
  const evs = (await env.DB.prepare('SELECT zoho_message_id id, folder, from_addr, to_addr, subject, snippet, occurred_at at, classification cls FROM mail_events WHERE occurred_at > ? ORDER BY occurred_at DESC LIMIT 3000').bind(cutoff).all<any>()).results
    .map((e) => ({ id: e.id, folder: e.folder, from: e.from_addr, to: e.to_addr, subject: e.subject, snippet: e.snippet, at: e.at, cls: e.cls }));
  rep.analysed = evs.length; rep.oldestSeen = evs.length ? new Date(Math.min(...evs.map((e) => e.at)) * 1000).toISOString().slice(0, 10) : '';
  const own = new Set<string>([(await getSetting(env, 'sender_address')).toLowerCase(), (await getSetting(env, 'bcc_address')).toLowerCase(), ...(await env.DB.prepare('SELECT email FROM users').all<any>()).results.map((u) => String(u.email).toLowerCase())].filter(Boolean));
  const suppressed = new Set((await env.DB.prepare('SELECT value FROM suppressions').all<any>()).results.map((r) => r.value));
  const { candidates, skipped, hardStops } = analyzeHistory(evs, { own, suppressed, now: now() });
  for (const s of skipped) rep.skipped[s.reason] = (rep.skipped[s.reason] ?? 0) + 1;

  // Anyone who declined, unsubscribed or bounced in the past is protected from now on.
  for (const h of hardStops) {
    const dom = emailDomain(h.email);
    await env.DB.prepare('INSERT OR IGNORE INTO suppressions(value,kind,reason,source,created_at) VALUES(?,?,?,?,?)').bind(h.email, 'email', h.reason, 'mailbox history', now()).run();
    if (h.reason !== 'bounced' && businessMailDomain(h.email)) await env.DB.prepare('INSERT OR IGNORE INTO suppressions(value,kind,reason,source,created_at) VALUES(?,?,?,?,?)').bind('@' + dom, 'domain', h.reason, 'mailbox history', now()).run();
    await env.DB.prepare("UPDATE prospects SET status=?, updated_at=? WHERE contact_email=? AND status NOT IN ('won','lost','declined','unsubscribed','bounced')").bind(h.reason, now(), h.email).run();
    rep.stopped++;
  }

  const offers = await listOffers(env, true);
  for (const c of candidates.slice(0, 40)) {
    const existing = await env.DB.prepare('SELECT id, status, mode_data, facts, track FROM prospects WHERE lower(contact_email)=?').bind(c.email).first<any>();
    const dateOf = new Date(c.lastAt * 1000).toISOString().slice(0, 10);
    const recData = { category: c.category, label: CATEGORY_LABEL[c.category], daysIdle: c.daysIdle, lastDirection: c.lastDirection, lastAt: c.lastAt, signals: c.signals, evidence: c.evidence, reason: c.reason, subject: c.subject, outboundTotal: c.outboundTotal, inboundTotal: c.inboundTotal, scannedAt: now() };
    const text = c.evidence.map((e) => e.text).join(' ') + ' ' + c.subject;
    const ms = offers.length ? matchOffers(text, offers) : [];
    let pid: number; let created = false;
    if (existing) {
      pid = existing.id;
      const md = JSON.parse(existing.mode_data || '{}'); md.recovery = recData;
      if (existing.track === 'recovery') {
        // A deeper scan can reveal more of the conversation: keep the prospect current (but never override a closed state).
        const facts = c.evidence.map((e) => ({ claim: `${e.dir === 'in' ? 'Received' : 'You sent'} on ${new Date(e.at * 1000).toISOString().slice(0, 10)}: "${e.text}"`, source: `zoho-mail://${e.dir === 'in' ? 'inbox' : 'sent'}/${e.id}` }));
        const assumptions = [{ claim: `Opportunity type: ${CATEGORY_LABEL[c.category]}`, basis: c.reason }, ...(ms[0] ? [{ claim: `Best matching offer: ${ms[0].name}`, basis: `Match ${ms[0].score}/100 from the conversation text` }] : [])];
        await env.DB.prepare(`UPDATE prospects SET mode_data=?, score=?, priority_score=?, score_breakdown=?, facts=?, assumptions=?, evidence=?, published_at=?, offer_id=COALESCE(NULLIF(?,0),offer_id), status=CASE WHEN status IN ('replied','in_conversation','contacted') THEN ? ELSE status END, updated_at=? WHERE id=?`)
          .bind(JSON.stringify(md), c.score, c.score, JSON.stringify({ recovery: { points: c.score, max: 100, why: c.reason } }), JSON.stringify(facts), JSON.stringify(assumptions), text.slice(0, 1500), dateOf, ms[0]?.offerId ?? 0, STATUS_FOR[c.category], now(), pid).run();
      } else await env.DB.prepare('UPDATE prospects SET mode_data=?, updated_at=? WHERE id=?').bind(JSON.stringify(md), now(), pid).run();
      rep.updated++;
    } else {
      const ref = `zoho-mail://${c.lastDirection === 'in' ? 'inbox' : 'sent'}/${c.lastDirection === 'in' ? c.lastInboundId : c.lastOutboundId}`;
      const dom = emailDomain(c.email); const company = !businessMailDomain(c.email) ? `Contact ${c.email.split('@')[0]}` : dom.split('.')[0].replace(/^./, (x) => x.toUpperCase());
      const facts = c.evidence.map((e) => ({ claim: `${e.dir === 'in' ? 'Received' : 'You sent'} on ${new Date(e.at * 1000).toISOString().slice(0, 10)}: "${e.text}"`, source: `zoho-mail://${e.dir === 'in' ? 'inbox' : 'sent'}/${e.id}` }));
      const assumptions = [{ claim: `Opportunity type: ${CATEGORY_LABEL[c.category]}`, basis: c.reason }, ...(ms[0] ? [{ claim: `Best matching offer: ${ms[0].name}`, basis: `Match ${ms[0].score}/100 from the conversation text` }] : [])];
      const r = await env.DB.prepare(
        `INSERT OR IGNORE INTO prospects(company,domain,contact_email,contact_source_url,source_url,source_title,published_at,evidence,intent_signals,facts,assumptions,availability,country,timezone,segment,score,score_breakdown,status,origin,created_at,updated_at,offer_id,offer_match,priority_score,discovery_mode,track,mode_data)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      ).bind(company, businessMailDomain(c.email), c.email, ref, ref, c.subject.slice(0, 200), dateOf, text.slice(0, 1500), JSON.stringify([{ type: 'recovery', quote: c.evidence.at(-1)?.text ?? '' }]), JSON.stringify(facts), JSON.stringify(assumptions),
        'unknown', '', '', inferSegment(text), c.score, JSON.stringify({ recovery: { points: c.score, max: 100, why: c.reason } }), STATUS_FOR[c.category], 'zoho_history', now(), now(), ms[0]?.offerId ?? 0,
        JSON.stringify(ms.slice(0, 3).map((m) => ({ offer_id: m.offerId, name: m.name, score: m.score, reasons: m.reasons.slice(0, 4) }))), c.score, 'recovery', 'recovery', JSON.stringify({ recovery: recData })).run();
      pid = r.meta.last_row_id as number; created = !!r.meta.changes; if (created) rep.created++;
      if (!created) continue;
    }
    await env.DB.prepare('UPDATE mail_events SET prospect_id=? WHERE prospect_id=0 AND (lower(from_addr)=? OR lower(to_addr)=?)').bind(pid, c.email, c.email).run();
    rep.candidates.push({ email: c.email, category: c.category, label: CATEGORY_LABEL[c.category], daysIdle: c.daysIdle, score: c.score, prospectId: pid, created });
  }
  await setState(env, 'recovery_last_run', JSON.stringify({ at: now(), created: rep.created, candidates: rep.candidates.length }));
  await audit(env, 'recovery_run', `${rep.analysed} messages analysed, ${rep.candidates.length} opportunities, ${rep.created} new prospects, ${rep.stopped} protected`, 'owner');
  return rep;
}

/** A placeholder-free follow-up for a recovered conversation. Saved for your approval; never sent automatically. */
export async function draftRecoveryFollowup(env: Env, prospectId: number) {
  const p = await env.DB.prepare('SELECT * FROM prospects WHERE id=?').bind(prospectId).first<any>();
  if (!p) throw new HttpError(404, 'Prospect not found');
  const rec = JSON.parse(p.mode_data || '{}').recovery;
  if (!rec) throw new HttpError(400, 'This prospect has no recovered conversation to follow up. Run Recover opportunities first.');
  const dup = await env.DB.prepare("SELECT id FROM messages WHERE prospect_id=? AND kind='reply' AND status IN ('pending_approval','scheduled')").bind(prospectId).first();
  if (dup) throw new HttpError(409, 'A reply is already waiting for your approval for this prospect.');
  const c = await control(env);
  const d = recoveryDraft({ category: rec.category, subject: rec.subject, lastAt: rec.lastAt, firstName: '' }, c.signature);
  const r = await createReplyDraft(env, prospectId, d.subject, d.body);
  return { ...r, subject: d.subject, body: d.body };
}
export type { RecCandidate };

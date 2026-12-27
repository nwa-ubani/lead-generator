import { type Env, HttpError } from './types.ts';
import { classifyInbound } from './ai.ts';
import { audit, normEmail, now } from './util.ts';
import { listMessages, getFolders, type MailItem } from './zoho.ts';
import { setSetting } from './settings.ts';

import { businessMailDomain, exactBounceRecipient, exactSentMatch } from './contact-integrity.ts';

export async function setState(env: Env, k: string, v: string) {
  await env.DB.prepare('INSERT INTO sync_state(k,v,updated_at) VALUES(?,?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v, updated_at=excluded.updated_at').bind(k, v, now()).run();
}

export async function syncStatus(env: Env) {
  const rows = (await env.DB.prepare('SELECT k, v, updated_at FROM sync_state').all<any>()).results;
  const m = Object.fromEntries(rows.map((r) => [r.k, r]));
  return { lastOkAt: Number(m.last_ok?.v ?? 0), coverageComplete: m.phase1_complete?.v === '1' && !m.last_error?.v, lastError: m.last_error?.v ?? '', lastErrorAt: m.last_error?.updated_at ?? 0 };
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
  // Always start from the newest page. On the first Phase 1 sync, backfill both folders.
  // Later syncs overlap the prior successful checkpoint so a busy mailbox cannot hide a reply.
  // A run that hits its page budget without reaching the checkpoint must not authorize sending.
  const started = now();
  const complete = (await getState(env, 'phase1_complete'))?.v === '1';
  const previous = complete ? Number((await getState(env, 'last_ok'))?.v || 0) : 0;
  const cutoff = previous > 0 ? previous - 600 : 0;
  type Progress = { offset: number; head: string; anchor: string };
  const scan = async (folder: 'inbox' | 'sent', folders: Awaited<ReturnType<typeof getFolders>>) => {
    const items: MailItem[] = [], seen = new Set<string>();
    const add = (page: MailItem[]) => { for (const m of page) if (!seen.has(m.id)) { seen.add(m.id); items.push(m); } };
    let saved: Progress | null = null;
    try { saved = JSON.parse((await getState(env, 'phase1_progress_' + folder))?.v || 'null'); } catch { /* restart */ }
    const head = await listMessages(env, folder, 100, 1, folders);
    add(head);
    const finished = () => ({ items, covered: true, progress: {offset:0,head:head[0]?.id || '',anchor:''} });
    if (head.length < 100 || (cutoff && head.every(m => m.at <= cutoff))) return finished();
    if (saved?.offset === 0 && head.some(m => m.id === saved!.head)) return finished();
    let start = 101, budget = 4;
    if (saved && saved.offset > 100 && head.some(m => m.id === saved!.head)) {
      // The newest previously scanned message is still in the first page. Verify the prior boundary
      // before resuming. A deleted/shifted boundary restarts safely instead of skipping history.
      const overlap = await listMessages(env, folder, 100, saved.offset, folders); budget--;
      if (overlap.some(m => m.id === saved!.anchor)) {
        add(overlap);
        if (overlap.length < 100 || (cutoff && overlap.every(m => m.at <= cutoff))) return finished();
        start = saved.offset + 100;
      }
    }
    let progress: Progress = { offset: 1, head: head[0].id, anchor: head.at(-1)!.id };
    for (let i = 0; i < budget; i++, start += 100) {
      const page = await listMessages(env, folder, 100, start, folders);
      if (page.some(m => seen.has(m.id))) throw new Error('Zoho pagination shifted during sync. Retry before sending.');
      add(page);
      if (page.length < 100 || (cutoff && page.every(m => m.at <= cutoff))) return finished();
      progress = { offset: start, head: head[0].id, anchor: page.at(-1)!.id };
    }
    // Ensure the head didn't shift while paging; don't advance a checkpoint over a potential gap.
    const recheck = await listMessages(env, folder, 1, 1, folders);
    if (recheck[0]?.id !== head[0].id) throw new Error('New mail arrived during a mailbox backfill. Retry before sending.');
    return { items, covered: false, progress };
  };
  let covered = false;
  let scans: { folder: 'inbox' | 'sent'; progress: Progress | null }[] = [];
  try {
    const folders = await getFolders(env);
    const a = await scan('inbox', folders), b = await scan('sent', folders);
    inbox = a.items; sent = b.items; covered = a.covered && b.covered;
    scans = [{ folder:'inbox', progress:a.progress }, { folder:'sent', progress:b.progress }];
  } catch (e: any) {
    await setState(env, 'last_error', String(e.message).slice(0, 300));
    throw e;
  }
  const all = [...inbox, ...sent];
  // Persisted message IDs, not message age, determine whether a notification is new.
  const have = new Set<string>();
  if (all.length) {
    const chunks = [];
    const ids = [...new Set(all.map(m=>m.id))];
    for(let i=0;i<ids.length;i+=80) {
      const part=ids.slice(i,i+80);
      chunks.push(env.DB.prepare('SELECT folder, zoho_message_id FROM mail_events WHERE zoho_message_id IN ('+part.map(()=>'?').join(',')+')').bind(...part));
    }
    for (const batch of await env.DB.batch(chunks)) for (const r of batch.results as any[]) have.add(r.folder + ':' + r.zoho_message_id);
  }
  const fresh = all.filter(m => !have.has(m.folder + ':' + m.id)).sort((a,b) => a.at - b.at);
  const prospects = (await env.DB.prepare("SELECT id, contact_email, domain, status, created_at FROM prospects WHERE contact_email<>''").all<any>()).results;
  const byEmail = new Map<string, any[]>();
  for (const p of prospects) { const e = normEmail(p.contact_email); byEmail.set(e, [...(byEmail.get(e) ?? []), p]); }
  const outgoing = (await env.DB.prepare("SELECT prospect_id, zoho_thread_id, zoho_message_id, sent_at FROM messages WHERE status='sent' OR status='uncertain'").all<any>()).results;
  const sentThreads = new Map<string, Set<number>>();
  const firstSent = new Map<number, number>();
  for (const r of outgoing) {
    if (r.zoho_thread_id) { const ids = sentThreads.get(r.zoho_thread_id) ?? new Set(); ids.add(r.prospect_id); sentThreads.set(r.zoho_thread_id, ids); }
    if (r.sent_at) firstSent.set(r.prospect_id, Math.min(firstSent.get(r.prospect_id) ?? Infinity, r.sent_at));
  }
  // Sent history catches manually sent messages too; use it to establish the conversation timeline.
  const priorEvents = (await env.DB.prepare("SELECT to_addr, MIN(occurred_at) first_at FROM mail_events WHERE folder='sent' AND to_addr<>'' GROUP BY to_addr").all<any>()).results;
  const prior = new Map<string,number>(priorEvents.map(r => [normEmail(r.to_addr), Number(r.first_at)]));
  for (const m of sent) if (m.to) prior.set(normEmail(m.to), Math.min(prior.get(normEmail(m.to)) ?? Infinity, m.at));
  // Include manually sent Zoho thread IDs in conversation matching only when the exact recipient is known.
  for (const m of sent) if (m.threadId && byEmail.get(normEmail(m.to))?.length === 1) {
    const ids = sentThreads.get(m.threadId) ?? new Set<number>(); ids.add(byEmail.get(normEmail(m.to))![0].id); sentThreads.set(m.threadId, ids);
  }

  let replies = 0;
  const stmts: D1PreparedStatement[] = [];
  for (const m of fresh) {
    let cls = '', pid = 0;
    if (m.folder === 'sent') {
      const exact = byEmail.get(normEmail(m.to)) ?? [];
      if (exact.length === 1) pid = exact[0].id;
    }
    if (m.folder === 'inbox') {
      cls = classifyInbound(m.from, m.subject, m.snippet);
      const exact = byEmail.get(normEmail(m.from)) ?? [];
      const thread = m.threadId ? sentThreads.get(m.threadId) : undefined;
      let p = thread?.size === 1
        // Zoho may group another participant into an existing conversation. A thread
        // alone is not proof of identity: require the exact sender and consistent
        // prospect association. A new participant stays unassigned for manual review.
        ? prospects.find(x => x.id === [...thread][0] && exact.some(y => x.id === y.id))
        : exact.length === 1 && (!thread || thread.has(exact[0].id)) ? exact[0] : undefined;
      if (cls === 'bounce') {
        const recipient = exactBounceRecipient(m.subject + ' ' + m.snippet, prospects.map(x => x.contact_email));
        const bounced = recipient ? byEmail.get(recipient) ?? [] : [];
        p = bounced.length === 1 ? bounced[0] : undefined;
      }
      // Same company alone is not enough to attach an unrelated employee's message.
      // Unknown/ambiguous events remain in the inbox log for owner review.
      if (p && !['unsubscribe','decline','bounce'].includes(cls)) {
        const first = Math.min(firstSent.get(p.id) ?? Infinity, prior.get(normEmail(p.contact_email)) ?? Infinity);
        if (Number.isFinite(first) ? m.at < first - 120 : m.at < p.created_at - 120) p = undefined;
      }
      if (!p && exact.length > 1) {
        // Legacy duplicate contact records: don't attach the reply to an arbitrary company.
        // Still prevent automated sequences to this address while the owner reviews it.
        const e = normEmail(m.from), reason = ['decline','unsubscribe','bounce'].includes(cls) ? ({decline:'declined',unsubscribe:'unsubscribed',bounce:'bounced'} as Record<string,string>)[cls] : 'replied';
        await env.DB.batch([
          env.DB.prepare("INSERT INTO suppressions(value,kind,reason,source,created_at) VALUES(?,'email',?,?,?) ON CONFLICT(value) DO UPDATE SET reason=excluded.reason,source=excluded.source WHERE suppressions.reason='replied' AND excluded.reason<>'replied'").bind(e,reason,'ambiguous inbox match '+m.id,now()),
          env.DB.prepare("UPDATE messages SET status='cancelled',error='Ambiguous inbox match: review contact',updated_at=? WHERE lower(to_email)=? AND kind<>'reply' AND status IN ('pending_approval','scheduled')").bind(now(),e)
        ]);
      }
      if (p) {
        pid = p.id;
        const eff = cls === 'other' || cls === 'question' || cls === 'price' || cls === 'interested' || cls === 'objection' ? 'reply' : cls;
        cls = eff;
        await applyEffect(env, p, eff, m);
        if (eff !== 'auto_reply' && !['won','lost','unsubscribed'].includes(p.status) && !(eff==='reply' && ['declined','bounced'].includes(p.status))) {
          p.status = ({ reply:'replied', decline:'declined', unsubscribe:'unsubscribed', bounce:'bounced' } as Record<string,string>)[eff] ?? 'replied';
        }
        if (eff !== 'auto_reply') replies++;
      }
    }
    stmts.push(env.DB.prepare(
      'INSERT OR IGNORE INTO mail_events(zoho_message_id,folder,from_addr,to_addr,subject,snippet,thread_id,occurred_at,classification,prospect_id,handled,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,1,?)',
    ).bind(m.id, m.folder, m.from, m.to, m.subject.slice(0, 300), m.snippet.slice(0, 600), m.threadId, m.at, cls, pid, now()));
  }
  for (let i = 0; i < stmts.length; i += 40) await env.DB.batch(stmts.slice(i, i + 40));

  // Reconcile sends whose outcome was unknown: a matching item in Sent proves it left.
  await env.DB.prepare("UPDATE messages SET status='uncertain',error='A previous send was interrupted. Check Zoho Sent before retrying.' WHERE status='sending' AND updated_at<?").bind(now()-900).run();
  const unc = (await env.DB.prepare("SELECT id, to_email, subject, body, updated_at FROM messages WHERE status='uncertain'").all<any>()).results;
  const used = new Set<string>(outgoing.map(r => r.zoho_message_id).filter(Boolean));
  for (const u of unc) {
    const hit = exactSentMatch(u, sent, used);
    if (hit) {
      used.add(hit.id);
      await env.DB.batch([
        env.DB.prepare("UPDATE messages SET status='sent', sent_at=?, zoho_message_id=?, zoho_thread_id=?, error='Confirmed in Zoho Sent folder', updated_at=? WHERE id=? AND status='uncertain'")
          .bind(hit.at, hit.id, hit.threadId, now(), u.id),
        env.DB.prepare("UPDATE prospects SET status=CASE WHEN status IN ('discovered','needs_contact','qualified','drafted','scheduled','contacted') THEN 'contacted' ELSE status END, updated_at=? WHERE id=(SELECT prospect_id FROM messages WHERE id=?)")
          .bind(now(), u.id),
      ]);
    }
  }
  for (const scan of scans) await setState(env, 'phase1_progress_' + scan.folder, JSON.stringify(covered ? null : scan.progress));
  if (!covered) {
    const error = 'Mailbox history backfill in progress. Run mailbox sync again to continue; outreach remains blocked until coverage is complete.';
    await setState(env, 'last_error', error);
    throw new HttpError(409, error);
  }
  await setState(env, 'phase1_complete', '1');
  await setState(env, 'last_ok', String(started));
  await setState(env, 'last_error', '');
  return { inbox: inbox.length, sent: sent.length, replies };
}

async function applyEffect(env: Env, p: any, cls: string, m: MailItem) {
  const email = String(p.contact_email).toLowerCase();
  const dom = businessMailDomain(email);
  const stopQueued = () => env.DB.prepare("UPDATE messages SET status='cancelled', error='Stopped: recipient replied or opted out', updated_at=? WHERE prospect_id=? AND status IN ('pending_approval','scheduled') AND kind<>'reply'").bind(now(), p.id);
  if (cls === 'auto_reply') {
    await setState(env, 'snooze_' + p.id, String(Math.max(m.at + 604800, Number((await getState(env, 'snooze_' + p.id))?.v || 0))));
    await env.DB.prepare("UPDATE messages SET scheduled_at=MAX(scheduled_at, ?), updated_at=? WHERE prospect_id=? AND status='scheduled' AND kind='followup'").bind(m.at + 604800, now(), p.id).run();
    await audit(env, 'auto_reply_snooze', `prospect ${p.id}`);
    return;
  }
  const map: Record<string, string> = { reply: 'replied', decline: 'declined', unsubscribe: 'unsubscribed', bounce: 'bounced' };
  const status = map[cls] ?? 'replied';
  // An opt-out/bounce remains binding even if another message arrives later.
  if (['unsubscribed','declined','bounced'].includes(p.status) && cls === 'reply') return;
  await env.DB.batch([
    env.DB.prepare("UPDATE prospects SET status=CASE WHEN status IN ('won','lost','unsubscribed') THEN status ELSE ? END, updated_at=? WHERE id=?").bind(status, now(), p.id),
    stopQueued(),
    env.DB.prepare('INSERT INTO suppressions(value,kind,reason,source,created_at) VALUES(?,?,?,?,?) ON CONFLICT(value) DO UPDATE SET reason=excluded.reason,source=excluded.source,created_at=excluded.created_at WHERE suppressions.reason=\'replied\' AND excluded.reason<>\'replied\'').bind(email, 'email', status, 'mailbox sync ' + m.id, now()),
    ...((cls === 'unsubscribe' || cls === 'decline') && dom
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

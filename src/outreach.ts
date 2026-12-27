import { type Env, HttpError } from './types.ts';
import { getMany, getSetting, setSetting } from './settings.ts';
import { draftOutreach, sensitiveReasons, unsupportedClaims } from './ai.ts';
import { getProfile, blockedSets } from './discovery.ts';
import { inWindow, nextSlot } from './schedule.ts';
import { audit, bounded, emailDomain, localDate, normEmail, now, validEmail } from './util.ts';
import { ZohoError, sendMail, senderMatchesMailbox } from './zoho.ts';
import { syncMailbox, getState } from './sync.ts';
import { listOffers } from './offers.ts';
import { matchOffers } from './offers-core.ts';
import { businessMailDomain, hasPublishedContact } from './contact-integrity.ts';
import { checkMailDomain, knownNoMail } from './mail-domain.ts';
import { isStaging } from './staging.ts';
import { sourceCheckFresh } from './buyer-source.ts';
import { isThirdPartyHost } from './classify.ts';

export type Mode = 'manual' | 'batch' | 'autopilot';

export async function control(env: Env) {
  const s = await getMany(env, ['mode', 'paused', 'send_enabled', 'campaign_approved', 'owner_timezone', 'daily_initial_limit', 'daily_followup_limit', 'followup_gap_days', 'max_followups', 'send_window_start', 'send_window_end', 'sender_address', 'email_signature']);
  const pilotMax = bounded(env.PILOT_MAX_INITIAL_PER_DAY, 1, 100, 5);
  return {
    mode: (['manual', 'batch', 'autopilot'].includes(s.mode) ? s.mode : 'manual') as Mode,
    paused: s.paused === '1', sendEnabled: !isStaging(env) && s.send_enabled === '1', campaignApproved: !isStaging(env) && s.campaign_approved === '1',
    tz: s.owner_timezone || 'Africa/Lagos', pilotMax,
    initialLimit: Math.min(pilotMax, bounded(s.daily_initial_limit, 0, 100, pilotMax)),
    followupLimit: bounded(s.daily_followup_limit, 0, 20, 5),
    gapDays: bounded(s.followup_gap_days, 3, 30, 4), maxFollowups: bounded(s.max_followups, 0, 2, 2),
    window: { startHour: bounded(s.send_window_start, 0, 23, 9), endHour: bounded(s.send_window_end, 1, 24, 16) },
    sender: s.sender_address,
    signature: s.email_signature || 'GrowNowNow\nhttps://grownownow.com/retention',
  };
}

export async function setMode(env: Env, mode: string) {
  if (!['manual', 'batch', 'autopilot'].includes(mode)) throw new HttpError(400, 'Unknown mode');
  if (mode === 'autopilot') {
    const c = await control(env);
    if (!c.campaignApproved) throw new HttpError(400, 'Approve the first campaign before enabling bounded autopilot.');
  }
  await setSetting(env, 'mode', mode);
  await audit(env, 'mode_changed', mode, 'owner');
}

/** Rules every message must pass at approval time AND again at send time. Returns blocking reasons. */
function currentBuyerEvidence(p:any):boolean {
  if(p.origin!=='tavily'||p.track!=='explicit') return true;
  let mode:any={}, research:any={};
  try{mode=JSON.parse(p.mode_data||'{}');research=JSON.parse(p.research_json||'{}');}catch{return false;}
  return sourceCheckFresh(research.sourceCheck||mode.sourceCheck,now()) && ['contactable','outreach_ready'].includes(p.queue) && p.eligibility==='yes';
}
export async function eligibility(env: Env, m: any, p: any): Promise<string[]> {
  const why: string[] = [];
  const to = normEmail(m.to_email);
  if (!validEmail(to)) why.push('Recipient address is not valid');
  if (to !== normEmail(p.contact_email || '')) why.push('The prospect contact changed after drafting; create a new draft');
  if (knownNoMail(p)) why.push('Research found that the recipient domain does not accept mail. Recheck the contact or use another channel.');
  if (m.kind !== 'reply' && !hasPublishedContact(p)) why.push('No evidenced public contact email');
  if (m.kind==='initial'&&!currentBuyerEvidence(p)) why.push('Original buyer request must be verified open and eligible within the last seven days');
  if (m.kind !== 'reply' && (p.queue === 'rejected' || p.availability === 'closed')) why.push('Opportunity is closed or rejected');
  const dead = m.kind === 'reply' ? ['declined', 'bounced', 'unsubscribed', 'rejected', 'duplicate'] : ['replied', 'declined', 'bounced', 'unsubscribed', 'won', 'lost', 'rejected', 'duplicate', 'in_conversation', 'quote_sent'];
  if (dead.includes(p.status)) why.push('Prospect status is ' + p.status);
  const suppressions = (await env.DB.prepare('SELECT reason FROM suppressions WHERE value IN (?,?)').bind(to, '@' + emailDomain(to)).all<{reason:string}>()).results;
  const sup = suppressions.find(s => s.reason !== 'replied') ?? suppressions[0];
  // A person who replied may still receive a human-approved reply; every automated message stays blocked.
  if (sup && !(m.kind === 'reply' && sup.reason === 'replied')) why.push('Contact is suppressed (' + sup.reason + ')');
  if (m.kind === 'followup' && Number((await getState(env, 'snooze_' + p.id))?.v || 0) > now()) why.push('Recipient is out of office; follow-up is snoozed');
  if (m.kind === 'initial') {
    const bizDomain = businessMailDomain(to);
    const pattern = bizDomain;
    const site = p.domain && !isThirdPartyHost(p.domain) ? p.domain : '';
    const prior = await env.DB.prepare(
      "SELECT 1 FROM messages m JOIN prospects q ON q.id=m.prospect_id WHERE m.id<>? AND m.status IN ('sent','sending','uncertain') AND (lower(m.to_email)=? OR (?<>'' AND substr(lower(m.to_email),instr(m.to_email,'@')+1)=?) OR (?<>'' AND q.domain=?))",
    ).bind(m.id, to, pattern, pattern, site, site).first();
    const priorSent = await env.DB.prepare("SELECT 1 FROM mail_events WHERE folder='sent' AND (lower(to_addr)=? OR (?<>'' AND substr(lower(to_addr),instr(to_addr,'@')+1)=?))").bind(to, pattern, pattern).first();
    if (prior || priorSent) why.push('This business has already been contacted (found in sent history)');
  }
  return why;
}

export async function createDraft(env: Env, prospectId: number, step: 'initial' | 'followup1' | 'followup2' = 'initial') {
  const p = await env.DB.prepare('SELECT * FROM prospects WHERE id=?').bind(prospectId).first<any>();
  if (!p) throw new HttpError(404, 'Prospect not found');
  if (step==='initial'&&!currentBuyerEvidence(p)) throw new HttpError(409,'Verify that the original buyer request is open and eligible before drafting.');
  if (p.queue === 'rejected') throw new HttpError(409, 'This prospect was rejected' + (p.reject_reason ? ': ' + p.reject_reason : '') + ' Restore it first if you disagree.');
  if (!p.contact_email) throw new HttpError(400, 'No verified public contact email. Run research first or add one with its source.');
  if (knownNoMail(p)) throw new HttpError(409, 'This email domain was found not to accept mail. Research another published contact or use a form.');
  if (!hasPublishedContact(p) && p.track !== 'recovery') throw new HttpError(409, 'The email lacks a published source or verification. Find a published address before drafting.');
  if (p.track === 'recovery') throw new HttpError(409, 'This prospect comes from your mailbox history. Use "Draft follow-up" so the message is a threaded reply that you approve.');
  if (['replied', 'declined', 'bounced', 'unsubscribed', 'won', 'lost', 'rejected', 'duplicate'].includes(p.status)) throw new HttpError(409, 'This prospect is ' + p.status + ' and cannot receive outreach.');
  if (p.track === 'inferred' && step !== 'initial') throw new HttpError(409, 'Inferred opportunities get one considered first message and no automatic follow-ups.');
  if (step !== 'initial' && p.status !== 'contacted') throw new HttpError(409, 'Follow-ups are only drafted for contacted prospects who have not replied.');
  const c = await control(env);
  const profile = await getProfile(env);
  const seq = step === 'initial' ? 0 : step === 'followup1' ? 1 : 2;
  const kind = step === 'initial' ? 'initial' : 'followup';
  const dup = await env.DB.prepare("SELECT id FROM messages WHERE prospect_id=? AND kind=? AND sequence_no=? AND status NOT IN ('cancelled','blocked','failed')").bind(prospectId, kind, seq).first();
  if (dup) throw new HttpError(409, 'A message for this step already exists for this prospect.');
  // One business is contacted once, whichever offer it was found through.
  if (step === 'initial') {
    const sameBiz = await env.DB.prepare(
      `SELECT m.id FROM messages m JOIN prospects q ON q.id=m.prospect_id WHERE q.id<>? AND m.kind='initial' AND m.status NOT IN ('cancelled','blocked','failed')
         AND ((q.domain<>'' AND q.domain=?) OR lower(m.to_email)=lower(?)) LIMIT 1`,
    ).bind(prospectId, p.domain && !isThirdPartyHost(p.domain) ? p.domain : '\u0000', p.contact_email).first();
    if (sameBiz) throw new HttpError(409, 'This business already has an outreach message (found through another offer or listing). It will not be contacted twice.');
  }
  const offers = await listOffers(env, true);
  let offer = offers.find((o) => o.id === p.offer_id) ?? null;
  if (!offer && offers.length) { const m = matchOffers(p.evidence, offers, p.segment)[0]; offer = m ? offers.find((o) => o.id === m.offerId) ?? null : null; }
  const draft = await draftOutreach(env, {
    prospect: { company: p.company, contact_name: p.contact_name, contact_email: p.contact_email, source_url: p.source_url, source_title: p.source_title, evidence: p.evidence, segment: p.segment, facts: JSON.parse(p.facts) },
    profile, signature: c.signature, step, offer, mode: p.discovery_mode, modeData: JSON.parse(p.mode_data || '{}'),
  });
  const allowed = p.evidence + ' ' + p.facts + ' ' + (offer?.proof ?? '') + ' ' + profile.credentials;
  const reasons = [...(p.track === 'inferred' ? ['inferred need, not a request: your approval is required'] : []), ...sensitiveReasons(draft.body), ...unsupportedClaims(draft.body, allowed)];
  const parent = seq > 0 ? await env.DB.prepare("SELECT id FROM messages WHERE prospect_id=? AND kind='initial' AND status='sent'").bind(prospectId).first<{ id: number }>() : null;
  if (seq > 0 && !parent) throw new HttpError(400, 'A follow-up needs a sent initial message.');
  const r = await env.DB.prepare(
    `INSERT INTO messages(prospect_id,kind,sequence_no,to_email,subject,body,status,drafted_by,requires_human,human_reason,parent_message_id,created_at,updated_at,offer_id)
     VALUES(?,?,?,?,?,?,'pending_approval',?,?,?,?,?,?,?)`,
  ).bind(prospectId, kind, seq, normEmail(p.contact_email), draft.subject, draft.body, draft.by, reasons.length ? 1 : 0, reasons.join('; '), parent?.id ?? 0, now(), now(), offer?.id ?? 0).run();
  await env.DB.prepare("UPDATE prospects SET status=CASE WHEN status IN ('qualified','needs_contact','discovered') THEN 'drafted' ELSE status END, analysis=?, updated_at=? WHERE id=?")
    .bind(JSON.stringify({ problems: draft.problems, offer: offer?.name ?? draft.offer, notes: draft.notes, by: draft.by }), now(), prospectId).run();
  return { id: r.meta.last_row_id as number, ...draft, requires_human: reasons.length > 0, reasons };
}

export async function updateDraft(env: Env, id: number, body: Record<string, any>) {
  const m = await env.DB.prepare('SELECT * FROM messages WHERE id=?').bind(id).first<any>();
  if (!m) throw new HttpError(404, 'Message not found');
  if (m.status !== 'pending_approval') throw new HttpError(409, 'Only drafts waiting for approval can be edited.');
  const subject = String(body.subject ?? m.subject).replace(/[\r\n]+/g, ' ').trim().slice(0, 200);
  const text = String(body.body ?? m.body).trim().slice(0, 8000);
  if (!subject || !text) throw new HttpError(400, 'Subject and body are required');
  const reasons = sensitiveReasons(text);
  await env.DB.prepare("UPDATE messages SET subject=?, body=?, drafted_by='human', requires_human=?, human_reason=?, updated_at=? WHERE id=?")
    .bind(subject, text, reasons.length ? 1 : 0, reasons.join('; '), now(), id).run();
}

/** Sent-today counts in the owner's time zone. */
export async function sentToday(env: Env, tz: string) {
  const day = localDate(tz);
  const rows = (await env.DB.prepare("SELECT kind, sent_at, status FROM messages WHERE status IN ('sent','sending','uncertain') AND sent_at>? ").bind(now() - 3 * 86400).all<any>()).results;
  const c = { initial: 0, followup: 0 };
  for (const r of rows) if (r.kind !== 'reply' && localDate(tz, new Date(r.sent_at * 1000)) === day) c[r.kind === 'initial' ? 'initial' : 'followup']++;
  // Messages claimed for sending but without a sent_at yet also count.
  const pend = await env.DB.prepare("SELECT kind, count(*) n FROM messages WHERE status IN ('sending','uncertain') AND sent_at=0 AND updated_at>? GROUP BY kind").bind(now() - 86400).all<any>();
  for (const r of pend.results) if (r.kind !== 'reply') c[r.kind === 'initial' ? 'initial' : 'followup'] += r.n;
  return c;
}

/** Approve one or more drafts: schedules each into the recipient's next business-hours slot. */
export async function approve(env: Env, ids: number[], opts: { confirmSensitive?: boolean; actor?: string; auto?: boolean } = {}) {
  const c = await control(env);
  if (c.mode === 'manual' && ids.length > 1 && !opts.auto) throw new HttpError(400, 'Manual mode approves one message at a time. Switch to batch mode to approve several.');
  if (ids.length > 25) throw new HttpError(400, 'Approve at most 25 messages at once.');
  const results: { id: number; ok: boolean; scheduled_at?: number; error?: string }[] = [];
  const reserved = await sentToday(env, c.tz);
  const queued = (await env.DB.prepare("SELECT kind, count(*) n FROM messages WHERE status='scheduled' GROUP BY kind").all<any>()).results;
  const queuedInitial = queued.find((r) => r.kind === 'initial')?.n ?? 0;
  let newInitial = 0;
  for (const id of ids) {
    try {
      const m = await env.DB.prepare('SELECT * FROM messages WHERE id=?').bind(id).first<any>();
      if (!m) throw new Error('Message not found');
      if (m.status !== 'pending_approval') throw new Error('Message is ' + m.status);
      const p = await env.DB.prepare('SELECT * FROM prospects WHERE id=?').bind(m.prospect_id).first<any>();
      const block = await eligibility(env, m, p);
      if (block.length) throw new Error(block.join('; '));
      if (m.requires_human && !opts.confirmSensitive) throw new Error('Needs your explicit confirmation: ' + m.human_reason);
      if (m.kind === 'initial') {
        // Cap what can ever be waiting to go out so the approved backlog cannot exceed the pilot limit per day.
        const pending = queuedInitial + newInitial;
        if (pending >= c.initialLimit * 3) throw new Error(`Too many initial emails already scheduled (${pending}). Let the queue clear first.`);
        newInitial++;
      }
      const tz = p.timezone || c.tz;
      let slot = m.kind === 'reply' ? new Date(Date.now() + 5_000) : nextSlot(tz, new Date(Date.now() + 60_000), c.window);
      // Spread initial emails across days so no more than the daily limit land on one local day.
      if (m.kind === 'initial') slot = await daySlot(env, tz, slot, c);
      await env.DB.prepare("UPDATE messages SET status='scheduled', approved_at=?, approved_by=?, scheduled_at=?, error='', updated_at=? WHERE id=? AND status='pending_approval'")
        .bind(now(), opts.actor ?? 'owner', Math.floor(slot.getTime() / 1000), now(), id).run();
      if (m.kind !== 'reply') await env.DB.prepare("UPDATE prospects SET status=CASE WHEN status IN ('drafted','qualified') THEN 'scheduled' ELSE status END, updated_at=? WHERE id=?").bind(now(), p.id).run();
      await audit(env, opts.auto ? 'auto_approved' : 'approved', `message ${id}`, opts.actor ?? 'owner');
      results.push({ id, ok: true, scheduled_at: Math.floor(slot.getTime() / 1000) });
    } catch (e: any) { results.push({ id, ok: false, error: e.message }); }
  }
  void reserved;
  return results;
}

async function daySlot(env: Env, tz: string, slot: Date, c: Awaited<ReturnType<typeof control>>) {
  const sched = (await env.DB.prepare("SELECT scheduled_at FROM messages WHERE kind='initial' AND status='scheduled'").all<any>()).results;
  const counts = new Map<string, number>();
  for (const r of sched) { const k = localDate(c.tz, new Date(r.scheduled_at * 1000)); counts.set(k, (counts.get(k) ?? 0) + 1); }
  let t = slot;
  for (let i = 0; i < 30; i++) {
    const k = localDate(c.tz, t);
    if ((counts.get(k) ?? 0) < c.initialLimit) { counts.set(k, (counts.get(k) ?? 0) + 1); return t; }
    t = nextSlot(tz, new Date(t.getTime() + 8 * 3600_000 + 60_000), c.window);
    t = new Date(Math.max(t.getTime(), slot.getTime()));
    // move to the next owner-local day
    while (localDate(c.tz, t) === k) t = nextSlot(tz, new Date(t.getTime() + 3600_000), c.window);
  }
  return t;
}

export async function cancel(env: Env, id: number) {
  const r = await env.DB.prepare("UPDATE messages SET status='cancelled', updated_at=? WHERE id=? AND status IN ('pending_approval','scheduled')").bind(now(), id).run();
  if (!r.meta.changes) throw new HttpError(409, 'Only waiting or scheduled messages can be cancelled.');
  await audit(env, 'cancelled', `message ${id}`, 'owner');
}

export async function setPaused(env: Env, paused: boolean) {
  await setSetting(env, 'paused', paused ? '1' : '0');
  await audit(env, paused ? 'paused' : 'resumed', '', 'owner');
}

export async function approveCampaign(env: Env, confirm: string) {
  if (isStaging(env)) throw new HttpError(403, 'Live outreach is permanently disabled in this isolated staging workspace.');
  if (confirm !== 'APPROVE FIRST CAMPAIGN') throw new HttpError(400, 'Type APPROVE FIRST CAMPAIGN to confirm.');
  const sender = await getSetting(env, 'sender_address');
  if (!validEmail(sender)) throw new HttpError(400, 'Set a valid official sender address first.');
  await setSetting(env, 'campaign_approved', '1');
  await setSetting(env, 'send_enabled', '1');
  await audit(env, 'campaign_approved', 'live sending enabled', 'owner');
}
export async function disableSending(env: Env) {
  await setSetting(env, 'send_enabled', '0');
  await setSetting(env, 'campaign_approved', '0');
  if ((await getSetting(env, 'mode')) === 'autopilot') await setSetting(env, 'mode', 'manual');
  await audit(env, 'sending_disabled', '', 'owner');
}

export interface TickReport { synced: boolean; syncError?: string; sent: number; blocked: number; skipped: string[]; autoApproved: number; followupsDrafted: number }

/**
 * One scheduler pass (cron or manual). Order matters:
 * 1. sync mailbox (replies, bounces, opt-outs must be known before anything is sent)
 * 2. bounded autopilot approvals and follow-up drafts
 * 3. send due messages, each re-checked immediately before sending
 */
export async function tick(env: Env): Promise<TickReport> {
  const token = crypto.randomUUID();
  const lease = await env.DB.prepare("INSERT INTO sync_state(k,v,updated_at) VALUES('outreach_lease',?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v,updated_at=excluded.updated_at WHERE sync_state.updated_at<?").bind(token,now(),now()-900).run();
  if (!lease.meta.changes) return {synced:false,sent:0,blocked:0,skipped:['Another scheduler run is still active'],autoApproved:0,followupsDrafted:0};
  try {return await tickInner(env);} finally {await env.DB.prepare("DELETE FROM sync_state WHERE k='outreach_lease' AND v=?").bind(token).run();}
}
async function tickInner(env: Env): Promise<TickReport> {
  const rep: TickReport = { synced: false, sent: 0, blocked: 0, skipped: [], autoApproved: 0, followupsDrafted: 0 };
  const zohoConnected = !!(await getSetting(env, 'zoho_refresh_token'));
  if (zohoConnected) {
    try { await syncMailbox(env); rep.synced = true; } catch (e: any) { rep.syncError = e.message; }
  } else rep.skipped.push('Zoho not connected');
  const c = await control(env);
  if (c.paused) { rep.skipped.push('Global pause is on'); return rep; }
  if (!c.sendEnabled) { rep.skipped.push('Live sending is disabled'); }

  if (c.sendEnabled && c.mode === 'autopilot' && c.campaignApproved && rep.synced) {
    await planFollowups(env, c, rep);
    await autopilotApprove(env, c, rep);
  } else if (c.sendEnabled && c.mode !== 'autopilot' && rep.synced) {
    // In manual/batch modes follow-ups are only drafted (waiting for approval), never sent.
    await planFollowups(env, c, rep);
  }
  if (!c.sendEnabled) return rep;

  const due = (await env.DB.prepare("SELECT * FROM messages WHERE status='scheduled' AND scheduled_at<=? ORDER BY scheduled_at LIMIT 10").bind(now()).all<any>()).results;
  for (const m of due) {
    const r = await sendOne(env, m.id, rep.synced);
    if (r === 'sent') rep.sent++; else if (r === 'blocked') rep.blocked++; else rep.skipped.push(`message ${m.id}: ${r}`);
  }
  return rep;
}

/** Drafts the next follow-up (never sends it) for prospects whose gap has elapsed and who have not replied. */
async function planFollowups(env: Env, c: Awaited<ReturnType<typeof control>>, rep: TickReport) {
  if (c.maxFollowups <= 0) return;
  const rows = (await env.DB.prepare(
    `SELECT p.id, p.status, max(CASE WHEN m.status='sent' THEN m.sent_at END) last_sent,
            sum(CASE WHEN m.kind='followup' AND m.status IN ('sent','pending_approval','scheduled','sending') THEN 1 ELSE 0 END) fu
     FROM prospects p JOIN messages m ON m.prospect_id=p.id
     WHERE p.status IN ('contacted') GROUP BY p.id`,
  ).all<any>()).results;
  for (const r of rows) {
    if (r.fu >= c.maxFollowups || !r.last_sent) continue;
    if (now() - r.last_sent < c.gapDays * 86400) continue;
    if (Number((await getState(env, 'snooze_' + r.id))?.v || 0) > now()) continue;
    const step = r.fu === 0 ? 'followup1' : 'followup2';
    try { await createDraft(env, r.id, step); rep.followupsDrafted++; } catch { /* already drafted or not eligible */ }
  }
}

/** Bounded autopilot: only rule-based template drafts with no sensitive content and a strong, verified lead. */
async function autopilotApprove(env: Env, c: Awaited<ReturnType<typeof control>>, rep: TickReport) {
  const used = await sentToday(env, c.tz);
  const scheduled = (await env.DB.prepare("SELECT count(*) n FROM messages WHERE status='scheduled' AND kind='initial'").first<any>())!.n;
  let room = c.initialLimit - used.initial - scheduled;
  const cands = (await env.DB.prepare(
    `SELECT m.id FROM messages m JOIN prospects p ON p.id=m.prospect_id
     WHERE m.status='pending_approval' AND m.drafted_by='rules' AND m.requires_human=0 AND p.track='explicit' AND p.score>=60 AND p.availability IN ('open','likely_open')
       AND p.contact_email<>'' ORDER BY p.score DESC LIMIT 10`,
  ).all<any>()).results;
  for (const m of cands) {
    if (room <= 0) break;
    const kind = (await env.DB.prepare('SELECT kind FROM messages WHERE id=?').bind(m.id).first<any>()).kind;
    if (kind !== 'initial') continue; // follow-ups in autopilot are approved only after their own checks at send time
    const r = await approve(env, [m.id], { actor: 'autopilot', auto: true });
    if (r[0].ok) { rep.autoApproved++; room--; }
  }
  // Follow-up drafts from templates are also auto-approved, bounded by the follow-up limit.
  const fus = (await env.DB.prepare("SELECT id FROM messages WHERE status='pending_approval' AND kind='followup' AND drafted_by='rules' AND requires_human=0 LIMIT 5").all<any>()).results;
  let fRoom = c.followupLimit - used.followup;
  for (const m of fus) { if (fRoom <= 0) break; const r = await approve(env, [m.id], { actor: 'autopilot', auto: true }); if (r[0].ok) { rep.autoApproved++; fRoom--; } }
}

/**
 * Sends one scheduled message. Fails closed: any doubt blocks the message instead of sending it.
 * Returns 'sent' | 'blocked' | a short reason string when it was left for later.
 */
export async function sendOne(env: Env, id: number, syncedThisTick: boolean): Promise<string> {
  const c = await control(env);
  if (c.paused) return 'paused';
  if (!c.sendEnabled) return 'sending disabled';
  const m = await env.DB.prepare('SELECT * FROM messages WHERE id=?').bind(id).first<any>();
  if (!m || m.status !== 'scheduled') return 'not scheduled';
  const p = await env.DB.prepare('SELECT * FROM prospects WHERE id=?').bind(m.prospect_id).first<any>();
  const block = async (why: string) => {
    await env.DB.prepare("UPDATE messages SET status='blocked', error=?, updated_at=? WHERE id=? AND status='scheduled'").bind(why.slice(0, 300), now(), id).run();
    await audit(env, 'blocked', `message ${id}: ${why}`.slice(0, 300));
    return 'blocked';
  };
  const tz = p.timezone || c.tz;
  const ignoreWindow = env.ALLOW_INSECURE_PROVIDER_URLS === '1' && env.TEST_IGNORE_SEND_WINDOW === '1';
  if (m.kind !== 'reply' && !ignoreWindow && !inWindow(tz, new Date(), c.window)) {
    const next = nextSlot(tz, new Date(), c.window);
    await env.DB.prepare('UPDATE messages SET scheduled_at=?, updated_at=? WHERE id=?').bind(Math.floor(next.getTime() / 1000), now(), id).run();
    return 'outside recipient business hours; rescheduled';
  }
  const used = await sentToday(env, c.tz);
  if (m.kind === 'initial' && used.initial >= c.initialLimit) return 'daily initial limit reached';
  if (m.kind === 'followup' && used.followup >= c.followupLimit) return 'daily follow-up limit reached';
  const why = await eligibility(env, m, p);
  if (why.length) return block(why.join('; '));

  if (m.kind === 'initial' || m.kind === 'followup' || m.kind === 'reply') {
    // Fail closed: before any send, verify the mailbox for existing contact, reply or opt-out.
    if (!syncedThisTick || now()-Number((await getState(env,'last_ok'))?.v || 0)>120 || (await getState(env,'last_error'))?.v) {
      try { await syncMailbox(env); } catch (e: any) { return block('Mailbox sync failed, so the message was not sent: ' + e.message.slice(0, 200)); }
    }
    const current = await env.DB.prepare('SELECT status,scheduled_at FROM messages WHERE id=?').bind(id).first<any>();
    if (current?.status !== 'scheduled') return 'no longer scheduled';
    if (current.scheduled_at > now()) return 'rescheduled after mailbox sync';
    const again = await eligibility(env, m, (await env.DB.prepare('SELECT * FROM prospects WHERE id=?').bind(m.prospect_id).first<any>()));
    if (again.length) return block(again.join('; '));
  }
  if (m.kind === 'followup') {
    if (p.status !== 'contacted') return block('Prospect is no longer in the contacted state (' + p.status + ')');
    const last = await env.DB.prepare("SELECT max(sent_at) t FROM messages WHERE prospect_id=? AND status='sent'").bind(p.id).first<any>();
    if (now() - (last?.t ?? 0) < c.gapDays * 86400 - 60) return block('Minimum gap between messages has not elapsed');
  }
  try {
    if (!(await senderMatchesMailbox(env))) return block('The official sender address does not belong to the connected Zoho mailbox.');
  } catch (e: any) { return block('Could not verify the Zoho mailbox: ' + e.message.slice(0, 200)); }

  // Claim the message atomically so concurrent runs can never send it twice.
  // DNS preflight prevents sends to explicitly invalid domains. An MX record is not mailbox verification.
  const dns = await checkMailDomain(env, m.to_email);
  if (dns.status === 'no_mail') return block(dns.reason);
  // Initial sends must also atomically exclude an already claimed/sent message for this business.
  const to = normEmail(m.to_email), biz = businessMailDomain(to), site = p.domain && !isThirdPartyHost(p.domain) ? p.domain : '';
  const claim = await env.DB.prepare(`UPDATE messages SET status='sending', attempts=attempts+1, updated_at=?
    WHERE id=? AND status='scheduled' AND scheduled_at<=?
    AND EXISTS(SELECT 1 FROM settings WHERE k='send_enabled' AND v='1')
    AND NOT EXISTS(SELECT 1 FROM settings WHERE k='paused' AND v='1')
    AND EXISTS(SELECT 1 FROM prospects p WHERE p.id=messages.prospect_id AND lower(p.contact_email)=?
      AND p.status NOT IN ('declined','bounced','unsubscribed','rejected','duplicate')
      AND (?='reply' OR p.status NOT IN ('replied','in_conversation','quote_sent','won','lost')))
    AND NOT EXISTS(SELECT 1 FROM suppressions s WHERE s.value IN (?,?) AND (?<>'reply' OR s.reason<>'replied'))
    AND (?<>'initial' OR NOT EXISTS(
      SELECT 1 FROM messages other JOIN prospects q ON q.id=other.prospect_id
      WHERE other.id<>? AND other.status IN ('sent','sending','uncertain')
      AND (lower(other.to_email)=? OR (?<>'' AND substr(lower(other.to_email),instr(other.to_email,'@')+1)=?) OR (?<>'' AND q.domain=?))
    ))`).bind(now(), id, now(), to, m.kind, to, '@'+emailDomain(to), m.kind, m.kind, id, to, biz, biz, site, site).run();
  if (!claim.meta.changes) return 'claimed by another run';

  let replyTo = '';
  let subject = m.subject;
  if (m.kind === 'reply') {
    replyTo = m.reply_to_zoho_id || '';
    if (replyTo && !/^re:/i.test(subject)) subject = 'Re: ' + subject;
  }
  if (m.kind === 'followup') {
    const parent = await env.DB.prepare('SELECT zoho_message_id, subject FROM messages WHERE id=?').bind(m.parent_message_id).first<any>();
    if (parent?.zoho_message_id) { replyTo = parent.zoho_message_id; subject = parent.subject.startsWith('Re:') ? parent.subject : 'Re: ' + parent.subject; }
  }
  let accepted = false;
  try {
    const r = await sendMail(env, { to: m.to_email, subject, content: m.body, replyToMessageId: replyTo || undefined });
    accepted = true;
    await env.DB.batch([
      env.DB.prepare("UPDATE messages SET status='sent', sent_at=?, zoho_message_id=?, zoho_thread_id=?, threaded=?, subject=?, error='', updated_at=? WHERE id=?")
        .bind(now(), r.messageId, r.threadId, replyTo ? 1 : 0, subject, now(), id),
      m.kind === 'reply'
        ? env.DB.prepare("UPDATE prospects SET status=CASE WHEN status='replied' THEN 'in_conversation' ELSE status END, updated_at=? WHERE id=?").bind(now(), p.id)
        : env.DB.prepare("UPDATE prospects SET status=CASE WHEN status IN ('discovered','needs_contact','qualified','drafted','scheduled','contacted') THEN 'contacted' ELSE status END, updated_at=? WHERE id=?").bind(now(), p.id),
    ]);
    await audit(env, 'sent', `message ${id} to ${m.to_email.split('@')[1]}`);
    return 'sent';
  } catch (e: any) {
    if (accepted || (e instanceof ZohoError && e.uncertain)) {
      // Never retry automatically: the email may or may not have left.
      await env.DB.prepare("UPDATE messages SET status='uncertain', error=?, sent_at=0 WHERE id=? AND status='sending'")
        .bind('Send outcome unknown. Check the Zoho Sent folder before doing anything else. ' + String(e.message).slice(0, 160), id).run();
      await audit(env, 'send_uncertain', `message ${id}`);
      const persisted = await env.DB.prepare('SELECT status FROM messages WHERE id=?').bind(id).first<{status:string}>();
      return persisted?.status === 'sent' ? 'sent' : 'uncertain';
    }
    await env.DB.prepare("UPDATE messages SET status='failed', error=?, updated_at=? WHERE id=?").bind(String(e.message).slice(0, 300), now(), id).run();
    await audit(env, 'send_failed', `message ${id}: ${String(e.message).slice(0, 200)}`);
    return 'blocked';
  }
}
export { blockedSets };


/** A human-written (or assistant-drafted) reply to something a prospect sent. Always needs your explicit approval. */
export async function createReplyDraft(env: Env, prospectId: number, subject: string, body: string) {
  const p = await env.DB.prepare('SELECT * FROM prospects WHERE id=?').bind(prospectId).first<any>();
  if (!p) throw new HttpError(404, 'Prospect not found');
  if (!p.contact_email) throw new HttpError(400, 'This prospect has no contact email.');
  if (['declined', 'bounced', 'unsubscribed'].includes(p.status)) throw new HttpError(409, 'This contact is ' + p.status + '. No message may be sent.');
  const text = body.trim().slice(0, 8000), subj = subject.replace(/[\r\n]+/g, ' ').trim().slice(0, 200);
  if (!text || !subj) throw new HttpError(400, 'Subject and message are required.');
  if (/\[[^\]]{2,}\]/.test(text)) throw new HttpError(400, 'The message still contains [bracketed placeholders]. Fill them in first.');
  const inbound = await env.DB.prepare("SELECT zoho_message_id FROM mail_events WHERE folder='inbox' AND prospect_id=? ORDER BY occurred_at DESC LIMIT 1").bind(prospectId).first<{ zoho_message_id: string }>();
  const reasons = ['reply to a customer: your approval is required', ...sensitiveReasons(text)];
  const r = await env.DB.prepare(
    `INSERT INTO messages(prospect_id,kind,sequence_no,to_email,subject,body,status,drafted_by,requires_human,human_reason,reply_to_zoho_id,created_at,updated_at)
     VALUES(?,'reply',0,?,?,?,'pending_approval','human',1,?,?,?,?)`,
  ).bind(prospectId, normEmail(p.contact_email), subj, text, reasons.join('; '), inbound?.zoho_message_id ?? '', now(), now()).run();
  await audit(env, 'reply_drafted', `prospect ${prospectId}`, 'owner');
  return { id: r.meta.last_row_id as number, threaded: !!inbound };
}

/** You checked Zoho yourself after an ambiguous send. Nothing is ever retried automatically. */
export async function resolveUncertain(env: Env, id: number, outcome: string) {
  const m = await env.DB.prepare('SELECT * FROM messages WHERE id=?').bind(id).first<any>();
  if (!m || m.status !== 'uncertain') throw new HttpError(409, 'Only messages with an uncertain send outcome can be resolved.');
  if (outcome === 'sent') {
    await env.DB.batch([
      env.DB.prepare("UPDATE messages SET status='sent', sent_at=?, error='Confirmed sent by owner', updated_at=? WHERE id=?").bind(now(), now(), id),
      m.kind === 'reply' ? env.DB.prepare('SELECT 1') : env.DB.prepare("UPDATE prospects SET status=CASE WHEN status IN ('discovered','needs_contact','qualified','drafted','scheduled','contacted') THEN 'contacted' ELSE status END, updated_at=? WHERE id=?").bind(now(), m.prospect_id),
    ]);
  } else if (outcome === 'not_sent') {
    await env.DB.prepare("UPDATE messages SET status='failed', error='Owner confirmed it was not sent. Create a new draft to try again.', updated_at=? WHERE id=?").bind(now(), id).run();
  } else throw new HttpError(400, 'Outcome must be sent or not_sent');
  await audit(env, 'uncertain_resolved', `message ${id}: ${outcome}`, 'owner');
}

/** Contacted prospects with their next follow-up date and anything that would block it. */
export async function followupsOverview(env: Env) {
  const c = await control(env);
  const rows = (await env.DB.prepare(
    `SELECT p.id, p.company, p.contact_email, p.status, p.timezone,
            max(CASE WHEN m.status='sent' THEN m.sent_at END) last_sent,
            sum(CASE WHEN m.kind='followup' AND m.status='sent' THEN 1 ELSE 0 END) sent_fu,
            sum(CASE WHEN m.kind='followup' AND m.status IN ('pending_approval','scheduled') THEN 1 ELSE 0 END) open_fu
     FROM prospects p JOIN messages m ON m.prospect_id=p.id
     WHERE m.kind IN ('initial','followup') AND p.status IN ('contacted','replied','in_conversation','declined','unsubscribed','bounced')
     GROUP BY p.id ORDER BY last_sent DESC LIMIT 200`,
  ).all<any>()).results;
  return {
    gapDays: c.gapDays, maxFollowups: c.maxFollowups,
    items: rows.map((r) => {
      const next = r.last_sent ? r.last_sent + c.gapDays * 86400 : 0;
      let state = 'waiting';
      if (['replied', 'in_conversation'].includes(r.status)) state = 'stopped: they replied';
      else if (['declined', 'unsubscribed', 'bounced'].includes(r.status)) state = 'stopped: ' + r.status;
      else if (r.sent_fu >= c.maxFollowups) state = 'sequence complete';
      else if (r.open_fu > 0) state = 'follow-up drafted or scheduled';
      else if (next <= now()) state = 'due: ready to draft';
      return { ...r, next_due: next, state };
    }),
  };
}

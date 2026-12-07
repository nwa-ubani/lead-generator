// Pure analysis of historical mailbox conversations. Finds who is worth a reply or follow-up, and who must be left alone.
export interface MailEv { id: string; folder: 'inbox' | 'sent'; from: string; to: string; subject: string; snippet: string; at: number; cls: string }
export type RecCategory = 'unanswered_enquiry' | 'unfinished_negotiation' | 'interested_gone_quiet' | 'sent_no_reply';

export interface RecCandidate {
  email: string; category: RecCategory; subject: string; lastAt: number; daysIdle: number; lastDirection: 'in' | 'out';
  lastInboundId: string; lastOutboundId: string; evidence: { at: number; dir: 'in' | 'out'; text: string; id: string }[];
  signals: { price: boolean; interest: boolean; negotiation: boolean }; outboundSinceInbound: number; outboundTotal: number; inboundTotal: number;
  score: number; reason: string;
}
export interface RecSkip { email: string; reason: string }

const AUTO_LOCAL = /^(no-?reply|do-?not-?reply|notifications?|notify|mailer|mailer-daemon|postmaster|newsletter|news|updates?|billing|invoices?|receipts?|alerts?|bounce|automated|system|admin@|info-noreply)/i;
const AUTO_DOMAIN = /(^|\.)(zoho\.com|zohomail\.com|zohocorp\.com|google\.com|googlemail\.com|facebookmail\.com|linkedin\.com|github\.com|paypal\.com|stripe\.com|paystack\.com|flutterwave\.com|mailchimp\.com|sendgrid\.net|amazonses\.com|slack\.com|notion\.so|calendly\.com|zoom\.us)$/i;
const AUTO_SUBJECT = /(receipt|invoice #|your invoice|verify your|verification code|confirm your (?:email|account)|password reset|welcome to|newsletter|weekly digest|security alert|your order|order confirmation|out of office|automatic reply|delivery status|undeliverable)/i;
const ENQUIRY = /(\?|quote|proposal|rates?|pricing|price|budget|help|need|project|available|availability|interested|call|meeting|scope|timeline|brief|work with)/i;
const NEGOTIATION = /(quote|proposal|budget|scope|rates?|pricing|price|deposit|contract|agreement|discount|timeline|invoice|terms)/i;
const INTEREST = /(interested|sounds good|let'?s (?:talk|chat|schedule|do)|send (?:me )?(?:more|details|samples|a quote)|tell me more|available|would like to|can you (?:help|do))/i;
const DAY = 86400;

export const isAutomated = (email: string, subject = '') => {
  const [l, d] = email.split('@'); return !l || !d || AUTO_LOCAL.test(l) || AUTO_DOMAIN.test(d) || (subject !== '' && AUTO_SUBJECT.test(subject) && !ENQUIRY.test(subject.replace(AUTO_SUBJECT, '')));
};

export function analyzeHistory(events: MailEv[], opts: { own: Set<string>; suppressed: Set<string>; now: number; maxAgeDays?: number }): { candidates: RecCandidate[]; skipped: RecSkip[]; hardStops: { email: string; reason: 'declined' | 'unsubscribed' | 'bounced' }[] } {
  const maxAge = (opts.maxAgeDays ?? 365) * DAY;
  const byCp = new Map<string, MailEv[]>();
  for (const e of events) {
    const cp = (e.folder === 'inbox' ? e.from : e.to).toLowerCase();
    if (!cp || opts.own.has(cp)) continue;
    byCp.set(cp, [...(byCp.get(cp) ?? []), e]);
  }
  const candidates: RecCandidate[] = [], skipped: RecSkip[] = [], hardStops: { email: string; reason: 'declined' | 'unsubscribed' | 'bounced' }[] = [];
  const dom = (e: string) => '@' + e.split('@')[1];
  for (const [email, evs] of byCp) {
    evs.sort((a, b) => a.at - b.at);
    const last = evs.at(-1)!;
    const inbound = evs.filter((e) => e.folder === 'inbox'), outbound = evs.filter((e) => e.folder === 'sent');
    const stop = inbound.find((e) => ['decline', 'unsubscribe', 'bounce'].includes(e.cls));
    if (stop) { hardStops.push({ email, reason: stop.cls === 'decline' ? 'declined' : stop.cls === 'unsubscribe' ? 'unsubscribed' : 'bounced' }); skipped.push({ email, reason: 'they declined, unsubscribed or bounced' }); continue; }
    if (opts.suppressed.has(email) || opts.suppressed.has(dom(email))) { skipped.push({ email, reason: 'suppressed' }); continue; }
    if (isAutomated(email, last.subject) && inbound.length > 0 && outbound.length === 0) { skipped.push({ email, reason: 'automated sender' }); continue; }
    if (isAutomated(email)) { skipped.push({ email, reason: 'automated sender' }); continue; }
    if (opts.now - last.at > maxAge) { skipped.push({ email, reason: 'older than ' + (opts.maxAgeDays ?? 365) + ' days' }); continue; }
    const human = inbound.filter((e) => e.cls !== 'auto_reply');
    const lastIn = human.at(-1), lastOut = outbound.at(-1);
    const daysIdle = Math.floor((opts.now - last.at) / DAY);
    const text = evs.map((e) => e.subject + ' ' + e.snippet).join(' ');
    const signals = { price: NEGOTIATION.test(text), interest: INTEREST.test(inbound.map((e) => e.snippet + ' ' + e.subject).join(' ')), negotiation: NEGOTIATION.test(text) && inbound.length > 0 && outbound.length > 0 };
    const outSince = lastIn ? outbound.filter((e) => e.at > lastIn.at).length : outbound.length;
    const base = { email, subject: (lastIn ?? lastOut ?? last).subject.replace(/^(re|fwd?):\s*/i, ''), lastAt: last.at, daysIdle, lastDirection: (last.folder === 'inbox' ? 'in' : 'out') as 'in' | 'out', lastInboundId: lastIn?.id ?? '', lastOutboundId: lastOut?.id ?? '', signals, outboundSinceInbound: outSince, outboundTotal: outbound.length, inboundTotal: human.length,
      evidence: evs.slice(-4).map((e) => ({ at: e.at, dir: (e.folder === 'inbox' ? 'in' : 'out') as 'in' | 'out', text: e.snippet.slice(0, 240) || e.subject, id: e.id })) };
    let category: RecCategory | null = null, score = 0, reason = '';
    if (lastIn && last.id === lastIn.id && (outSince === 0) && ENQUIRY.test(lastIn.snippet + ' ' + lastIn.subject)) {
      category = 'unanswered_enquiry'; score = 85 + (signals.interest || signals.price ? 8 : 0); reason = 'They wrote to you and the last message in the conversation is theirs.';
    } else if (signals.negotiation && daysIdle >= 3 && daysIdle <= 180) {
      category = 'unfinished_negotiation'; score = 75; reason = 'Price, scope or a proposal was discussed and the conversation stopped without an outcome.';
    } else if (lastIn && signals.interest && last.folder === 'sent' && daysIdle >= 5 && daysIdle <= 120) {
      category = 'interested_gone_quiet'; score = 60; reason = 'They showed interest, you replied, and they have not answered since.';
    } else if (human.length === 0 && outbound.length > 0 && daysIdle >= 4 && daysIdle <= 90) {
      if (outbound.length > 2) { skipped.push({ email, reason: 'already followed up twice with no reply' }); continue; }
      category = 'sent_no_reply'; score = 35; reason = `You wrote ${outbound.length} time(s) and they have not replied.`;
    }
    if (!category) { skipped.push({ email, reason: 'no clear opportunity' }); continue; }
    if (daysIdle > 60) score -= 25; else if (daysIdle > 14) score -= 10;
    candidates.push({ ...base, category, score: Math.max(5, Math.min(95, score)), reason });
  }
  candidates.sort((a, b) => b.score - a.score || a.daysIdle - b.daysIdle);
  return { candidates, skipped, hardStops };
}

export const CATEGORY_LABEL: Record<RecCategory, string> = {
  unanswered_enquiry: 'Unanswered enquiry', unfinished_negotiation: 'Unfinished negotiation', interested_gone_quiet: 'Interested, went quiet', sent_no_reply: 'Sent, no reply yet',
};

const d = (ts: number) => new Date(ts * 1000).toISOString().slice(0, 10);
/** Follow-up wording for recovered conversations. Placeholder-free so it can be approved as written; only facts from the mailbox are used. */
export function recoveryDraft(c: { category: RecCategory; subject: string; lastAt: number; firstName: string }, signature: string): { subject: string; body: string } {
  const hello = c.firstName ? `Hi ${c.firstName},` : 'Hello,';
  const subj = c.subject ? 'Re: ' + c.subject : 'Following up';
  const opt = 'If this is no longer relevant, just tell me and I will stop writing.';
  const body: Record<RecCategory, string> = {
    unanswered_enquiry: `${hello}\n\nThank you for your message of ${d(c.lastAt)} about "${c.subject}". I am sorry I did not get back to you sooner. Could you tell me a little more about what you need and when, so I can suggest the right next step?\n\n${opt}\n\n${signature}`,
    unfinished_negotiation: `${hello}\n\nI wanted to check in on our conversation about "${c.subject}" (last message ${d(c.lastAt)}). Is this still something you would like to move forward with? I am happy to adjust the scope or timing if that would help.\n\n${opt}\n\n${signature}`,
    interested_gone_quiet: `${hello}\n\nA quick follow-up on my reply of ${d(c.lastAt)} about "${c.subject}". If you are still interested, tell me what would be most useful and I will send it over.\n\n${opt}\n\n${signature}`,
    sent_no_reply: `${hello}\n\nFollowing up on my email of ${d(c.lastAt)} about "${c.subject}". If it is relevant I would be glad to share a short outline of how I would approach it. If not, no problem at all.\n\n${opt}\n\n${signature}`,
  };
  return { subject: subj, body: body[c.category] };
}

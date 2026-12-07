import type { Env } from './types.ts';
import { getProfile } from './profile.ts';
import { listOffers } from './offers.ts';
import { modeApproach, type Mode } from './modes-core.ts';
import { type Offer, approachFor, budgetFit, matchOffers, offerReadiness, parseMoney, DEAL_LABEL } from './offers-core.ts';
import { findBudget } from './discovery-core.ts';
import { safeProofLines } from './ai.ts';

/** The sales recommendation for one prospect: which offer, what to charge, which proof, how to approach. Built only from the owner's own data. */
export async function recommend(env: Env, p: any) {
  const [offers, profile] = await Promise.all([listOffers(env), getProfile(env)]);
  const active = offers.filter((o) => o.status === 'active');
  const text = p.evidence + ' ' + (p.assumptions ?? '');
  const matches = matchOffers(text, active, p.segment);
  const stored: any[] = JSON.parse(p.offer_match || '[]');
  const chosenId = active.find((o) => o.id === p.offer_id) ? p.offer_id : matches[0]?.offerId ?? stored.find((m) => active.some((o) => o.id === m.offer_id))?.offer_id ?? 0;
  const offer: Offer | undefined = active.find((o) => o.id === chosenId);
  if (!offer) return { offer: null, message: active.length ? 'No active offer matches this prospect.' : 'There are no active offers. Create or activate one in the Offers tab.', alternatives: [] };
  const budget = findBudget(p.evidence), money = budget.amount ? parseMoney(budget.amount) : null;
  const bf = budgetFit(offer, money);
  const signals = (JSON.parse(p.intent_signals || '[]') as any[]).map((s) => s.type);
  const proofLines = safeProofLines(offer, profile);
  const warnings = [...offerReadiness(offer).filter((w) => /price|minimum|proof|capacity|delivery/i.test(w))];
  if (bf.fit === 'below_min' || bf.fit === 'below_start' || bf.fit === 'currency_differs') warnings.unshift(bf.note);
  const cur = matches.find((m) => m.offerId === offer.id);
  return {
    offer: { id: offer.id, name: offer.name, dealType: DEAL_LABEL[offer.dealType], channel: offer.channel },
    why: cur?.reasons.length ? cur.reasons : ['Closest match among your active offers'], matchScore: cur?.score ?? stored.find((m) => m.offer_id === offer.id)?.score ?? 0,
    alternatives: matches.filter((m) => m.offerId !== offer.id).slice(0, 3).map((m) => ({ id: m.offerId, name: m.name, score: m.score })),
    pricing: {
      from: offer.priceFrom, floor: offer.minDeal, currency: offer.currency, depositPct: offer.depositPct, theirBudget: money?.raw ?? '', budgetFit: bf.fit, note: bf.note,
      text: offer.priceFrom > 0 ? `Starting at ${offer.priceFrom.toLocaleString('en')} ${offer.currency}${offer.minDeal > 0 ? `; do not go below ${offer.minDeal.toLocaleString('en')} ${offer.currency}` : ''}; ${offer.depositPct}% deposit.` : 'No starting price is set for this offer. Add one in the Offers tab; the app will never invent a price.',
    },
    delivery: offer.deliveryTime || 'Not set', capacity: offer.weeklyCapacity || 'Not set',
    proof: { lines: proofLines, urls: (offer.proofUrls.length ? offer.proofUrls : profile.portfolioUrls).slice(0, 3), missing: !proofLines.length && !offer.proofUrls.length && !profile.portfolioUrls.length },
    approach: (() => { const a = approachFor(signals, offer, !!p.contact_email); const m = (p.discovery_mode || 'explicit') as Mode; return m === 'explicit' ? a : { ...a, angle: modeApproach(m, signals), channel: m === 'problem' ? 'Public thread: reply in the discussion itself. This app does not message people privately from forums.' : a.channel }; })(), warnings,
  };
}

export function recommendationText(r: any): string {
  if (!r.offer) return '';
  return [`Recommended offer: ${r.offer.name} (${r.offer.dealType}).`, `Pricing guidance: ${r.pricing.text}${r.pricing.theirBudget ? ' Their stated budget: ' + r.pricing.theirBudget + ' (' + r.pricing.budgetFit.replace('_', ' ') + ').' : ''}`, `Delivery: ${r.delivery}. Capacity: ${r.capacity}.`,
    r.proof.lines.length ? 'Verified proof: ' + r.proof.lines.join(' | ') : 'No verified proof on file: do not cite results.', r.proof.urls.length ? 'Portfolio: ' + r.proof.urls.join(' ') : '', `Approach: ${r.approach.angle} Channel: ${r.approach.channel}`].filter(Boolean).join('\n');
}

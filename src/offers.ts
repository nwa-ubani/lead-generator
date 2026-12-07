import { type Env, HttpError } from './types.ts';
import { audit, now } from './util.ts';
import { type Offer, OfferError, offerFromRow, validateOffer, matchOffers, type Strategy, allocateCredits, offerQueries, offerReadiness } from './offers-core.ts';
import { GROWNOWNOW_OFFERS } from './offers-seed.ts';
import { getProfile } from './discovery.ts';

const COLS = ['name', 'status', 'description', 'problem', 'outcome', 'icp', 'industries', 'decision_makers', 'buying_signals', 'search_phrases', 'problem_phrases', 'negative_keywords', 'price_from', 'min_deal', 'currency', 'deposit_pct', 'delivery_time', 'weekly_capacity', 'proof', 'proof_urls', 'channel', 'exclusions', 'deal_type'];
const values = (o: Omit<Offer, 'id' | 'sortOrder'>) => [o.name, o.status, o.description, o.problem, o.outcome, o.icp, JSON.stringify(o.industries), JSON.stringify(o.decisionMakers), JSON.stringify(o.buyingSignals), JSON.stringify(o.searchPhrases), JSON.stringify(o.problemPhrases), JSON.stringify(o.negativeKeywords), o.priceFrom, o.minDeal, o.currency, o.depositPct, o.deliveryTime, o.weeklyCapacity, o.proof, JSON.stringify(o.proofUrls), o.channel, JSON.stringify(o.exclusions), o.dealType];

export async function listOffers(env: Env, activeOnly = false): Promise<Offer[]> {
  const rows = (await env.DB.prepare(activeOnly ? "SELECT * FROM offers WHERE status='active' ORDER BY sort_order, id" : 'SELECT * FROM offers ORDER BY sort_order, id').all<any>()).results;
  return rows.map(offerFromRow);
}
export async function getOffer(env: Env, id: number): Promise<Offer | null> {
  const r = await env.DB.prepare('SELECT * FROM offers WHERE id=?').bind(id).first<any>();
  return r ? offerFromRow(r) : null;
}

const wrap = (e: unknown) => (e instanceof OfferError ? new HttpError(400, e.message) : e);

export async function createOffer(env: Env, d: Record<string, any>) {
  let v; try { v = validateOffer(d); } catch (e) { throw wrap(e); }
  if (await env.DB.prepare('SELECT 1 FROM offers WHERE lower(name)=lower(?)').bind(v.name).first()) throw new HttpError(409, 'An offer with this name already exists.');
  const max = (await env.DB.prepare('SELECT COALESCE(MAX(sort_order),0) m FROM offers').first<any>())!.m;
  const r = await env.DB.prepare(`INSERT INTO offers(${COLS.join(',')},sort_order,created_at,updated_at) VALUES(${COLS.map(() => '?').join(',')},?,?,?)`).bind(...values(v), max + 1, now(), now()).run();
  await audit(env, 'offer_created', v.name, 'owner');
  return r.meta.last_row_id as number;
}

export async function updateOffer(env: Env, id: number, d: Record<string, any>) {
  const cur = await getOffer(env, id); if (!cur) throw new HttpError(404, 'Offer not found');
  let v; try { v = validateOffer({ ...d, status: d.status ?? cur.status }, cur.status); } catch (e) { throw wrap(e); }
  if (await env.DB.prepare('SELECT 1 FROM offers WHERE lower(name)=lower(?) AND id<>?').bind(v.name, id).first()) throw new HttpError(409, 'Another offer already uses this name.');
  await env.DB.prepare(`UPDATE offers SET ${COLS.map((c) => c + '=?').join(',')}, updated_at=? WHERE id=?`).bind(...values(v), now(), id).run();
  await audit(env, 'offer_updated', v.name, 'owner');
}

export async function setOfferStatus(env: Env, id: number, status: string) {
  const cur = await getOffer(env, id); if (!cur) throw new HttpError(404, 'Offer not found');
  if (!['active', 'paused'].includes(status)) throw new HttpError(400, 'Status must be active or paused');
  if (status === 'active' && !cur.searchPhrases.length) throw new HttpError(400, 'Add at least one search phrase before activating this offer.');
  await env.DB.prepare('UPDATE offers SET status=?, updated_at=? WHERE id=?').bind(status, now(), id).run();
  await audit(env, 'offer_' + status, cur.name, 'owner');
}

export async function deleteOffer(env: Env, id: number) {
  const cur = await getOffer(env, id); if (!cur) throw new HttpError(404, 'Offer not found');
  const used = await env.DB.prepare('SELECT (SELECT count(*) FROM prospects WHERE offer_id=?) p, (SELECT count(*) FROM messages WHERE offer_id=?) m').bind(id, id).first<any>();
  if (used.p || used.m) throw new HttpError(409, `This offer is linked to ${used.p} prospect(s) and ${used.m} message(s). Pause it instead of deleting it so history stays accurate.`);
  await env.DB.prepare('DELETE FROM offers WHERE id=?').bind(id).run();
  await audit(env, 'offer_deleted', cur.name, 'owner');
}

/** Adds the six GrowNowNow starter offers that do not exist yet (matched by name). Existing offers are never changed. */
export async function seedGrowNowNow(env: Env) {
  const existing = new Set((await listOffers(env)).map((o) => o.name.toLowerCase()));
  let added = 0;
  for (const o of GROWNOWNOW_OFFERS) { if (existing.has(String(o.name).toLowerCase())) continue; await createOffer(env, o); added++; }
  return { added, skipped: GROWNOWNOW_OFFERS.length - added };
}

export interface DiscoveryPlan { strategy: Strategy; offers: { id: number; name: string; credits: number; prioritized: boolean; queries: string[] }[]; credits: number }

/** Decides which offers to search, how many credits each gets and the exact queries. Used by the real run and by the preview. */
export async function planDiscovery(env: Env, opts: { offerIds?: number[]; prioritizeIds?: number[]; strategy?: Strategy; budget: number; seed: string; recent: Set<string> }): Promise<DiscoveryPlan> {
  const profile = await getProfile(env);
  let offers = await listOffers(env, true);
  if (opts.offerIds?.length) offers = offers.filter((o) => opts.offerIds!.includes(o.id));
  const strategy = opts.strategy ?? 'balanced';
  const alloc = allocateCredits(offers, opts.budget, strategy, new Set(opts.prioritizeIds ?? []));
  const markets = profile.markets.length ? profile.markets : profile.locations;
  const plan: DiscoveryPlan = { strategy, credits: 0, offers: [] };
  const taken = new Set(opts.recent);
  for (const o of offers) {
    const n = alloc.get(o.id) ?? 0; if (!n) continue;
    const qs = offerQueries(o, markets, n, opts.seed, taken, strategy);
    qs.forEach((q) => taken.add(q.toLowerCase()));
    plan.offers.push({ id: o.id, name: o.name, credits: qs.length, prioritized: !!opts.prioritizeIds?.includes(o.id), queries: qs });
    plan.credits += qs.length;
  }
  return plan;
}

export { matchOffers, offerReadiness };

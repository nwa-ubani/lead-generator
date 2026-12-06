// Prints SQL that inserts the six GrowNowNow starter offers (used to seed the production database through the D1 console/API).
import { GROWNOWNOW_OFFERS } from '../src/offers-seed.ts';
import { validateOffer } from '../src/offers-core.ts';
const q = (v: unknown) => (typeof v === 'number' ? String(v) : `'${String(v).replace(/'/g, "''")}'`);
const now = Math.floor(Date.now() / 1000);
GROWNOWNOW_OFFERS.forEach((o, i) => {
  const v = validateOffer(o);
  const cols = ['name', 'status', 'description', 'problem', 'outcome', 'icp', 'industries', 'decision_makers', 'buying_signals', 'search_phrases', 'negative_keywords', 'price_from', 'min_deal', 'currency', 'deposit_pct', 'delivery_time', 'weekly_capacity', 'proof', 'proof_urls', 'channel', 'exclusions', 'deal_type', 'sort_order', 'created_at', 'updated_at'];
  const vals = [v.name, v.status, v.description, v.problem, v.outcome, v.icp, JSON.stringify(v.industries), JSON.stringify(v.decisionMakers), JSON.stringify(v.buyingSignals), JSON.stringify(v.searchPhrases), JSON.stringify(v.negativeKeywords), v.priceFrom, v.minDeal, v.currency, v.depositPct, v.deliveryTime, v.weeklyCapacity, v.proof, JSON.stringify(v.proofUrls), v.channel, JSON.stringify(v.exclusions), v.dealType, i + 1, now, now];
  console.log(`INSERT INTO offers(${cols.join(',')}) VALUES(${vals.map(q).join(',')});`);
});

// Prints SQL that fills in plain-language problem phrases on the six starter offers, but only where the owner has not set any yet.
import { GROWNOWNOW_OFFERS } from '../src/offers-seed.ts';
import { validateOffer } from '../src/offers-core.ts';

const q = (v: string) => `'${v.replace(/'/g, "''")}'`;
for (const o of GROWNOWNOW_OFFERS) {
  const v = validateOffer(o);
  console.log(`UPDATE offers SET problem_phrases=${q(JSON.stringify(v.problemPhrases))}, updated_at=strftime('%s','now') WHERE name=${q(v.name)} AND problem_phrases='[]';`);
}

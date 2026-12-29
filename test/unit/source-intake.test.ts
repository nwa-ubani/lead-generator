import {test} from 'node:test';
import assert from 'node:assert/strict';
import {normalizeSource,evaluateSource,canonicalSource} from '../../src/source-intake.ts';
const t=Date.parse('2026-12-27T05:00:00Z')/1000;
const source={buyer:'Mock Buyer',title:'Lifecycle support RFP',reference:'mock-001',url:'https://buyer.example/rfp?utm_source=search',type:'procurement',source:'original',checkedOn:'2026-12-27',deadline:'2027-01-15',availability:'open',evidence:'Mock buyer seeks lifecycle consultant',offer:'Lifecycle marketing',fit:'confirmed',fitNotes:'Scope matched against offer',eligibility:'confirmed',eligibilityNotes:'Mock source accepts independent remote consultants worldwide',route:'published_email',contact:'marketing@buyer.example',contactEvidence:'Address on mock tender'};
test('manual radar: exact evidence, no inferred intent or contactability',()=>{
 const r=normalizeSource(source,t);
 assert.equal(r.url,'https://buyer.example/rfp');
 assert.equal(evaluateSource(r,t).status,'review_ready');
 assert.equal(evaluateSource(r,t,true).status,'blocked');
 assert.equal(evaluateSource({...r,deadline:'2026-12-26'},t).status,'rejected');
 assert.equal(evaluateSource({...r,deadline:'2026-12-27'},t).status,'research');
 assert.equal(evaluateSource({...r,checkedOn:'2026-12-19'},t).status,'research');
 assert.equal(evaluateSource({...r,source:'aggregator'},t).status,'research');
 assert.equal(evaluateSource({...r,type:'staff_job'},t).status,'rejected');
 assert.equal(evaluateSource({...r,fit:'partial'},t).status,'research');
 assert.equal(evaluateSource({...r,eligibility:'unknown'},t).status,'research');
 assert.equal(evaluateSource({...r,eligibility:'excluded'},t).status,'rejected');
 assert.equal(evaluateSource({...r,route:'paid_marketplace'},t).status,'research');
});
test('manual radar: validates local/private URLs and unsupported evidence',()=>{
 assert.throws(()=>canonicalSource('http://buyer.example'));
 assert.throws(()=>canonicalSource('https://127.0.0.1/'));
 assert.throws(()=>normalizeSource({...source,checkedOn:'2026-12-28'},t));
 assert.throws(()=>normalizeSource({...source,deadline:'2027-02-30'},t));
 assert.throws(()=>normalizeSource({...source,fitNotes:''},t));
 assert.throws(()=>normalizeSource({...source,eligibilityNotes:''},t));
 assert.throws(()=>normalizeSource({...source,contactEvidence:''},t));
});

test('direct requests without due date need original, recently published and verified evidence',()=>{
 const row={...source,type:'agency_contract',deadline:'',publishedOn:'2026-12-24',route:'published_dm',contact:'https://buyer.example/contact',contactEvidence:'Founder invited DMs'};
 const r=normalizeSource(row,t);
 assert.equal(evaluateSource(r,t).status,'review_ready');
 assert.equal(evaluateSource({...r,publishedOn:'2026-12-19'},t).status,'research');
 assert.equal(evaluateSource({...r,type:'procurement'},t).status,'research');
 assert.equal(evaluateSource({...r,source:'authorized_repost'},t).status,'research');
 assert.equal(evaluateSource({...r,availability:'unknown'},t).status,'research');
 assert.throws(()=>normalizeSource({...row,publishedOn:'2026-12-28'},t),/Publication date/);
 assert.throws(()=>normalizeSource({...row,type:'agency contract'},t),/Invalid request type/);
 assert.throws(()=>normalizeSource({...row,route:'published email'},t),/Invalid response route/);
});

test('problem-aware and warm sources are always review-only, even with apparently complete qualification fields',()=>{
 const p=normalizeSource({...source,type:'problem_signal',publishedOn:'2026-12-18'},t);
 assert.equal(evaluateSource(p,t).status,'problem_review');
 assert.equal(evaluateSource(p,t).open,false);
 assert.equal(evaluateSource(p,t).reachable,false);
 assert.equal(evaluateSource({...p,source:'aggregator'},t).status,'research');
 assert.equal(evaluateSource({...p,publishedOn:'2026-11-01'},t).status,'research');
 assert.equal(evaluateSource(p,t,true).status,'blocked');
 const w=normalizeSource({...source,type:'warm_conversation'},t);
 assert.equal(evaluateSource(w,t).status,'warm_review');
 assert.equal(evaluateSource(w,t).open,false);
 assert.equal(evaluateSource({...w,availability:'closed'},t).status,'rejected');
 assert.equal(evaluateSource({...w,checkedOn:'2026-11-01'},t).status,'research');
});

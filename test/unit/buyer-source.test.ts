import test from 'node:test';
import assert from 'node:assert/strict';
import { checkBuyerPage, sourceCheckFresh } from '../../src/buyer-source.ts';
import { classifyResult,judgeAvailability } from '../../src/classify.ts';
import { validateOffer,type Offer } from '../../src/offers-core.ts';
import { GROWNOWNOW_OFFERS } from '../../src/offers-seed.ts';
import { assess } from '../../src/assess.ts';
const today=new Date('2026-12-27T01:00:00Z');
const email={id:4,sortOrder:1,...validateOffer(GROWNOWNOW_OFFERS[3])} as Offer;
const url='https://www.linkedin.com/posts/example-asking-for-email-help-123456789';
const ctx={competitors:[],hasOfferMatch:true};
test('closed buyer post and expired listing reject, even if old apply language remains',()=>{
 const closed='<article>***Opportunity Closed*** Thanks to everyone. I am looking for a freelance email marketer to help our brand. Apply now.</article>';
 assert.equal(checkBuyerPage(url,closed,[email],today,'partnership').status,'closed');
 assert.equal(judgeAvailability('Opportunity Closed. Apply now.','2026-12-22',today,true).status,'closed');
 assert.equal(judgeAvailability('Apply now','2026-10-01',today).status,'stale');
});
test('public request may be from direct buyer rather than agency; a freelancer advertising skills is not a buyer',()=>{
 assert.equal(classifyResult({url,title:'Email freelancer wanted',text:'I am looking for a freelance email marketing specialist for our store.',mode:'partnership'},ctx).cls,'paid_freelance');
 assert.equal(classifyResult({url,title:'Freelance email marketer',text:'I am a freelance email marketer. I help businesses create sequences.',mode:'partnership'},ctx).cls,'irrelevant');
});
test('original source needs request and open evidence, not just HTTP 200',()=>{
 assert.equal(checkBuyerPage(url,'<main>Sign in or join LinkedIn.</main>',[email],today,'explicit').status,'unverified');
 assert.equal(checkBuyerPage(url,'<article>I am looking for a freelance email marketing specialist for our store.</article>',[email],today,'explicit').status,'unverified');
 assert.equal(checkBuyerPage(url,'<article>I am looking for a freelance email marketing specialist for our store. Applications are open. Worldwide applicants welcome.</article>',[email],today,'explicit').status,'open');
});
test('elapsed verification expires; blocked checks never promote an opportunity',()=>{
 const check={status:'open' as const,reason:'verified',url,checkedAt:100000};
 assert.equal(sourceCheckFresh(check,100000+7*86400),true); assert.equal(sourceCheckFresh(check,100000+7*86400+1),false);
 assert.equal(sourceCheckFresh({...check,status:'unverified'},100001),false);
 const ctx2={offers:[email],competitors:[],today,seller:{country:'NG',minDealValueUsd:0,excludeTerms:[],excludeDomains:[],skills:[],allowFullTime:false}};
 const base={url:'https://acme.example/request',title:'Acme is looking for a freelance email marketing specialist',text:'We are looking for a freelance email marketing specialist. Worldwide. Apply now.',mode:'explicit' as const,contactEmail:'marketing@acme.example',emailPublished:true,researched:true};
 assert.equal(assess({...base,sourceVerification:'unverified'},ctx2).decision.queue,'research');
 assert.equal(assess({...base,sourceVerification:'closed'},ctx2).decision.queue,'rejected');
 assert.ok(['contactable','outreach_ready'].includes(assess({...base,sourceVerification:'open'},ctx2).decision.queue));
 assert.equal(assess({...base,text:'We are looking for a freelance email marketing specialist. Apply now.',sourceVerification:'open'},ctx2).decision.queue,'research');
});

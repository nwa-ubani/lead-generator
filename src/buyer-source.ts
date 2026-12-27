// Evidence gate for original web-discovered buying requests. A successful HTTP
// response or a recent search snippet alone is not proof of an open opportunity.
import type { Env } from './types.ts';
import { classifyResult, judgeAvailability } from './classify.ts';
import type { Mode } from './modes-core.ts';
import { domainOf, plain } from './util.ts';
import { robotsAllows, safePublicHost } from './discovery-core.ts';
import { fetchPage } from './web.ts';
import { matchOffers, type Offer } from './offers-core.ts';
import { inferSegment } from './discovery-core.ts';

export type SourceCheck = { status:'open'|'closed'|'unverified'; reason:string; checkedAt:number; url:string; text?:string };
function make(status:SourceCheck['status'],reason:string,url:string,text?:string):SourceCheck {
  return {status,reason,url,checkedAt:Math.floor(Date.now()/1000),...(text?{text:text.slice(0,2500)}:{})};
}
export function checkBuyerPage(url:string,html:string,offers:Offer[],today:Date,mode:Mode,published=''):SourceCheck {
  const title=plain(html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1]||'');
  const main=html.match(/<(?:article|main)\b[^>]*>([\s\S]*?)<\/(?:article|main)>/i)?.[1] ?? html;
  const body=plain(main.replace(/<(?:nav|footer|header|aside)\b[^>]*>[\s\S]*?<\/(?:nav|footer|header|aside)>/gi,' '));
  const text=(title+'. '+body).slice(0,18000);
  const availability=judgeAvailability(text,published,today,true);
  if (availability.status==='closed') return make('closed',availability.basis,url,text);
  // Do not turn a login page, a directory or a generic careers page into an open buyer.
  const related=!offers.length || matchOffers(text,offers,inferSegment(text)).length>0;
  const c=classifyResult({url,title,text:body,mode},{competitors:[],hasOfferMatch:related,mode});
  if (!related || !['explicit_request','paid_freelance','procurement','agency_partnership'].includes(c.cls) || !c.signals.request) return make('unverified','Source did not contain a matching, readable buyer request. Verify manually.',url);
  if (availability.status!=='open') return make('unverified','Buyer request found, but current availability is not explicit. Verify manually.',url,text);
  return make('open','Original source contains a matching buyer request and explicit open notice or future deadline.',url,text);
}

export async function verifyBuyerSource(env:Env,url:string,offers:Offer[],today:Date,mode:Mode,published=''):Promise<SourceCheck> {
  let u:URL;
  try {u=new URL(url);} catch{return make('unverified','Invalid source URL.',url);}
  if(u.protocol!=='https:'||!safePublicHost(u.hostname)||u.username||u.password||u.port) return make('unverified','Source URL is not an approved public HTTPS address.',url);
  const robots=await fetchPage(env,`https://${u.hostname}/robots.txt`,50000);
  if(!robots || (!robots.ok && robots.status!==404 && robots.status!==410)) return make('unverified','Robots policy was unavailable; original source requires manual verification.',url);
  if(robots.ok&&!robotsAllows(robots.text,u.pathname)) return make('unverified','Source robots policy disallows automated access; verify manually.',url);
  const page=await fetchPage(env,url,160000);
  if(page?.status===404||page?.status===410) return make('closed',`Original source returned HTTP ${page.status}.`,url);
  if(!page?.ok) return make('unverified','Original source could not be read; verify manually.',url);
  // Test adapter may return a blank/loopback response URL; production must remain on the source host.
  if(env.TEST_SITE_BASE===undefined && domainOf(page.finalUrl)!==domainOf(url)) return make('unverified','Source redirected outside its original domain; verify manually.',url);
  return checkBuyerPage(url,page.text,offers,today,mode,published);
}
export function sourceCheckFresh(check:SourceCheck|undefined,now:number):boolean {
  return !!check && check.status==='open' && check.checkedAt>0 && check.checkedAt<=now && now-check.checkedAt<=7*86400;
}

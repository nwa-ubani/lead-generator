// Owner-reviewed, no-credit source radar. Deliberately isolated from prospect and
// sending queues; importing a public request does not certify it or authorize contact.
import { type Env, HttpError } from './types.ts';
import { isStaging } from './staging.ts';
import { validEmail, normEmail, now } from './util.ts';
import { safePublicHost } from './discovery-core.ts';
import { businessMailDomain } from './contact-integrity.ts';
const PREFIX = 'source_intake:v1:';
const TYPES = ['procurement','buyer_request','agency_contract','staff_job','other','problem_signal','warm_conversation'] as const;
const FIT = ['confirmed','partial','none','unknown'] as const;
const ELIGIBILITY = ['confirmed','excluded','unknown'] as const;
const ROUTE = ['published_email','public_form','published_dm','paid_marketplace','none'] as const;
const SOURCE = ['original','authorized_repost','aggregator','unknown'] as const;
type Row = {
  url:string; reference:string; buyer:string; title:string; type:typeof TYPES[number];
  source:typeof SOURCE[number]; checkedOn:string; publishedOn?:string; deadline:string; availability:'open'|'closed'|'unknown';
  evidence:string; offer:string; fit:typeof FIT[number]; fitNotes:string;
  eligibility:typeof ELIGIBILITY[number]; eligibilityNotes:string; route:typeof ROUTE[number];
  contact:string; contactEvidence:string; budget:string; sourceFamily:string; notes:string;
};
const day = (time:number) => new Date(time*1000).toISOString().slice(0,10);
const trimmed = (x:unknown,n:number) => typeof x==='string'?x.trim().slice(0,n):'';
const choose = <T extends string>(x:unknown,opts:readonly T[],fallback:T,label:string):T=>{
  if(x===undefined||x===null||x==='')return fallback;
  if(!opts.includes(x as T))throw new HttpError(400,'Invalid '+label+'. Use '+opts.join(', ')+'.');
  return x as T;
};
function dateField(x:unknown,label:string,optional=false):string {
  const d=trimmed(x,10); if(!d && optional)return '';
  if(!/^20\d{2}-\d{2}-\d{2}$/.test(d)||!Number.isFinite(Date.parse(d))||new Date(d).toISOString().slice(0,10)!==d)throw new HttpError(400,'Invalid '+label+' (YYYY-MM-DD required).');
  return d;
}
export function canonicalSource(input:unknown):string {
  let u:URL;try{u=new URL(trimmed(input,2000))}catch{throw new HttpError(400,'A public HTTPS source URL is required.')}
  if(u.protocol!=='https:'||u.username||u.password||u.port||!safePublicHost(u.hostname))throw new HttpError(400,'A public HTTPS source URL is required.');
  u.hash='';for(const k of [...u.searchParams.keys()])if(/^(utm_|fbclid|gclid|ref$)/i.test(k))u.searchParams.delete(k);
  u.searchParams.sort();return u.href.replace(/\/$/,'');
}
export function normalizeSource(x:any, t:number):Row {
  if(!x||typeof x!=='object'||Array.isArray(x))throw new HttpError(400,'Each source must be an object.');
  const url=canonicalSource(x.url), buyer=trimmed(x.buyer,180), title=trimmed(x.title,220), reference=trimmed(x.reference,100)||title;
  const checkedOn=dateField(x.checkedOn,'review date'), deadline=dateField(x.deadline,'deadline',true), publishedOn=dateField(x.publishedOn,'publication date',true);
  if(publishedOn&&publishedOn>checkedOn)throw new HttpError(400,'Publication date cannot follow review date.');
  if(checkedOn>day(t))throw new HttpError(400,'Review date cannot be in the future.');
  const evidence=trimmed(x.evidence,700);
  if(!buyer||!title||!evidence)throw new HttpError(400,'Buyer, title and source evidence are required.');
  const route=choose(x.route,ROUTE,'none','response route'), contact=trimmed(x.contact,1000), contactEvidence=trimmed(x.contactEvidence,400);
  if(route==='published_email'&&(!validEmail(contact)||!contactEvidence))throw new HttpError(400,'Published email requires an address and evidence from the source.');
  if(['public_form','published_dm'].includes(route)&&(!contactEvidence||!contact))throw new HttpError(400,'Public form or invited DM requires a link and evidence.');
  if(['public_form','published_dm'].includes(route))canonicalSource(contact);
  const fit=choose(x.fit,FIT,'unknown','scope fit'), eligibility=choose(x.eligibility,ELIGIBILITY,'unknown','eligibility');
  const offer=trimmed(x.offer,180), fitNotes=trimmed(x.fitNotes,600), eligibilityNotes=trimmed(x.eligibilityNotes,600);
  if(fit==='confirmed'&&(!offer||!fitNotes))throw new HttpError(400,'Confirmed scope fit requires an offer and evidence.');
  if(eligibility==='confirmed'&&!eligibilityNotes)throw new HttpError(400,'Confirmed eligibility requires evidence.');
  return {url,reference,buyer,title,type:choose(x.type,TYPES,'other','request type'),source:choose(x.source,SOURCE,'unknown','source type'),checkedOn,publishedOn,deadline,availability:choose(x.availability,['open','closed','unknown'] as const,'unknown','availability'),evidence,offer,fit,fitNotes,eligibility,eligibilityNotes,route,contact:route==='published_email'?normEmail(contact):contact,contactEvidence,budget:trimmed(x.budget,100),sourceFamily:trimmed(x.sourceFamily,100)||new URL(url).hostname,notes:trimmed(x.notes,700)};
}
export function evaluateSource(r:Row,t:number,blocked=false) {
  const today=day(t), age=(Date.parse(today)-Date.parse(r.checkedOn))/86400000;
  const closed=r.availability==='closed'||(!!r.deadline&&r.deadline<today);
  const fresh=age>=0&&age<=7;
  const sourceVerified=r.source==='original'||r.source==='authorized_repost';
  // No-deadline posts can be current only when a reviewer verified a first-hand
  // dated commercial request within seven days. Procurement still needs a deadline.
  const pubAge=r.publishedOn?(Date.parse(today)-Date.parse(r.publishedOn))/86400000:Infinity;
  const datedDirect=!r.deadline&&r.source==='original'&&['buyer_request','agency_contract'].includes(r.type)&&pubAge>=0&&pubAge<=7;
  const open=!closed&&fresh&&sourceVerified&&r.availability==='open'&&((!!r.deadline&&r.deadline>today)||datedDirect);
  const buyerRequest=['procurement','buyer_request','agency_contract'].includes(r.type);
  const reachable=['published_email','public_form','published_dm'].includes(r.route)&&!!r.contactEvidence&&!!r.contact;
  // Pain and prior conversations are separate review-only lanes; they can never
  // pass the explicit-request gate, even if all other fields are confirmed.
  const isSignal=r.type==='problem_signal', isWarm=r.type==='warm_conversation';
  if(isSignal||isWarm){
    const current=age>=0&&age<=30;
    const recentSignal=pubAge>=0&&pubAge<=30;
    let status=isWarm?'warm_review':'problem_review';
    let reason=isWarm?'Existing conversation; verify latest response and interest before any proposed next step.':'Observed business problem; buying intent and budget are not established.';
    if(closed||r.fit==='none'||r.eligibility==='excluded'){status='rejected';reason='Resolved, closed or clearly outside scope.';}
    else if(blocked){status='blocked';reason='Existing contact or suppression found; reconcile before any action.';}
    else if(!current||(!isWarm&&(!recentSignal||r.source!=='original'))){status='research';reason='Recheck firsthand evidence and date; problem or interest may have changed.';}
    return {status,reason,open:false,reachable:false,fresh:current,sourceVerified,blocked};
  }
  let status='research', reason='Review source, scope, eligibility and access.';
  if(closed){status='rejected';reason='Closed or deadline passed.';}
  else if(!buyerRequest){status='rejected';reason='Not an explicit commercial buyer request.';}
  else if(r.fit==='none'||r.eligibility==='excluded'){status='rejected';reason='Scope or eligibility fails.';}
  else if(blocked){status='blocked';reason='Existing contact or suppression found; do not duplicate.';}
  else if(!fresh){reason='Review is more than seven days old; recheck original.';}
  else if(!open){reason='Current open status or original evidence is unconfirmed.';}
  else if(r.fit!=='confirmed'||r.eligibility!=='confirmed'){reason='Open request; scope or eligibility still needs confirmation.';}
  else if(!reachable){reason='Open matching request; no permitted public response route.';}
  else{status='review_ready';reason='Owner-reviewed evidence supports manual evaluation. No outreach authorized.';}
  return {status,reason,open,reachable,fresh,sourceVerified,blocked};
}
function guard(env:Env){if(!isStaging(env))throw new HttpError(404,'Not found');}
async function keyFor(r:Row){
  const bytes=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(r.url+'|'+r.reference.trim().toLowerCase()));
  return PREFIX+Array.from(new Uint8Array(bytes),b=>b.toString(16).padStart(2,'0')).join('');
}
export async function importSources(env:Env,rows:unknown){
  guard(env);if(!Array.isArray(rows)||!rows.length||rows.length>30)throw new HttpError(400,'Import 1–30 source records at a time.');
  const t=now(), records=rows.map(r=>normalizeSource(r,t));
  const keys=await Promise.all(records.map(keyFor));
  const count=(await env.DB.prepare("SELECT count(*) n FROM sync_state WHERE k LIKE 'source_intake:v1:%'").first<any>())?.n||0;
  const uniqueKeys=[...new Set(keys)];
  const existing=(await env.DB.prepare('SELECT count(*) n FROM sync_state WHERE k IN ('+uniqueKeys.map(()=>'?').join(',')+')').bind(...uniqueKeys).first<any>())?.n||0;
  if(count+uniqueKeys.length-existing>300)throw new HttpError(400,'Source radar holds at most 300 records in this pilot.');
  await env.DB.batch(records.map((r,i)=>env.DB.prepare('INSERT INTO sync_state(k,v,updated_at) VALUES(?,?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v,updated_at=excluded.updated_at').bind(keys[i],JSON.stringify(r),t)));
  return {ok:true,imported:new Set(keys).size,creditsUsed:0};
}
function buyerKey(s:unknown){return String(s||'').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu,' ').trim();}
export async function listSources(env:Env){
  guard(env);const t=now();
  const items=(await env.DB.prepare("SELECT k,v,updated_at FROM sync_state WHERE k LIKE 'source_intake:v1:%' ORDER BY updated_at DESC LIMIT 300").all<any>()).results;
  const [sup,mail,msg,prospects,workspace]=await env.DB.batch([
    env.DB.prepare('SELECT value FROM suppressions'),
    env.DB.prepare("SELECT to_addr FROM mail_events WHERE folder='sent'"),
    env.DB.prepare("SELECT to_email FROM messages WHERE status IN ('sent','sending','uncertain','scheduled','pending_approval')"),
    env.DB.prepare("SELECT company,contact_email,source_url FROM prospects"),
    env.DB.prepare('SELECT data FROM workspace WHERE id=1')
  ]);
  let legacy:any[]=[];
  try{const data=JSON.parse((workspace.results[0] as any)?.data||'{}');legacy=Array.isArray(data.leads)?data.leads:[];}catch{/* no usable legacy rows */}
  const previous=[...prospects.results,...legacy.filter(x=>x&&typeof x==='object').map(x=>({company:x.name,contact_email:x.email,source_url:x.source}))] as any[];
  const addresses=new Set([...sup.results.map((x:any)=>String(x.value).toLowerCase()),...mail.results.map((x:any)=>normEmail(x.to_addr)),...msg.results.map((x:any)=>normEmail(x.to_email)),...previous.map((x:any)=>normEmail(x.contact_email))]);
  const previousDomains=new Set([...mail.results.map((x:any)=>businessMailDomain(x.to_addr)),...msg.results.map((x:any)=>businessMailDomain(x.to_email)),...previous.map((x:any)=>businessMailDomain(x.contact_email))].filter(Boolean));
  const previousBuyers=new Set(previous.map((x:any)=>buyerKey(x.company)).filter(Boolean));
  const urls=new Set(previous.map((x:any)=>{try{return canonicalSource(x.source_url)}catch{return ''}}));
  const records=items.map((x:any)=>{const r=JSON.parse(x.v) as Row;const e=normEmail(r.contact), domain=e.split('@')[1];const blocked=urls.has(r.url)||previousBuyers.has(buyerKey(r.buyer))||(r.route==='published_email'&&(addresses.has(e)||addresses.has('@'+domain)||previousDomains.has(businessMailDomain(e))));
    return {...r,id:x.k.slice(PREFIX.length),updatedAt:x.updated_at,...evaluateSource(r,t,blocked)};});
  const stats={reviewed:records.length,problemSignals:records.filter(x=>x.status==='problem_review').length,warmConversations:records.filter(x=>x.status==='warm_review').length,uniqueBuyers:new Set(records.map(x=>x.buyer.toLowerCase())).size,open:records.filter(x=>x.open).length,reachable:records.filter(x=>x.open&&x.reachable).length,reviewReady:records.filter(x=>x.status==='review_ready').length,potential:records.filter(x=>x.open&&x.reachable&&x.status==='research').length,rejected:records.filter(x=>x.status==='rejected').length,blocked:records.filter(x=>x.status==='blocked').length,creditsUsed:0};
  const bySource=Object.entries(records.reduce<Record<string,{reviewed:number,open:number,reviewReady:number}>>((a,r)=>{const c=a[r.sourceFamily]??={reviewed:0,open:0,reviewReady:0};c.reviewed++;if(r.open)c.open++;if(r.status==='review_ready')c.reviewReady++;return a;},{})).map(([name,v])=>({name,...v}));
  return {records,stats,bySource};
}

/** Automatic, credit-free handover: canonical reviewed evidence is projected into a
 * distinct pre-contact sales lane. No copies to messaging prospects or the legacy
 * deal workspace; no mail, lookup, price, agreement or conversion is implied.
 * Recompute from current evidence/active offers/suppression on every read. */
export async function listSourcePipeline(env:Env) {
  guard(env);
  const {records}=await listSources(env);
  const offers=(await env.DB.prepare("SELECT id,name FROM offers WHERE status='active'").all<{id:number;name:string}>()).results;
  const offered=new Map(offers.map(o=>[o.name.trim().toLowerCase(),o]));
  // Prefer confirmed procurement deadlines sooner, then stable source identity;
  // choose only one review-ready opportunity per buyer, business mailbox/domain,
  // or canonical source. Alternative lots remain visible in Source radar.
  const candidates=records.filter(x=>x.status==='review_ready').sort((a,b)=>(a.deadline||'9999').localeCompare(b.deadline||'9999')||b.checkedOn.localeCompare(a.checkedOn)||a.id.localeCompare(b.id));
  const seen=new Set<string>(), ready=[], held=[];
  for(const row of candidates){
    const offer=offered.get(row.offer.trim().toLowerCase());
    if(!offer){held.push({id:row.id,buyer:row.buyer,title:row.title,reason:'Select one matching active offer (exact name) before handover.',url:row.url});continue;}
    const e=row.route==='published_email'?normEmail(row.contact):'';
    const domain=businessMailDomain(e);
    const keys=['buyer:'+buyerKey(row.buyer),'source:'+row.url,...(e?['email:'+e]:[]),...(domain?['domain:'+domain]:[]),...(!e&&row.contact?['route:'+canonicalSource(row.contact)]:[])];
    if(keys.some(k=>seen.has(k))){held.push({id:row.id,buyer:row.buyer,title:row.title,reason:'Another qualifying request for this buyer or response route is already in the handover lane. Review alternatives in Source radar.',url:row.url});continue;}
    keys.forEach(k=>seen.add(k));
    ready.push({...row,offerId:offer.id,stage:'qualified_review',next:row.type==='procurement'?'Review the original submission instructions, required samples and scope. Prepare the required proposal only; do not send a generic pitch.':'Review the original request and prior contact history, prepare a tailored response for approval.',brief:{buyer:row.buyer,request:row.title,source:row.url,scope:row.fitNotes,eligibility:row.eligibilityNotes,budget:row.budget||'Not published',deadline:row.deadline||'Not stated; recheck before contact',responseRoute:row.route,contact:row.contact,evidence:row.evidence,notes:row.notes}});
  }
  const reviewOnly=records.filter(x=>['problem_signal','warm_conversation'].includes(x.type));
  const byLane=(type:Row['type'])=>{
    const seen=new Set<string>();
    return reviewOnly.filter(x=>x.type===type).sort((a,b)=>b.checkedOn.localeCompare(a.checkedOn)||a.id.localeCompare(b.id)).filter(x=>{
      const k=buyerKey(x.buyer);if(seen.has(k))return false;seen.add(k);return true;
    });
  };
  const problems=byLane('problem_signal'), warm=byLane('warm_conversation');
  return {ready,held,problems,warm,stats:{reviewed:records.filter(x=>!['problem_signal','warm_conversation'].includes(x.type)).length,ready:ready.length,held:held.length,problems:problems.length,warm:warm.length,creditsUsed:0}};
}

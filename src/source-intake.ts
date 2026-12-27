// Owner-reviewed, no-credit source radar. Deliberately isolated from prospect and
// sending queues; importing a public request does not certify it or authorize contact.
import { type Env, HttpError } from './types.ts';
import { isStaging } from './staging.ts';
import { validEmail, normEmail, now } from './util.ts';
import { safePublicHost } from './discovery-core.ts';
const PREFIX = 'source_intake:v1:';
const TYPES = ['procurement','buyer_request','agency_contract','staff_job','other'] as const;
const FIT = ['confirmed','partial','none','unknown'] as const;
const ELIGIBILITY = ['confirmed','excluded','unknown'] as const;
const ROUTE = ['published_email','public_form','paid_marketplace','none'] as const;
const SOURCE = ['original','authorized_repost','aggregator','unknown'] as const;
type Row = {
  url:string; reference:string; buyer:string; title:string; type:typeof TYPES[number];
  source:typeof SOURCE[number]; checkedOn:string; deadline:string; availability:'open'|'closed'|'unknown';
  evidence:string; offer:string; fit:typeof FIT[number]; fitNotes:string;
  eligibility:typeof ELIGIBILITY[number]; eligibilityNotes:string; route:typeof ROUTE[number];
  contact:string; contactEvidence:string; budget:string; sourceFamily:string; notes:string;
};
const day = (time:number) => new Date(time*1000).toISOString().slice(0,10);
const trimmed = (x:unknown,n:number) => typeof x==='string'?x.trim().slice(0,n):'';
const choose = <T extends string>(x:unknown,opts:readonly T[],fallback:T):T=>opts.includes(x as T)?x as T:fallback;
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
  const checkedOn=dateField(x.checkedOn,'review date'), deadline=dateField(x.deadline,'deadline',true);
  if(checkedOn>day(t))throw new HttpError(400,'Review date cannot be in the future.');
  const evidence=trimmed(x.evidence,700);
  if(!buyer||!title||!evidence)throw new HttpError(400,'Buyer, title and source evidence are required.');
  const route=choose(x.route,ROUTE,'none'), contact=trimmed(x.contact,1000), contactEvidence=trimmed(x.contactEvidence,400);
  if(route==='published_email'&&(!validEmail(contact)||!contactEvidence))throw new HttpError(400,'Published email requires an address and evidence from the source.');
  if(route==='public_form'&&(!contactEvidence||!contact))throw new HttpError(400,'Public form requires a link and evidence.');
  if(route==='public_form')canonicalSource(contact);
  const fit=choose(x.fit,FIT,'unknown'), eligibility=choose(x.eligibility,ELIGIBILITY,'unknown');
  const offer=trimmed(x.offer,180), fitNotes=trimmed(x.fitNotes,600), eligibilityNotes=trimmed(x.eligibilityNotes,600);
  if(fit==='confirmed'&&(!offer||!fitNotes))throw new HttpError(400,'Confirmed scope fit requires an offer and evidence.');
  if(eligibility==='confirmed'&&!eligibilityNotes)throw new HttpError(400,'Confirmed eligibility requires evidence.');
  return {url,reference,buyer,title,type:choose(x.type,TYPES,'other'),source:choose(x.source,SOURCE,'unknown'),checkedOn,deadline,availability:choose(x.availability,['open','closed','unknown'] as const,'unknown'),evidence,offer,fit,fitNotes,eligibility,eligibilityNotes,route,contact:route==='published_email'?normEmail(contact):contact,contactEvidence,budget:trimmed(x.budget,100),sourceFamily:trimmed(x.sourceFamily,100)||new URL(url).hostname,notes:trimmed(x.notes,700)};
}
export function evaluateSource(r:Row,t:number,blocked=false) {
  const today=day(t), age=(Date.parse(today)-Date.parse(r.checkedOn))/86400000;
  const closed=r.availability==='closed'||(!!r.deadline&&r.deadline<today);
  const fresh=age>=0&&age<=7;
  const sourceVerified=r.source==='original'||r.source==='authorized_repost';
  const open=!closed&&fresh&&sourceVerified&&r.availability==='open'&&!!r.deadline&&r.deadline>today;
  const buyerRequest=['procurement','buyer_request','agency_contract'].includes(r.type);
  const reachable=['published_email','public_form'].includes(r.route)&&!!r.contactEvidence&&!!r.contact;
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
  if(count+new Set(keys).size>300)throw new HttpError(400,'Source radar holds at most 300 records in this pilot.');
  await env.DB.batch(records.map((r,i)=>env.DB.prepare('INSERT INTO sync_state(k,v,updated_at) VALUES(?,?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v,updated_at=excluded.updated_at').bind(keys[i],JSON.stringify(r),t)));
  return {ok:true,imported:new Set(keys).size,creditsUsed:0};
}
export async function listSources(env:Env){
  guard(env);const t=now();
  const items=(await env.DB.prepare("SELECT k,v,updated_at FROM sync_state WHERE k LIKE 'source_intake:v1:%' ORDER BY updated_at DESC LIMIT 300").all<any>()).results;
  const [sup,mail,msg,prospects]=await env.DB.batch([
    env.DB.prepare('SELECT value FROM suppressions'),
    env.DB.prepare("SELECT to_addr FROM mail_events WHERE folder='sent'"),
    env.DB.prepare("SELECT to_email FROM messages WHERE status IN ('sent','sending','uncertain','scheduled','pending_approval')"),
    env.DB.prepare("SELECT contact_email,source_url FROM prospects WHERE contact_email<>'' OR source_url<>''")
  ]);
  const addresses=new Set([...sup.results.map((x:any)=>String(x.value).toLowerCase()),...mail.results.map((x:any)=>normEmail(x.to_addr)),...msg.results.map((x:any)=>normEmail(x.to_email)),...prospects.results.map((x:any)=>normEmail(x.contact_email))]);
  const urls=new Set(prospects.results.map((x:any)=>{try{return canonicalSource(x.source_url)}catch{return ''}}));
  const records=items.map((x:any)=>{const r=JSON.parse(x.v) as Row;const e=normEmail(r.contact), domain=e.split('@')[1];const blocked=urls.has(r.url)||(r.route==='published_email'&&(addresses.has(e)||addresses.has('@'+domain)));
    return {...r,id:x.k.slice(PREFIX.length),updatedAt:x.updated_at,...evaluateSource(r,t,blocked)};});
  const stats={reviewed:records.length,uniqueBuyers:new Set(records.map(x=>x.buyer.toLowerCase())).size,open:records.filter(x=>x.open).length,reachable:records.filter(x=>x.open&&x.reachable).length,reviewReady:records.filter(x=>x.status==='review_ready').length,potential:records.filter(x=>x.open&&x.reachable&&x.status==='research').length,rejected:records.filter(x=>x.status==='rejected').length,blocked:records.filter(x=>x.status==='blocked').length,creditsUsed:0};
  const bySource=Object.entries(records.reduce<Record<string,{reviewed:number,open:number,reviewReady:number}>>((a,r)=>{const c=a[r.sourceFamily]??={reviewed:0,open:0,reviewReady:0};c.reviewed++;if(r.open)c.open++;if(r.status==='review_ready')c.reviewReady++;return a;},{})).map(([name,v])=>({name,...v}));
  return {records,stats,bySource};
}

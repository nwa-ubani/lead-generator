// The AI Office receives a read-only, deliberately minimal projection of already-qualified public buyer records.
// This exposes neither contact details, notes, inbox data, credentials, nor a write capability.
import type {Env} from './types.ts';
import {isStaging} from './staging.ts';
import {constantTimeEqual} from './crypto.ts';
import {json} from './util.ts';
import {listSourcePipeline} from './source-intake.ts';
const redact=(s:string)=>s.replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi,'[contact omitted]').replace(/(?:\+\d{1,3}[ -]?)?(?:\d[ ().-]?){9,}\d/g,'[number omitted]');
export async function officeBuyerFeed(req:Request,env:Env):Promise<Response>{
 if(!isStaging(env))return json({error:'Not found'},404);
 const key=env.OFFICE_BUYER_FEED_KEY;
 if(!key||!/^[a-f0-9]{64}$/.test(key)||!constantTimeEqual(req.headers.get('Authorization')||'','Bearer '+key))return json({error:'Scoped buyer feed authentication required'},401);
 if(req.method!=='GET')return json({error:'Read only'},405,{Allow:'GET'});
 const p=await listSourcePipeline(env);
 const opportunities=p.ready.slice(0,25).map(r=>{
   let u=new URL(r.url);u.hash='';u.search='';
   return {id:r.id,buyer:redact(r.buyer),title:redact(r.title),sourceUrl:u.href,offer:redact(r.offer),checkedOn:r.checkedOn,deadline:r.deadline||null,publishedOn:r.publishedOn||null,requestType:r.type,routeType:r.route,status:'qualified_review' as const};
 });
 return json({schema:'gmnc-office-feed-v1',source:'GetMyNextCustomer staging',asOf:new Date().toISOString(),stats:{reviewed:p.stats.reviewed,qualified:p.stats.ready,held:p.stats.held},opportunities,notice:'Public buyer request metadata only. No recipient/contact data. Qualification is not permission to contact. Recheck the original source before any external action.'});
}

// Isolated real Worker request handlers + real SQLite, with mocked provider fetch only.
// Runs without binding an HTTP port or accessing any live providers. Existing Wrangler suite remains separate.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import worker from '../../src/index.ts';
import { type Env } from '../../src/types.ts';

class LocalD1 {
  sqlite = new DatabaseSync(':memory:');
  constructor() { for (const f of readdirSync('migrations').filter(f=>f.endsWith('.sql')).sort()) this.sqlite.exec(readFileSync('migrations/'+f,'utf8')); }
  prepare(sql:string) { return new Stmt(this.sqlite,sql); }
  async batch(stmts:Stmt[]) {
    this.sqlite.exec('BEGIN');
    try { const results=[]; for (const s of stmts) results.push(await s.run()); this.sqlite.exec('COMMIT'); return results; }
    catch(e) { this.sqlite.exec('ROLLBACK'); throw e; }
  }
}
class Stmt {
  constructor(private db:DatabaseSync, private sql:string, private args:SQLInputValue[] = []) {}
  bind(...args:SQLInputValue[]) {return new Stmt(this.db,this.sql,args);}
  async first<T=any>() { return (this.db.prepare(this.sql).get(...this.args) ?? null) as T; }
  async all<T=any>() {return {success:true,results:this.db.prepare(this.sql).all(...this.args) as T[]}; }
  async run() {
    const st=this.db.prepare(this.sql);
    if (/^\s*SELECT\b/i.test(this.sql)) return this.all();
    const r=st.run(...this.args);return {success:true,results:[],meta:{changes:Number(r.changes),last_row_id:Number(r.lastInsertRowid)}};
  }
}
type Mail = {messageId:string;fromAddress:string;toAddress:string;subject:string;summary:string;receivedTime:string;threadId:string};
const addr='hello@grownownow.com';
test('Phase 1 actual Worker API: publish evidence, sync deep history, exact replies, dedupe and approved send',async()=>{
  const db=new LocalD1(), env={DB:db as unknown as D1Database, MASTER_KEY:Buffer.alloc(32,7).toString('base64'), SETUP_TOKEN:'test-only-setup-token-12345', JOB_SECRET:'test-only-job-secret-12345', ALLOW_INSECURE_PROVIDER_URLS:'1', TEST_IGNORE_SEND_WINDOW:'1', TAVILY_BASE_URL_OVERRIDE:'http://127.0.0.1:9202/search', TEST_SITE_BASE:'http://127.0.0.1:9203', PILOT_MAX_INITIAL_PER_DAY:'5', TAVILY_DAILY_HARD_CAP:'20'} as Env;
  let seq=1000, inbox:Mail[]=[], sent:Mail[]=[], sendCalls=0, malformed=false, drop=false;
  const item=(fromAddress:string,toAddress:string,subject:string,summary:string,ago=0,threadId=''):Mail=>({messageId:String(seq++),fromAddress,toAddress,subject,summary,receivedTime:String(Date.now()-ago*1000),threadId:threadId||'t'+seq});
  const addIn=(from:string,sub:string,summary:string,ago=0,thread='')=>{inbox.push(item(from,addr,sub,summary,ago,thread));inbox.sort((a,b)=>+b.receivedTime-+a.receivedTime);};
  const addSent=(to:string,sub:string,ago=0,summary='Earlier correspondence')=>{sent.push(item(addr,to,sub,summary,ago));sent.sort((a,b)=>+b.receivedTime-+a.receivedTime);};
  const oldFetch=globalThis.fetch;
  globalThis.fetch=async(input,init)=>{
    const url=new URL(String(input));
    if (url.host==='127.0.0.1:9202') {
      const date=new Date(Date.now()-86400000).toISOString();
      const payload=JSON.parse(String(init?.body)); assert.equal(payload.search_depth,'basic'); assert.ok(payload.time_range);
      return Response.json({results:[
        {title:'Lifecycle email copywriter at Solombo',url:'https://wethefreelancers.com/opportunities/solombo-lifecycle-email-copywriter',content:'Solombo is looking for a paid freelance email marketing consultant for lifecycle emails. Worldwide applicants welcome. Budget $3000. Apply now.',published_date:date},
        {title:'Same listing',url:'https://wethefreelancers.com/opportunities/solombo-lifecycle-email-copywriter?utm_source=search',content:'Duplicate',published_date:date},
        {title:'Hire an email marketer',url:'https://www.upwork.com/jobs/hire-email-marketer',content:'Freelance email marketing',published_date:date},
        {title:'Our own website',url:'https://grownownow.com/retention',content:'Lifecycle services',published_date:date}
      ]});
    }
    if (url.host==='127.0.0.1:9203') {
      const path=url.pathname;
      if(path.endsWith('/robots.txt')) return new Response('User-agent: *\nAllow: /',{headers:{'Content-Type':'text/plain'}});
      if(path==='/acme.example/')return new Response('<a href="/enquiries/business">Contact our team</a><script>var hidden="growth@acme.example"</script>',{headers:{'Content-Type':'text/html'}});
      if(path==='/acme.example/enquiries/business')return new Response('<a href="mailto:marketing@acme.example">Marketing enquiries</a>',{headers:{'Content-Type':'text/html'}});
      if(path==='/wethefreelancers.com/opportunities/solombo-lifecycle-email-copywriter')return new Response('<main>Solombo is looking for a paid freelance email marketing consultant for lifecycle emails. Worldwide applicants welcome. Budget $3000. Apply now.</main>',{headers:{'Content-Type':'text/html'}});
      if(path==='/acme.example/rfp')return new Response('We are looking for a freelance email marketing consultant. Budget $3000. Apply now.',{headers:{'Content-Type':'text/html'}});
      return new Response('Not found',{status:404});
    }
    const js=(data:any)=>Response.json({status:{code:200},data});
    if(url.pathname==='/oauth/v2/token')return Response.json({access_token:'at-test',refresh_token:'rt-test',expires_in:3600});
    if(url.pathname==='/api/accounts')return js([{accountId:'123',primaryEmailAddress:addr,emailAddress:[{mailId:addr}],aliases:[]}]);
    if(url.pathname.endsWith('/folders'))return js([{folderId:'1',folderName:'Inbox'},{folderId:'2',folderName:'Sent'}]);
    if(url.pathname.endsWith('/messages/view')) {
      if(malformed)return Response.json({status:{code:200},data:null});
      const list=url.searchParams.get('folderId')==='1'?inbox:sent, start=Number(url.searchParams.get('start')||1)-1, limit=Number(url.searchParams.get('limit')||100);
      return js(list.slice(start,start+limit));
    }
    if(url.pathname.includes('/messages') && init?.method==='POST'){
      sendCalls++;
      if(drop)throw new Error('uncertain network result');
      const d=JSON.parse(String(init.body));const m=item(addr,d.toAddress,d.subject,d.content);sent.unshift(m);return js({messageId:m.messageId,threadId:m.threadId});
    }
    throw new Error('Unexpected mock provider URL: '+url.host+url.pathname);
  };
  let cookie='';
  const req=async(method:string,path:string,body?:unknown)=>{
    const res=await worker.fetch(new Request('http://localhost:8787'+path,{method,headers:{'X-GMNC':'1',Cookie:cookie,...(body!==undefined?{'Content-Type':'application/json'}:{})},body:body===undefined?undefined:JSON.stringify(body)}),env);
    if(res.headers.get('Set-Cookie'))cookie=res.headers.get('Set-Cookie')!.split(';')[0];
    return {status:res.status,json:await res.json() as any};
  };
  const ok=async(method:string,path:string,body?:unknown)=>{const res=await req(method,path,body);assert.ok(res.status<300,`${method} ${path}: ${res.status} ${JSON.stringify(res.json)}`);return res.json};
  const getP=async(id:number)=>(await ok('GET','/api/prospects/'+id)).prospect;
  const addP=async(name:string,email='',domain='acme.example')=>(await ok('POST','/api/prospects',{company:name,source_url:`https://${domain}/${name.toLowerCase().replace(/ /g,'-')}`,evidence:'We are looking for a freelance email marketing and SEO consultant. Budget $3000.',contact_email:email,contact_source_url:email?`https://${domain}/contact`:''})).id as number;
  const due=()=>db.sqlite.exec("UPDATE messages SET scheduled_at=CAST(strftime('%s','now') AS INTEGER)-5 WHERE status='scheduled'");
  try {
    assert.equal((await req('GET','/api/dashboard')).status,401);
    await ok('POST','/api/auth/setup',{email:'owner@example.test',password:'password for mock local testing only',setup_token:env.SETUP_TOKEN});
    await ok('POST','/api/auth/login',{email:'owner@example.test',password:'password for mock local testing only'});
    await ok('PUT','/api/settings',{sender_address:addr,zoho_client_id:'test-client-id',zoho_client_secret:'test-client-secret',zoho_accounts_url:'http://127.0.0.1:9201',zoho_mail_url:'http://127.0.0.1:9201'});
    await ok('POST','/api/integrations/zoho/exchange',{code:'test-authorization-code'});
    // Public contact research follows a real link and ignores hidden config addresses.
    const p=await addP('RFP');
    const res=await ok('POST','/api/prospects/'+p+'/research',{});
    assert.equal(res.contact_email,'marketing@acme.example');
    assert.equal((await getP(p)).email_kind,'published');
    assert.match((await getP(p)).contact_source_url,/enquiries\/business/);
    const draft=await ok('POST','/api/prospects/'+p+'/draft',{});
    // Changing recipient invalidates old approval, and metadata is correctly updated.
    await ok('PATCH','/api/prospects/'+p,{contact_email:'jo@acme.example',contact_source_url:'https://acme.example/team'});
    assert.equal((await ok('GET','/api/prospects/'+p)).messages.find((x:any)=>x.id===draft.id).status,'cancelled');
    assert.equal((await getP(p)).contact_route,'published_email');
    // More than fifty messages; prior contact is actually deep in the mailbox.
    for(let i=0;i<125;i++)addSent('other'+i+'@example.test','Prior mail',i+60);
    addSent('jo@acme.example','Earlier CRM pitch',20000);
    const sync=await ok('POST','/api/mail/sync',{});
    assert.equal(sync.sent,126);
    assert.equal((await ok('GET','/api/mail/events')).sync.coverageComplete,true);
    const duplicateDraft=await ok('POST','/api/prospects/'+p+'/draft',{});
    const duplicate=await ok('POST','/api/messages/approve',{ids:[duplicateDraft.id]});
    assert.equal(duplicate.results[0].ok,false);
    assert.match(duplicate.results[0].error,/already been contacted/);
    // Public mailbox domains aren't company identity; distinct Gmail contacts may be reached individually.
    const p2=await addP('Customer two','second@gmail.com','customer-two.example');
    addSent('unrelated@gmail.com','Unrelated',1);
    await ok('POST','/api/mail/sync',{});
    const d2=await ok('POST','/api/prospects/'+p2+'/draft',{});
    const a=await ok('POST','/api/messages/approve',{ids:[d2.id],confirm_sensitive:true});
    assert.equal(a.results[0].ok,true);
    await ok('POST','/api/control/approve-campaign',{confirm:'APPROVE FIRST CAMPAIGN'});
    due(); await ok('POST','/api/control/run-now',{});
    assert.equal(sendCalls,1);
    assert.equal((await getP(p2)).status,'contacted');
    // A provider may group a new participant into a sent thread. Never assign by thread alone.
    const knownThread=sent.find(m=>m.toAddress==='second@gmail.com')!.threadId;
    addIn('unrelated-participant@example.test','Re: CRM','Not the original buyer',0,knownThread);
    await ok('POST','/api/mail/sync',{});
    const unrelated=(db.sqlite.prepare("SELECT prospect_id FROM mail_events WHERE from_addr=? AND folder='inbox'").get('unrelated-participant@example.test') as any);
    assert.equal(unrelated.prospect_id,0);
    assert.equal((await getP(p2)).status,'contacted');

    await ok('POST','/api/control/run-now',{});assert.equal(sendCalls,1);
    // Unrelated company employee should not be attached to someone else's lead.
    const p3=await addP('Third','maya@third.example','third.example');
    addIn('billing@third.example','Invoice','A billing notice');
    await ok('POST','/api/mail/sync',{});
    assert.equal((await getP(p3)).status,'qualified');
    // Exact reply below latest fifty still stops follow-up.
    db.sqlite.exec(`UPDATE messages SET sent_at=CAST(strftime('%s','now') AS INTEGER)-432000 WHERE prospect_id=${p2}`);
    await ok('POST','/api/control/run-now',{});
    addIn('second@gmail.com','Re: CRM','Thanks, interested',5);
    for(let i=0;i<80;i++)addIn('notice'+i+'@example.test','Notice','Unrelated',0);
    await ok('POST','/api/mail/sync',{});
    assert.equal((await getP(p2)).status,'replied');
    assert.equal((await ok('GET','/api/prospects/'+p2)).messages.filter((x:any)=>x.kind==='followup').every((x:any)=>x.status==='cancelled'),true);
    // Malformed provider data must fail closed, including initial sends.
    const d3=await ok('POST','/api/prospects/'+p3+'/draft',{});
    assert.equal((await ok('POST','/api/messages/approve',{ids:[d3.id],confirm_sensitive:true})).results[0].ok,true);
    due(); malformed=true;
    const blocked=await ok('POST','/api/control/run-now',{});
    assert.ok(blocked.report.syncError);assert.equal(sendCalls,1);
    assert.equal((await ok('GET','/api/mail/events')).sync.coverageComplete,false);
    malformed=false;
    // Test uncertain send: different subject to same recipient cannot prove delivery.
    const p4=await addP('Fourth','sam@fourth.example','fourth.example');
    const d4=await ok('POST','/api/prospects/'+p4+'/draft',{});
    assert.equal((await ok('POST','/api/messages/approve',{ids:[d4.id],confirm_sensitive:true})).results[0].ok,true);
    due();drop=true;await ok('POST','/api/control/run-now',{});drop=false;
    assert.equal((await ok('GET','/api/prospects/'+p4)).messages.find((x:any)=>x.id===d4.id).status,'uncertain');
    addSent('sam@fourth.example','Different subject');
    await ok('POST','/api/mail/sync',{});
    assert.equal((await ok('GET','/api/prospects/'+p4)).messages.find((x:any)=>x.id===d4.id).status,'uncertain');
    addSent('sam@fourth.example',d4.subject,0,d4.body);
    await ok('POST','/api/mail/sync',{});
    assert.equal((await ok('GET','/api/prospects/'+p4)).messages.find((x:any)=>x.id===d4.id).status,'sent');
    // Force a legacy baseline with both folders larger than one sync page budget.
    db.sqlite.exec("DELETE FROM sync_state WHERE k LIKE 'phase1_%' OR k='last_ok'");
    for(let i=0;i<550;i++)addIn('filler'+i+'@example.test','Historical notice','Unrelated',20000+i);
    for(let i=0;i<600;i++)addSent('historical'+i+'@example.test','Historical correspondence',30000+i);
    const first=await req('POST','/api/mail/sync',{});
    assert.equal(first.status,409);assert.match(first.json.error,/backfill in progress/);
    assert.equal((await ok('GET','/api/mail/events')).sync.coverageComplete,false);
    let done=false;
    for(let i=0;i<6;i++){const r=await req('POST','/api/mail/sync',{});if(r.status===200){done=true;break;}assert.equal(r.status,409);}
    assert.ok(done,'both folders finish incremental backfill');
    assert.equal((await ok('GET','/api/mail/events')).sync.coverageComplete,true);
    const history=db.sqlite.prepare("SELECT count(*) n FROM mail_events WHERE folder='sent'").get();
    assert.ok(Number(history?.n)>=726);
    // Discovery captures the reason for rejected results and counts repeated URLs once.
    await ok('PUT','/api/settings',{tavily_api_key:'mock-tavily-key',discovery_credit_budget:'2'});
    // A URL first logged as a source and later recognized as a prospect must be linked to the prospect.
    db.sqlite.prepare("INSERT INTO raw_results(run_id,url,decision,created_at) VALUES(0,?,'source',1)").run('https://wethefreelancers.com/opportunities/solombo-lifecycle-email-copywriter');
    const disc=await ok('POST','/api/discovery/run',{});
    assert.ok(disc.resultsSeen>=4);
    const raws=await ok('GET','/api/qualification/raw');
    assert.ok(raws.results.some((x:any)=>x.url.includes('upwork.com')&&x.decision==='rejected'));
    assert.ok(raws.results.some((x:any)=>x.url.includes('grownownow.com')&&x.decision==='rejected'));
    assert.equal(raws.results.filter((x:any)=>x.url.includes('solombo-lifecycle')).length,1);
    assert.equal(raws.results.find((x:any)=>x.url.includes('solombo-lifecycle')).decision,'prospect');
    assert.ok(raws.results.find((x:any)=>x.url.includes('solombo-lifecycle')).prospect_id>0);
    const funnel=await ok('GET','/api/qualification/funnel');assert.ok(Array.isArray(funnel.contactRoutes));
  } finally {globalThis.fetch=oldFetch;db.sqlite.close();}
});

test('Staging Worker rejects public marketplace use and cron cannot initiate work', async () => {
 const db=new LocalD1();
 const env={DB:db as unknown as D1Database,MASTER_KEY:Buffer.alloc(32,1).toString('base64'),ENV_NAME:'staging'} as Env;
 const response=await worker.fetch(new Request('https://staging.example/api/requests'),env);
 assert.equal(response.status,401);
 let ran=false;
 await worker.scheduled({} as ScheduledController,env,{waitUntil(){ran=true;}} as unknown as ExecutionContext);
 assert.equal(ran,false);
 db.sqlite.close();
});

test('Staging sync queries only the new test conversation and never stores unrelated history', async () => {
  const db=new LocalD1(), sender='staging@example.com', recipient='owner@example.test';
  const env={DB:db as unknown as D1Database,MASTER_KEY:Buffer.alloc(32,2).toString('base64'),SETUP_TOKEN:'stage-test-token-12345',ENV_NAME:'staging',STAGING_TEST_SENDER:sender,STAGING_TEST_RECIPIENT:recipient,ALLOW_INSECURE_PROVIDER_URLS:'1'} as Env;
  const now=Date.now(), subject='GetMyNextCustomer test email';
  const msg=(id:string,folderId:string,fromAddress:string,toAddress:string,subject:string,at:number)=>({messageId:id,folderId,fromAddress,toAddress,subject,summary:'Synthetic message',receivedTime:String(at),threadId:'test-thread'});
  const sent=[msg('100','2',sender,recipient,subject,now),msg('101','2',sender,recipient,subject,now-86400000),msg('102','2',sender,recipient,'Unrelated private email',now),msg('103','2',sender,'other@example.test',subject,now)];
  const inbox=[msg('200','1',recipient,sender,'Re: '+subject,now+1000),msg('201','1','other@example.test',sender,'Re: '+subject,now),msg('202','3',recipient,sender,subject,now)];
  let searches=0, broadCalls=0, sends=0;
  const oldFetch=globalThis.fetch;
  globalThis.fetch=async(input,init)=>{
    const url=new URL(String(input)); const js=(data:any)=>Response.json({status:{code:200},data});
    if(url.pathname==='/oauth/v2/token')return Response.json({access_token:'mock-access',refresh_token:'mock-refresh',expires_in:3600});
    if(url.pathname==='/api/accounts')return js([{accountId:'1',primaryEmailAddress:sender}]);
    if(url.pathname.endsWith('/folders'))return js([{folderId:'1',folderName:'Inbox'},{folderId:'2',folderName:'Sent'}]);
    if(url.pathname.endsWith('/messages/view')){broadCalls++;throw Error('Broad mailbox endpoint must not be used in staging');}
    if(url.pathname.endsWith('/messages/search')){
      searches++;const key=url.searchParams.get('searchKey')||'';
      assert.match(key,/subject:"GetMyNextCustomer test email"/);
      assert.match(key,/fromDate:/);
      const isInbox=key.includes('::in:Inbox');
      assert.ok(key.includes('sender:'+(isInbox?recipient:sender)));
      assert.ok(key.includes('to:'+(isInbox?sender:recipient)));
      // Deliberately return unrelated records to verify defense in depth.
      return js((isInbox?inbox:sent).slice(0,Number(url.searchParams.get('limit')||100)));
    }
    if(url.pathname.endsWith('/messages')&&init?.method==='POST'){sends++;return js({messageId:'100',threadId:'test-thread'});}
    throw Error('Unexpected path '+url.pathname);
  };
  let cookie='';
  const req=async(method:string,path:string,body?:unknown)=>{
    const res=await worker.fetch(new Request('https://staging.example'+path,{method,headers:{'X-GMNC':'1',Cookie:cookie,...(body!==undefined?{'Content-Type':'application/json'}:{})},body:body===undefined?undefined:JSON.stringify(body)}),env);
    if(res.headers.get('Set-Cookie'))cookie=res.headers.get('Set-Cookie')!.split(';')[0];
    return {status:res.status,json:await res.json() as any};
  };
  const ok=async(method:string,path:string,body?:unknown)=>{const r=await req(method,path,body);assert.ok(r.status<300,JSON.stringify(r));return r.json;};
  try{
    await ok('POST','/api/auth/setup',{email:recipient,password:'password for test only',setup_token:env.SETUP_TOKEN});
    await ok('POST','/api/auth/login',{email:recipient,password:'password for test only'});
    await ok('PUT','/api/settings',{sender_address:sender,zoho_client_id:'mock-client',zoho_client_secret:'mock-secret',zoho_accounts_url:'http://127.0.0.1:9201',zoho_mail_url:'http://127.0.0.1:9201'});
    await ok('POST','/api/integrations/zoho/exchange',{code:'mock-code-123456789'});
    assert.equal(searches,0);
    const p=await ok('POST','/api/prospects',{company:'Synthetic QA',source_url:'https://example.com/qa',evidence:'Synthetic test only',contact_email:recipient,contact_source_url:'https://example.com/qa'});
    await ok('POST','/api/integrations/zoho/send-test',{to:'owner'});
    assert.equal(sends,1);
    const synced=await ok('POST','/api/mail/sync',{});
    assert.deepEqual([synced.inbox,synced.sent,synced.replies],[1,1,1]);
    const evs=await ok('GET','/api/mail/events');
    assert.deepEqual(evs.events.map((e:any)=>e.zoho_message_id).sort(),['100','200']);
    assert.equal(evs.events.find((e:any)=>e.zoho_message_id==='200').prospect_id,p.id);
    assert.equal((await ok('GET','/api/prospects/'+p.id)).prospect.status,'replied');
    assert.equal((await req('POST','/api/control/approve-campaign',{confirm:'APPROVE FIRST CAMPAIGN'})).status,403);
    assert.equal((await req('POST','/api/recovery/run',{})).status,403);
    assert.equal(broadCalls,0);
    assert.equal(searches,2);
  }finally{globalThis.fetch=oldFetch;db.sqlite.close();}
});

test('Discovery funnel uses only logged search-acquired prospects; staging QA stays inspectable but out of buyer metrics', async()=>{
 const db=new LocalD1();
 const env={DB:db as unknown as D1Database,MASTER_KEY:Buffer.alloc(32,5).toString('base64'),SETUP_TOKEN:'test-only-funnel-token-12345',ENV_NAME:'staging',STAGING_TEST_SENDER:'notify@example.test',STAGING_TEST_RECIPIENT:'owner@example.test',TAVILY_DAILY_HARD_CAP:'3'} as Env;
 let cookie='';
 const req=async(method:string,path:string,body?:unknown)=>{
   const r=await worker.fetch(new Request('https://staging.example'+path,{method,headers:{'X-GMNC':'1',Cookie:cookie,...(body!==undefined?{'Content-Type':'application/json'}:{})},body:body===undefined?undefined:JSON.stringify(body)}),env);
   if(r.headers.get('Set-Cookie'))cookie=r.headers.get('Set-Cookie')!.split(';')[0];const j=await r.json() as any;assert.ok(r.status<300,JSON.stringify(j));return j;
 };
 try{
   await req('POST','/api/auth/setup',{email:'owner@example.test',password:'password for staging test only',setup_token:env.SETUP_TOKEN});
   await req('POST','/api/auth/login',{email:'owner@example.test',password:'password for staging test only'});
   const add=(name:string,email:string,origin:string,status:string,source:string,paid=0)=>{
     const r=db.sqlite.prepare("INSERT INTO prospects(company,contact_email,origin,status,source_url,queue,contact_route,paid_amount,created_at,updated_at) VALUES(?,?,?,?,?,'contactable','published_email',?,1,1)").run(name,email,origin,status,source,paid);
     return Number(r.lastInsertRowid);
   };
   const qa=add('STAGING QA — Personal test recipient','owner@example.test','manual','replied','https://example.com/staging-qa',100);
   add('Test without label','owner@example.test','manual','won','https://example.com/qa2',300);
   add('Real manually added customer','buyer@manual.example','manual','qualified','https://manual.example/contact',0);
   add('Unlogged legacy discovery','legacy@legacy.example','tavily','qualified','https://legacy.example/request',0);
   const id=add('Real search buyer','buyer@actual.example','tavily','replied','https://actual.example/request',0);
   db.sqlite.prepare("INSERT INTO raw_results(run_id,url,decision,prospect_id,created_at) VALUES(1,?,'prospect',?,1)").run('https://actual.example/request',id);
   db.sqlite.prepare("INSERT INTO raw_results(run_id,url,decision,prospect_id,created_at) VALUES(1,?,'source',0,1)").run('https://source.example/article');
   const f=await req('GET','/api/qualification/funnel');
   assert.equal(f.efficiency.rawResults,2);assert.equal(f.efficiency.actionable,1);assert.equal(f.efficiency.keepRate,50);
   assert.equal(f.excluded.test,2);assert.equal(f.excluded.manualOrRecovered,1);
   assert.equal(f.stages.find((x:any)=>x.key==='conversations').n,1);
   assert.equal(f.stages.find((x:any)=>x.key==='sales').n,0);
   const dashboard=await req('GET','/api/dashboard');assert.equal(dashboard.excludedTestProspects,2);assert.equal(dashboard.prospects.replied,1);assert.equal(dashboard.prospects.won??0,0);assert.equal(dashboard.sales.paid,0);
   const saved=await req('GET','/api/prospects/'+qa);assert.equal(saved.prospect.company,'STAGING QA — Personal test recipient');
 } finally {db.sqlite.close();}
});

test('Fresh buyer discovery uses a capped week search, verifies original sources, and preserves credits on blocked research',async()=>{
 const db=new LocalD1();const env={DB:db as unknown as D1Database,MASTER_KEY:Buffer.alloc(32,9).toString('base64'),SETUP_TOKEN:'test-only-fresh-buyer-token-12345',ENV_NAME:'staging',STAGING_TEST_SENDER:'notify@example.test',STAGING_TEST_RECIPIENT:'owner@example.test',TAVILY_DAILY_HARD_CAP:'3',ALLOW_INSECURE_PROVIDER_URLS:'1',TAVILY_BASE_URL_OVERRIDE:'http://127.0.0.1:9202/search',TEST_SITE_BASE:'http://127.0.0.1:9203'} as Env;
 let cookie='',calls=0,send=0;const paths:string[]=[];
 const oldFetch=globalThis.fetch;
 const date=new Date(Date.now()-86400000).toISOString();
 globalThis.fetch=async(input,init)=>{
  const u=new URL(String(input)); paths.push(u.pathname);
  if(u.port==='9202'){
   calls++;const b=JSON.parse(String(init?.body));assert.equal(b.search_depth,'basic');assert.equal(b.time_range,'week');assert.equal(b.include_published_date,true);assert.equal(b.filter_by_published_date,true);assert.equal(b.include_domains_mode,'restrict');assert.ok(b.include_domains.includes('linkedin.com'));assert.ok(b.include_domains.includes('reddit.com'));
   return Response.json({results:[
    {title:'ExampleCo is looking for a freelance email marketing specialist',url:'https://www.linkedin.com/posts/example-buyer-123456789',content:'ExampleCo is looking for a freelance email marketing specialist. Worldwide. Apply now.',published_date:date},
    {title:'ClosedCo is looking for a freelance email marketing specialist',url:'https://www.linkedin.com/posts/example-closed-123456790',content:'ClosedCo is looking for a freelance email marketing specialist. Worldwide. Apply now.',published_date:date},
    {title:'Profile | LinkedIn',url:'https://www.linkedin.com/in/exampleprofile',content:'I am looking for a freelance email marketing specialist. Worldwide. Apply now.',published_date:date},
   ]});
  }
  if(u.port==='9203'){
   if(u.pathname.endsWith('/robots.txt'))return new Response('User-agent: *\nAllow: /',{headers:{'Content-Type':'text/plain'}});
   if(u.pathname.includes('example-closed'))return new Response('<main>Opportunity Closed. ClosedCo is looking for a freelance email marketing specialist. Worldwide. Apply now.</main>',{headers:{'Content-Type':'text/html'}});
   if(u.pathname.includes('example-buyer'))return new Response('<main>Sign in to view this post.</main>',{headers:{'Content-Type':'text/html'}});
  }
  if(init?.method==='POST')send++;
  throw Error('Unexpected external request '+u.host+u.pathname);
 };
 const req=async(method:string,path:string,body?:unknown)=>{
  const r=await worker.fetch(new Request('https://staging.example'+path,{method,headers:{'X-GMNC':'1',Cookie:cookie,...(body!==undefined?{'Content-Type':'application/json'}:{})},body:body===undefined?undefined:JSON.stringify(body)}),env);
  if(r.headers.get('Set-Cookie'))cookie=r.headers.get('Set-Cookie')!.split(';')[0];return {status:r.status,j:await r.json() as any};
 };
 const ok=async(method:string,path:string,body?:unknown)=>{const r=await req(method,path,body);assert.ok(r.status<300,JSON.stringify(r));return r.j;};
 try{
  await ok('POST','/api/auth/setup',{email:'owner@example.test',password:'password for staging test only',setup_token:env.SETUP_TOKEN});
  await ok('POST','/api/auth/login',{email:'owner@example.test',password:'password for staging test only'});
  await ok('PUT','/api/settings',{tavily_api_key:'mock-tavily-key',discovery_credit_budget:'1',research_reserve:'1'});
  await ok('POST','/api/offers/seed-grownownow',{});
  const offer=db.sqlite.prepare("SELECT id FROM offers WHERE name LIKE 'Email marketing%'").get()!.id;
  const opts={modes:['partnership'],offerIds:[offer],maxQueries:1};
  const preview=await ok('POST','/api/discovery/preview',opts);assert.equal(preview.credits,1);assert.equal(preview.modes[0].offers[0].searchDetails[0].timeRange,'week');assert.equal(calls,0);
  const out=await ok('POST','/api/discovery/run',opts);assert.equal(calls,1);assert.equal(out.created,1);
  const raw=(await ok('GET','/api/qualification/raw')).results;
  assert.equal(raw.find((r:any)=>r.url.includes('example-closed')).decision,'rejected');assert.match(raw.find((r:any)=>r.url.includes('example-closed')).reason,/closed/i);
  assert.equal(raw.find((r:any)=>r.url.includes('exampleprofile')).decision,'source');
  const p=raw.find((r:any)=>r.url.includes('example-buyer'));assert.equal(p.decision,'prospect');
  const stored=(await ok('GET','/api/prospects/'+p.prospect_id)).prospect;
  assert.equal(stored.availability,'unknown');assert.equal(stored.mode_data.sourceCheck.status,'unverified');assert.equal(stored.queue,'research');
  const re=await ok('POST','/api/prospects/'+p.prospect_id+'/research',{});assert.equal(re.queue,'research');assert.equal(re.researchCredits,0);assert.equal(calls,1);
  const draft=await req('POST','/api/prospects/'+p.prospect_id+'/draft',{});assert.equal(draft.status,409);assert.match(draft.j.error,/original buyer request/i);
  assert.equal(send,0);const f=await ok('GET','/api/qualification/funnel');assert.equal(f.credits.used,1);assert.equal(f.stages.find((s:any)=>s.key==='qualified').n,0);
 }finally{globalThis.fetch=oldFetch;db.sqlite.close();}
});

test('Source radar: authenticated isolated staging ledger, dedupe and no provider calls',async()=>{
 const db=new LocalD1(),env={DB:db as unknown as D1Database,MASTER_KEY:Buffer.alloc(32,5).toString('base64'),SETUP_TOKEN:'test-source-setup-token-12345',ENV_NAME:'staging'} as Env;
 let cookie=''; const old=globalThis.fetch;globalThis.fetch=async()=>{throw Error('Source radar must never contact providers')};
 const req=async(method:string,path:string,body?:unknown,overrides:Partial<Env>={})=>{
   const res=await worker.fetch(new Request('http://localhost:8787'+path,{method,headers:{'X-GMNC':'1',Cookie:cookie,...(body!==undefined?{'Content-Type':'application/json'}:{})},body:body===undefined?undefined:JSON.stringify(body)}),{...env,...overrides});
   if(res.headers.get('Set-Cookie'))cookie=res.headers.get('Set-Cookie')!.split(';')[0];return {status:res.status,data:await res.json() as any};
 };
 const good=async(m:string,p:string,b?:unknown)=>{const r=await req(m,p,b);assert.ok(r.status<300,JSON.stringify(r));return r.data};
 const date=new Date().toISOString().slice(0,10), future=new Date(Date.now()+10*86400000).toISOString().slice(0,10);
 const record={buyer:'Mock Buyer',title:'CRM RFP',reference:'lot-1',url:'https://buyer.example/rfp?utm_source=test',type:'procurement',source:'original',checkedOn:date,deadline:future,availability:'open',evidence:'Mock opportunity seeks CRM support',offer:'CRM automation',fit:'confirmed',fitNotes:'Matched mock scope',eligibility:'confirmed',eligibilityNotes:'Mock worldwide tender accepts remote vendors',route:'published_email',contact:'team@buyer.example',contactEvidence:'Published mock procurement inbox'};
 try{
  assert.equal((await req('GET','/api/source-intake')).status,401);
  await good('POST','/api/auth/setup',{email:'owner@example.test',password:'password test source radar only',setup_token:env.SETUP_TOKEN});
  await good('POST','/api/auth/login',{email:'owner@example.test',password:'password test source radar only'});
  assert.equal((await req('GET','/api/source-intake',undefined,{ENV_NAME:'production'})).status,404);
  assert.equal((await req('POST','/api/source-intake',{records:[record]},{ENV_NAME:'production'})).status,404);
  await good('POST','/api/source-intake',{records:[record,{...record,url:'https://buyer.example/rfp?utm_medium=email',notes:'Updated review'},{...record,reference:'lot-2',title:'Another lot',eligibility:'unknown'}]});
  let r=await good('GET','/api/source-intake');
  assert.equal(r.stats.reviewed,2);assert.equal(r.stats.uniqueBuyers,1);assert.equal(r.stats.reviewReady,1);assert.equal(r.stats.creditsUsed,0);
  assert.ok(r.records.some((x:any)=>x.notes==='Updated review'));
  assert.equal((await req('GET','/api/source-intake/pipeline',undefined,{ENV_NAME:'production'})).status,404);
  let pipeline=await good('GET','/api/source-intake/pipeline');
  assert.equal(pipeline.stats.ready,0);assert.equal(pipeline.stats.held,1);
  db.sqlite.prepare("INSERT INTO offers(name,status,created_at,updated_at) VALUES('CRM automation','active',0,0)").run();
  pipeline=await good('GET','/api/source-intake/pipeline');assert.equal(pipeline.stats.ready,1);
  assert.equal(pipeline.ready[0].brief.buyer,'Mock Buyer');assert.match(pipeline.ready[0].next,/proposal/i);
  const key='ab'.repeat(32);
  const feed=async(method='GET',token=key,override:Partial<Env>={})=>worker.fetch(new Request('https://stage.example/api/office/buyer-feed',{method,headers:{Authorization:'Bearer '+token}}),{...env,OFFICE_BUYER_FEED_KEY:key,...override});
  assert.equal((await feed('GET','wrong')).status,401);
  assert.equal((await feed('GET',key,{OFFICE_BUYER_FEED_KEY:undefined})).status,401);
  assert.equal((await feed('GET',key,{ENV_NAME:'production'})).status,404);
  assert.equal((await feed('POST')).status,405);
  const feedResult=await feed();assert.equal(feedResult.status,200);assert.equal(feedResult.headers.get('Cache-Control'),'no-store');
  const ff=await feedResult.json() as any;assert.equal(ff.stats.qualified,1);assert.equal(ff.stats.reviewed,2);assert.equal(ff.opportunities.length,1);
  assert.equal(ff.opportunities[0].sourceUrl,'https://buyer.example/rfp');assert.equal(ff.opportunities[0].buyer,'Mock Buyer');assert.equal(ff.opportunities[0].status,'qualified_review');
  assert.ok(!JSON.stringify(ff).includes('team@buyer.example'));assert.ok(!JSON.stringify(ff).includes('Updated review'));assert.ok(!JSON.stringify(ff).includes('Another lot'));
  const forbidden=await worker.fetch(new Request('https://stage.example/api/source-intake',{headers:{Authorization:'Bearer '+key}}),{...env,OFFICE_BUYER_FEED_KEY:key});assert.equal(forbidden.status,401);
  await good('POST','/api/source-intake',{records:[
    {...record,buyer:'Mock problem business',title:'Observed onboarding problem',url:'https://problem.example/post',reference:'problem',type:'problem_signal',publishedOn:date},
    {...record,buyer:'Mock warm business',title:'Owner-confirmed warm discussion',url:'https://warm.example/',reference:'warm',type:'warm_conversation'},
    {...record,buyer:'Mock problem business',title:'Second signal',url:'https://problem.example/post2',reference:'problem2',type:'problem_signal',publishedOn:date}]});
  pipeline=await good('GET','/api/source-intake/pipeline');
  assert.equal(pipeline.stats.ready,1);assert.equal(pipeline.stats.reviewed,2);
  assert.equal(pipeline.stats.problems,1);assert.equal(pipeline.stats.warm,1);
  assert.equal(pipeline.problems[0].status,'problem_review');assert.equal(pipeline.warm[0].status,'warm_review');
  const safeFeed=await (await feed()).json() as any;
  assert.equal(safeFeed.stats.reviewed,2);assert.equal(safeFeed.stats.qualified,1);
  assert.ok(!JSON.stringify(safeFeed).includes('Mock warm business'));
  assert.ok(!JSON.stringify(safeFeed).includes('Mock problem business'));
  // Same test address is deliberately shared; these lanes are suppressed too.


  const second={...record,url:'https://buyer.example/another',reference:'lot-3',title:'Another qualified lot'};
  await good('POST','/api/source-intake',{records:[second]});
  pipeline=await good('GET','/api/source-intake/pipeline');assert.equal(pipeline.stats.ready,1);assert.equal(pipeline.stats.held,1);
  // Pausing the exact offer invalidates the ready lane, without altering the source.
  db.sqlite.prepare("UPDATE offers SET status='paused' WHERE name='CRM automation'").run();
  pipeline=await good('GET','/api/source-intake/pipeline');assert.equal(pipeline.stats.ready,0);assert.equal(pipeline.stats.held,2);assert.equal(((await (await feed()).json()) as any).opportunities.length,0);
  db.sqlite.prepare("UPDATE offers SET status='active' WHERE name='CRM automation'").run();
  // A legacy deal on the same business prevents a second handover.
  db.sqlite.prepare("INSERT INTO workspace(id,data,version,updated_at) VALUES(1,?,1,0)").run(JSON.stringify({leads:[{name:'Mock Buyer',source:'https://buyer.example/old',email:'other@buyer.example'}]}));
  pipeline=await good('GET','/api/source-intake/pipeline');assert.equal(pipeline.stats.ready,0);
  db.sqlite.prepare('DELETE FROM workspace WHERE id=1').run();
  // Unknown imported enum values fail atomically instead of silently turning into other/none.
  const bad=await req('POST','/api/source-intake',{records:[{...record,reference:'wrong',route:'published email'}]});
  assert.equal(bad.status,400);assert.match(bad.data.error,/Invalid response route/);

  assert.equal((db.sqlite.prepare('SELECT count(*) n FROM prospects').get() as any).n,0);
  assert.equal((db.sqlite.prepare('SELECT count(*) n FROM messages').get() as any).n,0);
  assert.equal((db.sqlite.prepare('SELECT count(*) n FROM search_usage').get() as any).n,0);
  db.sqlite.prepare("INSERT INTO suppressions(value,kind,reason,source,created_at) VALUES(?,'email','replied','mock',0)").run('team@buyer.example');
  r=await good('GET','/api/source-intake');assert.equal(r.stats.reviewReady,0);assert.equal(r.stats.blocked,6);
  pipeline=await good('GET','/api/source-intake/pipeline');assert.equal(pipeline.stats.ready,0);
 }finally{globalThis.fetch=old;db.sqlite.close();}
});

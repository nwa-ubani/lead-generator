"""Single-owner local pilot. Never expose this server to the public internet."""
import os, json, sqlite3, time, threading, secrets, base64, re, urllib.request, urllib.parse, urllib.error
from pathlib import Path
from email.message import EmailMessage
from email.utils import parseaddr, make_msgid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from datetime import datetime, timezone
ROOT=Path(__file__).resolve().parent
os.umask(0o077)
PORT=int(os.getenv('PORT','8766')); BASE=f'http://127.0.0.1:{PORT}'
MAIL=os.getenv('OFFICIAL_EMAIL','hello@grownownow.com').lower()
CLIENT=os.getenv('GOOGLE_CLIENT_ID',''); SECRET=os.getenv('GOOGLE_CLIENT_SECRET','')
LIVE=os.getenv('ENABLE_LIVE_SEND','')=='YES'; CAP=min(10,max(1,int(os.getenv('DAILY_CAP','5'))))
DATA=Path(os.getenv('GMNC_DATA',str(ROOT/'private'))); DATA.mkdir(mode=0o700,exist_ok=True); DB=DATA/'sales.sqlite3'; TOKEN=DATA/'gmail.json'
LOCK=threading.RLock(); CSRF=secrets.token_urlsafe(32); STATES={}
EMAIL=re.compile(r'^[A-Za-z0-9.!#$%&\'*+/=?^_`{|}~-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$')
def now(): return int(time.time())
def db():
 c=sqlite3.connect(DB,timeout=15); c.row_factory=sqlite3.Row; return c
with db() as c:
 c.executescript('''CREATE TABLE IF NOT EXISTS leads(id INTEGER PRIMARY KEY,email TEXT UNIQUE NOT NULL,name TEXT NOT NULL,source TEXT NOT NULL,evidence TEXT NOT NULL,stage TEXT DEFAULT 'new',thread TEXT DEFAULT '',sent_at INTEGER DEFAULT 0,last_id TEXT DEFAULT '',quote REAL DEFAULT 0,paid REAL DEFAULT 0,currency TEXT DEFAULT 'USD',reply TEXT DEFAULT ''); CREATE TABLE IF NOT EXISTS queue(id INTEGER PRIMARY KEY,lead INTEGER NOT NULL REFERENCES leads(id),kind TEXT NOT NULL,subject TEXT NOT NULL,body TEXT NOT NULL,cc TEXT DEFAULT '',due INTEGER NOT NULL,status TEXT DEFAULT 'draft',error TEXT DEFAULT '',provider_id TEXT DEFAULT '',created INTEGER NOT NULL); CREATE TABLE IF NOT EXISTS logs(id INTEGER PRIMARY KEY,at INTEGER,event TEXT,detail TEXT); CREATE TABLE IF NOT EXISTS suppression(email TEXT PRIMARY KEY,reason TEXT);''')
def log(c,event,detail): c.execute('INSERT INTO logs(at,event,detail) VALUES(?,?,?)',(now(),event,detail))
def rows(c,sql,args=()): return [dict(r) for r in c.execute(sql,args)]
def req(url,data=None,headers=None):
 h=dict(headers or {}); payload=None
 if data is not None:
  if isinstance(data,bytes): payload=data
  else: payload=json.dumps(data).encode(); h['Content-Type']='application/json'
 with urllib.request.urlopen(urllib.request.Request(url,data=payload,headers=h),timeout=20) as f: return json.load(f)
def form(url,data): return req(url,urllib.parse.urlencode(data).encode(),{'Content-Type':'application/x-www-form-urlencoded'})
def save_token(t):
 t['expiry']=now()+int(t.get('expires_in',3600))-60
 p=TOKEN.with_suffix('.tmp'); p.write_text(json.dumps(t)); p.chmod(0o600); p.replace(TOKEN)
def token():
 if not TOKEN.exists(): raise ValueError('Connect your official Gmail mailbox first.')
 t=json.loads(TOKEN.read_text())
 if t.get('expiry',0)<now():
  n=form('https://oauth2.googleapis.com/token',{'client_id':CLIENT,'client_secret':SECRET,'refresh_token':t['refresh_token'],'grant_type':'refresh_token'}); t.update(n); save_token(t)
 return t['access_token']
def gmail(path,data=None): return req('https://gmail.googleapis.com/gmail/v1/users/me/'+path,data,{'Authorization':'Bearer '+token()})
def profile():
 p=gmail('profile'); actual=p['emailAddress'].lower()
 if actual!=MAIL: raise ValueError('Wrong mailbox connected: expected '+MAIL+', got '+actual+'.')
 return actual
def search_mail(query): return gmail('messages?'+urllib.parse.urlencode({'q':query,'maxResults':1})).get('messages',[])
def headers(m): return {h['name'].lower():h['value'] for h in m.get('payload',{}).get('headers',[])}
def stop(c,l,reason,reply=''):
 c.execute('UPDATE leads SET stage=?,reply=? WHERE id=?',(reason,reply,l['id'])); c.execute("UPDATE queue SET status='blocked',error=? WHERE lead=? AND status IN ('approved','draft')",(reason,l['id']))
 if reason in ('opt-out','bounce'): c.execute('INSERT OR REPLACE INTO suppression VALUES(?,?)',(l['email'],reason))
 log(c,'suppressed',l['email']+': '+reason)
def sync(c,l):
 if not l['thread']: return
 th=gmail('threads/'+urllib.parse.quote(l['thread'],safe='')+'?format=metadata')
 for m in th.get('messages',[]):
  if 'SENT' in m.get('labelIds',[]): continue
  if int(m.get('internalDate',0))//1000 < l['sent_at']-2: continue
  h=headers(m); sender=parseaddr(h.get('from',''))[1].lower(); snippet=m.get('snippet','')
  if sender==MAIL: continue
  txt=(h.get('subject','')+' '+snippet).lower()
  reason='bounce' if ('mailer-daemon' in sender or 'postmaster' in sender or 'delivery status notification' in txt) else 'opt-out' if re.search(r'unsubscribe|remove me|stop contact|do not contact|don.t contact',txt) else 'replied'
  stop(c,l,reason,snippet or h.get('subject','')); return
 # A separately threaded reply is also reason to pause; conservative.
 if search_mail('from:'+l['email']+' after:'+str(max(0,l['sent_at']-2))+' -in:sent'):
  stop(c,l,'replied','Possible separate-thread response; review inbox.'); return
 # Separate-thread delivery failures are not reliably attributable: pause globally if detected.
 if search_mail('{from:mailer-daemon from:postmaster} after:'+str(max(0,l['sent_at']-2))+' -in:sent'):
  stop(c,l,'review-bounce','Possible delivery failure; review mailbox before further contact.')
def valid_email(e): return isinstance(e,str) and bool(EMAIL.fullmatch(e)) and len(e)<255
def eligible(c,l,q):
 if l['stage'] in ('replied','opt-out','bounce','review-bounce','won','closed','prior-contact','uncertain'): raise ValueError('Lead is paused or closed: '+l['stage'])
 if c.execute('SELECT 1 FROM suppression WHERE email=?',(l['email'],)).fetchone(): raise ValueError('Recipient suppressed')
 if q['kind']=='first' and l['sent_at']: raise ValueError('Already contacted')
 if q['kind']=='followup' and not l['thread']: raise ValueError('No verified original thread')
 if q['kind']=='followup' and now()-l['sent_at']<72*3600: raise ValueError('Follow-up minimum interval is 72 hours')
 if q['kind']=='followup' and c.execute("SELECT count(*) FROM queue WHERE lead=? AND kind='followup' AND status='sent'",(l['id'],)).fetchone()[0]>=2: raise ValueError('Two follow-ups maximum')
def send_one(c,q):
 l=dict(c.execute('SELECT * FROM leads WHERE id=?',(q['lead'],)).fetchone()); eligible(c,l,q)
 if not LIVE:
  c.execute("UPDATE queue SET status='simulated',error='Dry run; no email sent' WHERE id=?",(q['id'],)); log(c,'dry-run',l['email']); return
 if c.execute("SELECT count(*) FROM queue WHERE status='sent' AND due>=?",(now()-86400,)).fetchone()[0]>=CAP: return
 profile()
 if q['kind']=='first' and search_mail('in:sent to:'+l['email']):
  stop(c,l,'prior-contact'); return
 if q['kind']=='first' and search_mail('from:'+l['email']+' -in:sent'):
  stop(c,l,'replied','Existing inbound conversation; review before outreach.'); return
 if q['kind']=='followup':
  sync(c,l); l=dict(c.execute('SELECT * FROM leads WHERE id=?',(l['id'],)).fetchone()); eligible(c,l,q)
 msg=EmailMessage(); msg['From']=MAIL; msg['To']=l['email']; msg['Subject']=q['subject']; msg['Message-ID']=make_msgid(domain=MAIL.split('@')[-1]); msg.set_content(q['body'])
 if q['cc']: msg['Cc']=q['cc']
 payload={}
 if q['kind']=='followup':
  prev=gmail('messages/'+urllib.parse.quote(l['last_id'],safe='')+'?format=metadata'); h=headers(prev); mid=h.get('message-id')
  if not mid: raise ValueError('Cannot verify reply headers')
  msg.replace_header('Subject',h.get('subject',q['subject'])); msg['In-Reply-To']=mid; msg['References']=(h.get('references','')+' '+mid).strip(); payload['threadId']=l['thread']
 payload['raw']=base64.urlsafe_b64encode(msg.as_bytes()).decode()
 # Commit an uncertain state before the external side effect; never auto retry.
 c.execute("UPDATE queue SET status='sending',error='If interrupted, review Gmail Sent before retry' WHERE id=?",(q['id'],)); c.commit()
 try: result=gmail('messages/send',payload)
 except Exception:
  c.execute("UPDATE queue SET status='uncertain',error='Send outcome unknown. Check Gmail Sent.' WHERE id=?",(q['id'],)); c.execute("UPDATE leads SET stage='uncertain' WHERE id=?",(l['id'],)); c.commit(); raise
 c.execute("UPDATE queue SET status='sent',provider_id=?,due=?,error='' WHERE id=?",(result['id'],now(),q['id'])); c.execute("UPDATE leads SET stage='contacted',thread=?,sent_at=?,last_id=? WHERE id=?",(result['threadId'],now(),result['id'],l['id'])); log(c,'sent',l['email']); c.commit()
def tick():
 with LOCK, db() as c:
  if LIVE and TOKEN.exists():
   for l in rows(c,"SELECT * FROM leads WHERE stage='contacted' AND thread<>''"):
    try: sync(c,l)
    except Exception as e: log(c,'sync error',str(e)[:180])
  for q in rows(c,"SELECT * FROM queue WHERE status='approved' AND due<=? ORDER BY due,id",(now(),)):
   try: send_one(c,q)
   except Exception as e:
    c.execute("UPDATE queue SET status='blocked',error=? WHERE id=? AND status='approved'",(str(e)[:300],q['id'])); log(c,'blocked',str(e)[:200])
def worker():
 while True:
  try: tick()
  except Exception: pass
  time.sleep(30)
def discover(query):
 key=os.getenv('BRAVE_SEARCH_API_KEY','')
 if not key: raise ValueError('Brave search API key required for live broad search. Use manual evidence import meanwhile.')
 j=req('https://api.search.brave.com/res/v1/web/search?'+urllib.parse.urlencode({'q':query,'count':10,'freshness':'pw'}),headers={'X-Subscription-Token':key,'Accept':'application/json'})
 return [{'title':x.get('title',''),'url':x.get('url',''),'evidence':x.get('description','')} for x in j.get('web',{}).get('results',[])]
class Handler(BaseHTTPRequestHandler):
 def log_message(self,*a): pass
 def out(self,status,data):
  b=json.dumps(data).encode(); self.send_response(status); self.send_header('Content-Type','application/json'); self.send_header('Cache-Control','no-store'); self.send_header('Content-Length',str(len(b))); self.end_headers(); self.wfile.write(b)
 def redirect(self,url): self.send_response(302); self.send_header('Location',url); self.end_headers()
 def do_GET(self):
  if self.headers.get('Host')!=f'127.0.0.1:{PORT}': return self.out(403,{'error':'Invalid host'})
  p=urllib.parse.urlsplit(self.path); q=urllib.parse.parse_qs(p.query)
  try:
   if p.path=='/':
    b=(ROOT/'dashboard.html').read_text().replace('__CSRF__',CSRF).encode(); self.send_response(200); self.send_header('Content-Type','text/html; charset=utf-8'); self.send_header('Cache-Control','no-store'); self.send_header('Content-Length',str(len(b))); self.end_headers(); self.wfile.write(b); return
   if p.path=='/api/state':
    with LOCK,db() as c: return self.out(200,{'mail':MAIL,'live':LIVE,'configured':bool(CLIENT and SECRET),'connected':TOKEN.exists(),'search':bool(os.getenv('BRAVE_SEARCH_API_KEY')),'cap':CAP,'leads':rows(c,'SELECT * FROM leads ORDER BY id DESC'),'queue':rows(c,'SELECT * FROM queue ORDER BY id DESC'),'logs':rows(c,'SELECT * FROM logs ORDER BY id DESC LIMIT 30')})
   if p.path=='/oauth/start':
    if q.get('csrf',[''])[0]!=CSRF or not CLIENT or not SECRET: raise ValueError('OAuth credentials/configuration missing')
    state=secrets.token_urlsafe(32); verifier=secrets.token_urlsafe(64); import hashlib
    challenge=base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).decode().rstrip('='); STATES[state]=(now()+600,verifier)
    return self.redirect('https://accounts.google.com/o/oauth2/v2/auth?'+urllib.parse.urlencode({'client_id':CLIENT,'redirect_uri':BASE+'/oauth/callback','response_type':'code','scope':'https://www.googleapis.com/auth/gmail.send https://www.googleapis.com/auth/gmail.readonly','access_type':'offline','prompt':'consent','login_hint':MAIL,'state':state,'code_challenge':challenge,'code_challenge_method':'S256'}))
   if p.path=='/oauth/callback':
    s=STATES.pop(q.get('state',[''])[0],None)
    if not s or s[0]<now(): raise ValueError('Invalid or expired OAuth state')
    t=form('https://oauth2.googleapis.com/token',{'client_id':CLIENT,'client_secret':SECRET,'redirect_uri':BASE+'/oauth/callback','code':q['code'][0],'grant_type':'authorization_code','code_verifier':s[1]}); p=req('https://gmail.googleapis.com/gmail/v1/users/me/profile',headers={'Authorization':'Bearer '+t['access_token']})
    if p['emailAddress'].lower()!=MAIL or not t.get('refresh_token'): raise ValueError('Wrong mailbox or offline authorization missing')
    with LOCK: save_token(t)
    return self.redirect('/')
   return self.out(404,{'error':'Not found'})
  except Exception as e: return self.out(400,{'error':str(e)[:300]})
 def do_POST(self):
  if self.headers.get('Host')!=f'127.0.0.1:{PORT}' or self.headers.get('X-CSRF')!=CSRF or self.headers.get('Origin') not in (None,BASE): return self.out(403,{'error':'Invalid request'})
  try:
   n=int(self.headers.get('Content-Length','0'))
   if n>100000: raise ValueError('Request too large')
   d=json.loads(self.rfile.read(n)); path=self.path
   if path=='/api/tick': tick(); return self.out(200,{'ok':True})
   if path=='/api/discover': return self.out(200,discover(str(d['query'])[:300]))
   with LOCK,db() as c:
    if path=='/api/lead':
     e=str(d['email']).strip().lower(); source=str(d['source']).strip(); ev=str(d['evidence']).strip()
     if not valid_email(e) or not source.startswith(('https://','http://')) or not ev: raise ValueError('Valid email, original source URL and evidence required')
     if c.execute('SELECT 1 FROM suppression WHERE email=?',(e,)).fetchone(): raise ValueError('Suppressed recipient')
     c.execute('INSERT INTO leads(email,name,source,evidence) VALUES(?,?,?,?)',(e,str(d['name'])[:200],source[:2000],ev[:5000]))
    elif path=='/api/draft':
     l=dict(c.execute('SELECT * FROM leads WHERE id=?',(int(d['lead']),)).fetchone()); k=d['kind']; cc=str(d.get('cc','')).strip(); subject=str(d['subject']).strip(); body=str(d['body']).strip()
     if k not in ('first','followup') or (cc and not valid_email(cc)) or not subject or '\n' in subject or '\r' in subject or not body: raise ValueError('Invalid draft')
     if c.execute("SELECT 1 FROM queue WHERE lead=? AND status IN ('draft','approved','sending')",(l['id'],)).fetchone(): raise ValueError('One active draft per lead')
     c.execute('INSERT INTO queue(lead,kind,subject,body,cc,due,created) VALUES(?,?,?,?,?,?,?)',(l['id'],k,subject[:200],body[:10000],cc,max(now(),int(d.get('due',now()))),now()))
    elif path=='/api/approve':
     if d.get('confirm')!='APPROVE': raise ValueError('Approval required')
     q=c.execute("SELECT * FROM queue WHERE id=? AND status='draft'",(int(d['id']),)).fetchone()
     if not q: raise ValueError('Draft unavailable')
     l=dict(c.execute('SELECT * FROM leads WHERE id=?',(q['lead'],)).fetchone()); eligible(c,l,q); c.execute("UPDATE queue SET status='approved' WHERE id=?",(q['id'],)); log(c,'approved',str(q['id']))
    elif path=='/api/cancel': c.execute("UPDATE queue SET status='cancelled' WHERE id=? AND status IN ('draft','approved')",(int(d['id']),))
    elif path=='/api/stop':
     l=dict(c.execute('SELECT * FROM leads WHERE id=?',(int(d['id']),)).fetchone()); stop(c,l,'opt-out')
    elif path=='/api/deal':
     import math
     quote=float(d['quote']); paid=float(d['paid']); currency=d['currency']
     if not all(math.isfinite(x) for x in (quote,paid)) or not 0<=paid<=quote or currency not in ('USD','NGN','GBP','EUR'): raise ValueError('Invalid ledger values')
     c.execute('UPDATE leads SET quote=?,paid=?,currency=? WHERE id=?',(quote,paid,currency,int(d['id'])))
    elif path=='/api/disconnect': TOKEN.unlink(missing_ok=True); c.execute("UPDATE queue SET status='blocked',error='Mailbox disconnected' WHERE status='approved'")
    else: return self.out(404,{'error':'Unknown action'})
   return self.out(200,{'ok':True})
  except Exception as e: return self.out(400,{'error':str(e)[:300]})
if __name__=='__main__':
 threading.Thread(target=worker,daemon=True).start(); print('Local pilot:',BASE,'Live send:',LIVE,flush=True); ThreadingHTTPServer(('127.0.0.1',PORT),Handler).serve_forever()

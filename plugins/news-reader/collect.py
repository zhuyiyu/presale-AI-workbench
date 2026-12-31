"""Public sources only. No business database, credentials or chat history in the exported snapshot."""
import concurrent.futures as cf
import datetime as dt
import email.utils
import hashlib
import html
import io
import ipaddress
import json
import os
import re
import shlex
import socket
import subprocess
import sys
import time
import urllib.error as uerr
import urllib.parse as url
import urllib.request as ureq
import xml.etree.ElementTree as ET
from html.parser import HTMLParser
from pathlib import Path

import file_lock

try:
 from PIL import Image
except ImportError:  # optional: image download is skipped when Pillow is absent
 Image=None
try:
 import requests
except ImportError:  # optional: urllib stdlib fallback is used when requests is absent
 requests=None
os.umask(0o077)
HOME=Path.home(); root=Path(os.environ.get('WB_NEWS_STATE_DIR', str(HOME/'.local/state/presale-ai-workbench-news')));feed=root/'feed'
A='科技与职业';D='兴趣与生活';C='全球与社会';B='财经与商业';now=int(time.time());utc=dt.timezone.utc  # noqa: UP017
BEIJING_TZ=dt.timezone(dt.timedelta(hours=8))
COLLECT_SLOTS={0:(0,),4:(0,),8:(0,),9:(0,),10:(0,30),11:(0,30),12:(0,30),13:(0,30),14:(0,30),15:(0,30),16:(0,30),17:(0,),19:(0,),21:(0,)}
ssh=['ssh','-i',os.environ.get('WB_NEWS_SSH_KEY', str(HOME/'.ssh/id_ed25519')),'-o','BatchMode=yes','-o','ConnectTimeout=6'];target=os.environ.get('WB_NEWS_SSH_TARGET','');dest=os.environ.get('WB_NEWS_REMOTE_DEST','')
feeds=[('IT之家',A,30,'https://www.ithome.com/rss/'),('量子位',A,60,'https://www.qbitai.com/feed'),('Cloudflare',A,60,'https://blog.cloudflare.com/rss'),('OpenAI',A,60,'https://openai.com/news/rss.xml'),('少数派',D,240,'https://sspai.com/feed'),('爱范儿',D,240,'https://www.ifanr.com/feed'),('PetaPixel',D,240,'https://petapixel.com/feed/'),('Nomadic Matt',D,240,'https://www.nomadicmatt.com/travel-blog/feed/'),('BBC',C,30,'https://feeds.bbci.co.uk/news/world/rss.xml'),('Solidot',C,30,'https://www.solidot.org/index.rss'),('36氪',B,30,'https://www.36kr.com/feed'),('Hacker News',A,15,'https://hnrss.org/frontpage'),('哔哩哔哩',D,15,'https://api.bilibili.com/x/web-interface/popular?pn=1&ps=6'),('主动搜索',A,480,'')]
_HTML_VOID={'area','base','br','col','embed','hr','img','input','link','meta','param','source','track','wbr'}
_HTML_BLOCK={'p','div','ul','ol','li','h1','h2','h3','h4','h5','h6','pre','table','tr','blockquote','section','article','figure'}
_DROP_TAGS={'script','style','svg','iframe','noscript','form'}
def beijing_now(ts=None):
 value=now if ts is None else ts
 if isinstance(value,dt.datetime):
  return value.replace(tzinfo=BEIJING_TZ) if value.tzinfo is None else value.astimezone(BEIJING_TZ)
 if isinstance(value,str):
  return dt.datetime.fromisoformat(value.replace('Z','+00:00')).astimezone(BEIJING_TZ)  # noqa: FURB162
 try:return dt.datetime.fromtimestamp(float(value),BEIJING_TZ)
 except Exception:return dt.datetime.fromtimestamp(now,BEIJING_TZ)  # noqa: BLE001
def collection_slot(ts=None):
 d=beijing_now(ts)
 d=d.replace(minute=d.minute-d.minute%5)
 if d.minute not in COLLECT_SLOTS.get(d.hour,()):return ''
 return d.strftime('%Y-%m-%d %H:%M')
def is_collection_time(ts=None):return bool(collection_slot(ts))
is_collection_slot=is_collection_time
DEFAULT_REFRESH_COOLDOWN_MS=120000
def refresh_cooldown_ms():
 raw=os.environ.get('NEWS_REFRESH_COOLDOWN_MS')
 try:
  if raw is not None and raw!='' :
   value=float(raw)
   if value>=0:return value
 except Exception:  # noqa: BLE001
  return DEFAULT_REFRESH_COOLDOWN_MS
 return DEFAULT_REFRESH_COOLDOWN_MS
def parse_refresh_request(raw):
 if raw is None:return None
 if isinstance(raw,bytes):raw=raw.decode('utf-8','replace')
 text=str(raw).strip()
 if not text:return None
 rid='';requested=''
 try:
  obj=json.loads(text)
  if isinstance(obj,dict):
   rid=str(obj.get('requestId') or obj.get('id') or '').strip()
   requested=str(obj.get('requestedAt') or obj.get('timestamp') or '').strip()
  elif isinstance(obj,str):requested=obj.strip()
 except Exception:requested=text  # noqa: BLE001
 if not requested:requested=text
 if not rid:rid='legacy-'+digest((requested or text)+':'+text)[:16]
 rid=re.sub(r'[^A-Za-z0-9._:-]','_',rid)[:120] or ('legacy-'+digest(text)[:16])
 return {'id':rid,'requestId':rid,'requestedAt':requested,'raw':text}
def assert_delivery_scope():
 expected_root=Path(os.environ.get('WB_NEWS_STATE_DIR', str(HOME/'.local/state/presale-ai-workbench-news'))).resolve()
 if root.resolve()!=expected_root or feed.resolve()!=root.resolve()/'feed' or os.environ.get('WB_NEWS_DELIVERY')!='production' or not target or not dest:raise RuntimeError('remote delivery disabled')
def read_refresh_request():
 assert_delivery_scope()
 try:
  cmd='cd '+shlex.quote(dest)+' && if test -f refresh.request; then cat refresh.request; fi'
  r=subprocess.run(ssh+[target,cmd],capture_output=True,timeout=14,check=True)
  return parse_refresh_request(r.stdout)
 except Exception as e:  # noqa: BLE001
  print('refresh request',type(e).__name__,flush=True);return None
def ack_refresh_request(req):
 assert_delivery_scope()
 if not req:return False
 expected=str(req.get('raw') or '').strip()
 if not expected:return False
 try:
  cmd='cd '+shlex.quote(dest)+' && if test -f refresh.request && [ "$(cat refresh.request)" = '+shlex.quote(expected)+' ]; then rm -f refresh.request; printf 1; fi'
  r=subprocess.run(ssh+[target,cmd],capture_output=True,timeout=14,check=True)
  return r.stdout==b'1'
 except Exception as e:  # noqa: BLE001
  print('refresh ack',type(e).__name__,flush=True);return False
def load(p):return json.loads(p.read_text(encoding='utf-8')) if p.exists() else {}
def save(p,d):
 tmp=p.with_suffix('.next');tmp.write_text(json.dumps(d,ensure_ascii=False),encoding='utf-8');tmp.replace(p)
def digest(s):return hashlib.sha256(s.encode()).hexdigest()[:24]
def stamp(t):return dt.datetime.fromtimestamp(t,utc).isoformat()
def date(s):
 try:return stamp(min(now,email.utils.parsedate_to_datetime(s).timestamp()))
 except Exception:  # noqa: BLE001
  try:return stamp(min(now,dt.datetime.fromisoformat(s).timestamp()))
  except Exception:return ''  # noqa: BLE001
def markdown_text(s):
 return re.sub(r'([\\`*_\[\]])',r'\\\\\1',html.unescape(str(s or '')))
def markdown_url(src):
 try:
  u=url.urlsplit(str(src or '').strip())
  if u.scheme!='https' or not u.hostname or getattr(u,'username',None) or getattr(u,'password',None) or u.port or '.' not in u.hostname:return ''
  if re.search(r'[\x00-\x20\x7f\\\\]',str(src)):return ''
  return str(src).strip()
 except Exception:return ''  # noqa: BLE001
class _HtmlNode:
 __slots__=('attrs','children','parent','tag','tail','text')
 def __init__(self,tag,attrs=None,parent=None):
  self.tag=tag;self.attrs=attrs or {};self.children=[];self.parent=parent;self.text='';self.tail=''
 def get(self,k,default=None):return self.attrs.get(k,default)
def _inner_text(node):
 return (node.text or '')+''.join(_inner_text(c)+(c.tail or '') for c in node.children)
class _HtmlTreeBuilder(HTMLParser):
 """Lenient stdlib HTML tree builder with lxml-like text/tail and parent links."""
 def __init__(self):
  super().__init__(convert_charrefs=True);self.root=_HtmlNode('#root');self.stack=[self.root]
 def _append(self,tag,attrs,push):
  tag=tag.lower();attrs_map={}
  for k,v in attrs:
   if k not in attrs_map:attrs_map[k]=v if v is not None else ''
  cur=self.stack[-1];node=_HtmlNode(tag,attrs_map,cur);cur.children.append(node)
  if push and tag not in _HTML_VOID and len(self.stack)<256:self.stack.append(node)
 def handle_starttag(self,tag,attrs):
  tag=tag.lower()
  if tag=='li':
   for i in range(len(self.stack)-1,0,-1):
    t=self.stack[i].tag
    if t in ('ul','ol'):break
    if t=='li':del self.stack[i:];break
  if tag in _HTML_BLOCK:
   for i in range(len(self.stack)-1,0,-1):
    t=self.stack[i].tag
    if t=='p':del self.stack[i:];break
    if t in ('div','section','article','ul','ol','li','td','tr'):break
  self._append(tag,attrs,True)
 def handle_startendtag(self,tag,attrs):self._append(tag,attrs,False)
 def handle_endtag(self,tag):
  tag=tag.lower()
  if tag in _HTML_VOID:return
  for i in range(len(self.stack)-1,0,-1):
   if self.stack[i].tag==tag:del self.stack[i:];return
 def handle_data(self,data):
  if not data:return
  cur=self.stack[-1]
  if cur.children:
   last=cur.children[-1];last.tail=(last.tail or '')+data
  else:cur.text=(cur.text or '')+data
def _walk(node):
 yield node
 for child in node.children:yield from _walk(child)
def html_markdown(node,ordered=False):
 tag=str(getattr(node,'tag','')).lower() if getattr(node,'tag',None) is not None else ''
 if tag in _DROP_TAGS:return ''
 if tag=='img':
  src=markdown_url(node.get('src'));alt=' '.join(str(node.get('alt') or '').split())[:180]
  return '!['+markdown_text(alt)+']('+src+')' if src else ''
 inner=markdown_text(node.text)
 for child in node.children:
  inner+=html_markdown(child)
  inner+=markdown_text(child.tail)
 if tag in ('strong','b'):return '**'+inner.strip()+'**'
 if tag in ('em','i'):return '*'+inner.strip()+'*'
 parent_tag=str(getattr(getattr(node,'parent',None),'tag','') or '').lower()
 if tag=='code' and parent_tag!='pre':return '`'+inner.strip().replace('`','\\`')+'`'
 if tag=='a':
  href=markdown_url(node.get('href'))
  return '['+inner.strip()+']('+href+')' if href and inner.strip() else inner
 if tag=='br':return '\n'
 if tag=='li':return inner.strip()+'\n'
 if tag in ('ul','ol'):
  rows=[];index=1
  for child in node.children:
   if child.tag=='li':
    text=html_markdown(child).strip();rows.append((str(index)+'. ' if tag=='ol' else '- ')+text);index+=1
  return '\n'.join(rows)+'\n\n'
 if tag=='pre':return '\n```\n'+_inner_text(node).strip()+'\n```\n\n'
 if tag in ('h1','h2','h3','h4','h5','h6'):return '#'*int(tag[1])+' '+inner.strip()+'\n\n'
 if tag in ('p','div','section','article','blockquote','header','figure','figcaption','table','tr'):
  return inner.strip()+'\n\n'
 return inner
def plain(s):
 if not s:return ''
 builder=_HtmlTreeBuilder();builder.feed('<div>'+str(s)+'</div>');builder.close();r=builder.root
 tree=r.children[0] if len(r.children)==1 and r.children[0].tag=='div' and not (r.text or '').strip() else r
 for e in list(_walk(tree)):
  if e.tag in _DROP_TAGS and e.parent is not None and e in e.parent.children:
   par=e.parent;idx=par.children.index(e);tail=e.tail or '';del par.children[idx]
   if tail:
    if idx>0:prev=par.children[idx-1];prev.tail=(prev.tail or '')+tail
    else:par.text=(par.text or '')+tail
   e.children=[];e.parent=None
 out=html_markdown(tree)
 out=re.sub(r'[ \t]+\n','\n',out)
 out=re.sub(r'\n{3,}','\n\n',out)
 return out.strip()[:32000]
def link(u):
 try:
  p=url.urlsplit(u);return p.scheme in ('https','http') and p.hostname and not (p.username or p.password or p.port or re.search(r'[\x00-\x20\\]',u)) and '.' in p.hostname
 except Exception:return False  # noqa: BLE001
def item(n,c,t,u,p,ex='',body='',image='',heat=0,ch='RSS'):
 if not link(u) or not t.strip():return None
 k=digest(u.split('#')[0]);return {'id':k,'source':n,'category':c,'title':t.strip()[:240],'url':u,'publishedAt':p or stamp(now),'excerpt':ex[:270],'body':body,'image':'','_src':image,'channel':ch,'heat':heat,'tags':[],'summary':'','titleZh':''}
class _NoRedirect(ureq.HTTPRedirectHandler):
 def redirect_request(self,req,fp,code,msg,headers,newurl):return None
def _stdlib_fetch(u):
 u_str=str(u)
 if url.urlsplit(u_str).scheme not in ('http','https'):raise ValueError('scheme')
 req=ureq.Request(u_str,headers={'User-Agent':'Mozilla/5.0 WorkReader/1.0'})
 try:resp=ureq.build_opener(_NoRedirect).open(req,timeout=8)
 except uerr.HTTPError as e:raise ValueError('http'+str(e.code)) from e
 with resp as r:
  status=getattr(r,'status',200)
  if status!=200:raise ValueError('http'+str(status))
  data=bytearray()
  while True:
   chunk=r.read(65536)
   if not chunk:break
   data.extend(chunk)
   if len(data)>5500000:raise ValueError('size')
  return bytes(data)
def fetch(u):
 if requests is None:return _stdlib_fetch(u)
 with requests.get(u,timeout=(4,8),stream=True,allow_redirects=False,headers={'User-Agent':'Mozilla/5.0 WorkReader/1.0'}) as r:
  if r.status_code!=200:raise ValueError('http'+str(r.status_code))
  data=bytearray()
  for chunk in r.iter_content(65536):
   data.extend(chunk)
   if len(data)>5500000:raise ValueError('size')
  return bytes(data)
def _localname(tag):
 if not isinstance(tag,str):return ''
 return tag.rsplit('}',1)[-1] if '}' in tag else tag
_XML_DECL_RE=re.compile(r'^\s*<\?xml\s+[^>]*?\?>',re.IGNORECASE)
_XML_DECL_ENC_BYTES_RE=re.compile(br'^\s*<\?xml\s+[^>]*?\bencoding\s*=\s*([\'"])([^\'"]+)\1',re.IGNORECASE)
_XML_ENC_ATTR_RE=re.compile(r'\s+encoding\s*=\s*([\'"])[^\'"]*\1',re.IGNORECASE)
def _parse_xml(raw):
 if isinstance(raw,str):
  text=raw.lstrip('\ufeff')
 else:
  data=bytes(raw)
  data=data[3:] if data.startswith(b'\xef\xbb\xbf') else data
  head=data[:16384].upper()
  if b'<!DOCTYPE' in head or b'<!ENTITY' in head:raise ValueError('dtd_disabled')
  m=_XML_DECL_ENC_BYTES_RE.search(data[:1024])
  enc=m.group(2).decode('ascii') if m else 'utf-8'
  try:text=data.decode(enc,'strict')
  except (LookupError,UnicodeError) as e:raise ValueError('xml_decode_failed') from e
  text=text.lstrip('\ufeff')
 decl=_XML_DECL_RE.match(text)
 if decl:text=text[:decl.start()]+_XML_ENC_ATTR_RE.sub('',decl.group(0),count=1)+text[decl.end():]
 uhead=text[:65536].upper()
 if '<!DOCTYPE' in uhead or '<!ENTITY' in uhead:raise ValueError('dtd_disabled')
 return ET.fromstring(text)
def rss(n,c,u,limit):
 tree=_parse_xml(fetch(u))
 entries=[e for e in tree.iter() if _localname(e.tag) in ('item','entry')][:limit]
 out=[]
 for e in entries:
  def val(k,node=e):
   return next(((v.text or v.get('href') or '').strip() for v in node if isinstance(v.tag,str) and _localname(v.tag)==k),'')
  t=val('title');p=date(val('pubDate') or val('published') or val('updated'));ex=val('description') or val('summary');body=val('encoded') or val('content') or ex;raw=plain(body);pic=next((v.get('url') for v in e if isinstance(v.tag,str) and v.get('url') and (_localname(v.tag)=='thumbnail' or v.get('type','').startswith('image/'))),'');m=re.search(r'<img\b[^>]*?\bsrc=[\x22\x27](https://[^\x22\x27]+)',body,re.IGNORECASE);pic=pic or (html.unescape(m[1]) if m else '');is_hot=n=='Hacker News';out.append(item(n,c,t,val('link'),p,plain(ex) or raw,raw if len(raw)>=160 and not is_hot else '',pic,100-7*len(out) if is_hot else 0,'热榜' if is_hot else 'RSS'))
 return out
def _search_json(search_url,topic):
 if requests is not None:
  return requests.get(search_url,params={'q':topic,'format':'json','time_range':'week'},timeout=15).json().get('results',[])[:12]
 query=url.urlencode({'q':topic,'format':'json','time_range':'week'});sep='&' if url.urlsplit(search_url).query else '?'
 req=ureq.Request(search_url+sep+query,headers={'User-Agent':'Mozilla/5.0 WorkReader/1.0'})
 with ureq.build_opener(_NoRedirect).open(req,timeout=15) as r:
  return json.loads(r.read(2000000).decode('utf-8','replace')).get('results',[])[:12]
def pull(spec):
 n,c,_f,u=spec
 try:
  if n=='主动搜索':
   search_url=os.environ.get('WB_SEARCH_URL','').strip()
   if not search_url: return (n,[],'')
   cat,topic=[(D,'效率工具 数码 产品 评测'),(A,'开源 AI 网络基础设施 技术 新发布'),(C,'国际新闻 科技政策 产业动态')][beijing_now().hour//8]
   ds=_search_json(search_url,topic)
   out=[]
   for v in ds:
    try:host=url.urlsplit(str(v.get('url') or '')).hostname or ''
    except Exception:host=''  # noqa: BLE001
    if not host:continue
    row=item(host,cat,str(v.get('title') or ''),str(v.get('url') or ''),date(v.get('publishedDate') or v.get('pubdate') or ''),v.get('content') or '',ch='搜索')
    if row:out.append(row)
    if len(out)>=4:break
  elif n=='哔哩哔哩':
   ds=json.loads(fetch(u))['data']['list'];out=[item(n,c,v['title'],'https://www.bilibili.com/video/'+v['bvid'],stamp(v['pubdate']),v.get('desc',''),image=v.get('pic',''),heat=100-j*8,ch='热榜') for j,v in enumerate(ds[:6])]
  else:out=rss(n,c,u,5 if n in ['OpenAI','Cloudflare','PetaPixel','Nomadic Matt','BBC'] else 8)
  out=[x for x in out if x];assert out;return n,out,''
 except Exception as e:return n,[],type(e).__name__  # noqa: BLE001
def image(x):
 if Image is None:return
 fn=x['id']+'.jpg';path=feed/'images'/fn;path.parent.mkdir(parents=True,exist_ok=True)
 if path.is_file():x['image']=fn;return
 try:
  u=x['_src'];p=url.urlsplit(u)
  if not link(u) or p.scheme!='https' or not re.fullmatch('[a-zA-Z0-9.-]+',p.netloc):return
  ips=[t[4][0] for t in socket.getaddrinfo(p.hostname,443,socket.AF_INET,socket.SOCK_STREAM)];ip=ipaddress.ip_address(ips[0]);assert ip.is_global and not ip.is_multicast
  cmd=['curl','--noproxy','*','--max-filesize','3500000','--max-time','6','-fsS','--proto','=https','--resolve',p.hostname+':443:'+str(ip),'--',u];b=subprocess.run(cmd,capture_output=True,timeout=8,check=True).stdout
  with Image.open(io.BytesIO(b),formats=['JPEG','PNG','WEBP']) as im:
   if im.width*im.height>12000000 or min(im.size)<120:return
   im.thumbnail((640,460));im.convert('RGB').save(path,format='JPEG',quality=84);x['image']=fn
 except Exception:  # noqa: BLE001, S110
  pass
def publish():
 assert_delivery_scope()
 subprocess.run(['rsync','-rt','--chmod=Du=rwx,Dgo=rx,Fu=rw,Fgo=r','--exclude=*.next','--exclude=current.json','-e',' '.join(ssh),str(feed)+'/',target+':'+dest+'/'],check=True,timeout=65)
 subprocess.run(['rsync','-rt','--chmod=Fu=rw,Fgo=r','-e',' '.join(ssh),str(feed/'current.json'),target+':'+dest+'/current.json'],check=True,timeout=35)
def main():
 with (root/'lock').open('w',encoding='utf-8') as lock:
  file_lock.acquire_exclusive(lock,blocking=False);run_cycle()
def run_cycle():
 path=root/'sources.json';db=load(path);start=time.time()
 force_cli='--refresh' in sys.argv
 refresh_req=read_refresh_request() if '--tick' in sys.argv else None
 completed=db.get('refresh_receipt') if isinstance(db.get('refresh_receipt'),dict) else None
 if refresh_req and completed and (completed.get('requestId') or completed.get('id'))==refresh_req['id']:
  ack_refresh_request(refresh_req);refresh_req=None
 force=force_cli or bool(refresh_req)
 if force:db['manual']=now
 slot=collection_slot()
 auto_due=bool(slot) and db.get('_collect_slot')!=slot
 queue=list(feeds) if (auto_due or force) else []
 if auto_due:db['_collect_slot']=slot
 refreshed_sources=[]
 if queue:
  with cf.ThreadPoolExecutor(6) as pool:
   for n,rows,err in pool.map(pull,queue):
    last=db.get(n,{});cache={v['id']:v for v in last.get('rows',[])}
    for row in rows:
     old=cache.get(row['id'],{})
     if old.get('title')==row['title'] and old.get('body')==row['body'] and old.get('excerpt')==row['excerpt']:
      for key in ('titleZh','summary','tags','image','checked'):row[key]=old.get(key,row.get(key))
    db[n]={'rows':rows or last.get('rows',[]),'error':err,'time':now,'slot':now//28800,'fail':last.get('fail',0)+1 if err else 0,'ok':now if rows else last.get('ok',0)};print(n,len(rows),err,flush=True)
    refreshed_sources.append(n)
  save(path,db)
 m=root/'pending'
 if queue or refresh_req:m.touch()
 if not (queue or refresh_req or force_cli or m.exists()):return
 allrows=[v for n,*_ in feeds for v in db.get(n,{}).get('rows',[])];rows=list({x['id']:x for x in allrows}.values());assert rows
 old_snapshot=load(feed/'current.json')
 previous_ids=db.get('_snapshot_ids')
 if not isinstance(previous_ids,list):
  previous_ids=[x.get('id') for x in old_snapshot.get('items',[]) if isinstance(x,dict) and x.get('id')]
 previous_ids=set(previous_ids)
 db['_snapshot_ids']=list(previous_ids)
 def current_errors():return [n for n,*_ in feeds if db.get(n,{}).get('error')]
 def snapshot_updated_at():
  oks=[db.get(n,{}).get('ok',0) for n,*_ in feeds]
  return stamp(max(oks)) if oks else stamp(now)
 def snap(receipt=None):
  errors=current_errors();out=[{k:v for k,v in row.items() if not k.startswith('_') and k!='checked'}for row in rows]
  snapshot={'updatedAt':snapshot_updated_at(),'errors':errors,'items':out}
  receipt=receipt or db.get('refresh_receipt')
  if receipt is not None:snapshot['refreshReceipt']=receipt;snapshot['refresh']=receipt
  save(feed/'current.json',snapshot);save(path,db)
  return snapshot
 receipt=None
 current_ids=[row['id'] for row in rows]
 if refresh_req:
  errors=current_errors()
  receipt={'id':refresh_req['id'],'requestId':refresh_req['id'],'requestedAt':refresh_req.get('requestedAt') or '','startedAt':stamp(int(start)),'completedAt':stamp(int(time.time())),'status':'partial' if errors else 'success','errors':errors,'failedSources':list(errors),'refreshedSources':refreshed_sources,'newIds':[i for i in current_ids if i not in previous_ids],'itemCount':len(rows),'updatedAt':snapshot_updated_at()}
 snap(receipt=receipt);publish()
 db['_snapshot_ids']=current_ids
 if receipt is not None:db['refresh_receipt']=receipt
 save(path,db)
 if refresh_req:ack_refresh_request(refresh_req)
 if queue and any(x.get('_src') and not x.get('image') for x in rows):
  with cf.ThreadPoolExecutor(5) as pool:list(pool.map(image,[x for x in rows if x.get('_src') and not x.get('image')][:36]))
  snap(receipt);publish()
 m.unlink(missing_ok=True)
 print('snapshot',len(rows),'images',sum(bool(x['image']) for x in rows),'titles',sum(bool(x.get('titleZh')) for x in rows),'summaries',sum(bool(x.get('summary')) for x in rows),flush=True)
if __name__=='__main__':
 assert_delivery_scope();feed.mkdir(parents=True,exist_ok=True);main()

import ast
import contextlib
import datetime as dt
import errno
import http.server
import io
import json
import pathlib
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch

import collect as c
import file_lock


# Disallow all SSH or child process delivery from unit tests.
def setUpModule():
 global blocked
 blocked=patch.object(c.subprocess,'run',side_effect=AssertionError('unexpected subprocess'));blocked.start()
def tearDownModule():blocked.stop()
class Feed(unittest.TestCase):
 def test_never_publish_fixtures(self):
  with tempfile.TemporaryDirectory() as t,patch.object(c,'feed',pathlib.Path(t)),patch.object(c.subprocess,'run') as send:
   for action in [c.publish,c.read_refresh_request,lambda:c.ack_refresh_request({})]:
    with self.assertRaises(RuntimeError):action()
   send.assert_not_called()
 def test_url(self):
  for u in ['javascript:alert(1)','https://localhost:8288','https://foo.com@localhost/','data:xxx','//example.com/','http://good.example\\evil']:self.assertFalse(c.link(u),u)
 def test_text(self):
  self.assertEqual(c.plain('<b>保留</b><script>bad</script><style>.a{}</style><iframe>bad</iframe>'),'**保留**')
 def test_markdown_images_are_preserved_and_unsafe_images_removed(self):
  out=c.plain('<p>开头</p><img alt="示意图" src="https://cdn.example.com/a.png"><p>结尾</p><img src="http://192.168.1.1/x.png"><img src="https://user:pass@example.com/x.png">')
  self.assertIn('开头',out);self.assertIn('![示意图](https://cdn.example.com/a.png)',out);self.assertIn('结尾',out)
  self.assertNotIn('192.168.1.1',out);self.assertNotIn('user:pass',out)
 def test_unsafe_thumbnail(self):
  with patch.object(c.socket,'getaddrinfo',return_value=[(0,0,0,0,('192.168.1.1',443))]),patch.object(c.subprocess,'run') as f:
   c.image({'id':'bad','_src':'https://invalid.example.com/data'});f.assert_not_called()
 def test_retry_keeps_cache(self):
  slot=int(dt.datetime(2026,12,23,10,0,tzinfo=dt.timezone(dt.timedelta(hours=8))).timestamp())
  with patch.object(c,'now',slot),tempfile.TemporaryDirectory() as t,patch.object(c,'root',pathlib.Path(t)),patch.object(c,'feed',pathlib.Path(t)),patch.object(c,'feeds',[('source',c.A,15,'https://invalid.example.org')]),patch.object(c,'sys',argv=['collect.py']),patch.object(c,'pull',return_value=('source',[],'timeout')),patch.object(c,'publish'):
   pk=c.root/'sources.json';data=c.item('source',c.A,'test','https://invalid.example.org/page',c.stamp(slot-1000));data['checked']=slot;c.save(pk,{'source':{'time':slot-1000,'ok':slot-1000,'rows':[data]}});c.main();r=c.load(c.feed/'current.json');self.assertEqual(r['updatedAt'],c.stamp(slot-1000));self.assertEqual(r['errors'],['source']);self.assertEqual(r['items'][0]['id'],data['id'])
 def test_beijing_collection_schedule(self):
  tz=dt.timezone(dt.timedelta(hours=8))
  allowed=[(0,0),(4,0),(8,0),(9,0),(10,0),(10,30),(11,0),(11,30),(12,0),(12,30),(13,0),(13,30),(14,0),(14,30),(15,0),(15,30),(16,0),(16,30),(17,0),(19,0),(21,0)]
  for h,m in allowed:
   ts=int(dt.datetime(2026,12,23,h,m,tzinfo=tz).timestamp());self.assertTrue(c.is_collection_time(ts),(h,m));self.assertTrue(c.collection_slot(ts))
  for h,m in [(0,30),(1,0),(3,30),(4,30),(5,0),(7,30),(8,30),(9,30),(10,15),(10,45),(16,45),(17,30),(18,0),(20,0),(21,30),(22,0),(23,59)]:
   ts=int(dt.datetime(2026,12,23,h,m,tzinfo=tz).timestamp());self.assertFalse(c.is_collection_time(ts),(h,m));self.assertEqual(c.collection_slot(ts),'')
  # UTC date differs from Beijing date.
  self.assertTrue(c.is_collection_time(int(dt.datetime(2026,12,22,16,0,tzinfo=dt.timezone.utc).timestamp())))  # noqa: UP017
 def test_auto_collection_gated_by_beijing_schedule_and_manual_bypasses(self):
  tz=dt.timezone(dt.timedelta(hours=8))
  off=int(dt.datetime(2026,12,23,3,0,tzinfo=tz).timestamp())
  on=int(dt.datetime(2026,12,23,10,0,tzinfo=tz).timestamp())
  row=c.item('source',c.A,'新文章','https://example.org/new',c.stamp(off-100));row['checked']=off
  with tempfile.TemporaryDirectory() as t:
   root=pathlib.Path(t)/'state';feed=pathlib.Path(t)/'feed';root.mkdir();feed.mkdir()
   with patch.object(c,'sys',argv=['collect.py','--tick']),patch.object(c,'root',root),patch.object(c,'feed',feed),patch.object(c,'feeds',[('source',c.A,15,'https://example.org/feed')]),patch.object(c,'read_refresh_request',return_value=None),patch.object(c,'ack_refresh_request') as ack,patch.object(c,'publish'),patch.object(c,'pull',return_value=('source',[row],'')) as pull:
    with patch.object(c,'now',off):
     c.run_cycle()
     pull.assert_not_called()
     self.assertFalse((feed/'current.json').exists())
    with patch.object(c,'now',on):
     c.run_cycle()
     self.assertEqual(pull.call_count,1)
     self.assertTrue((feed/'current.json').exists())
     c.run_cycle()
     self.assertEqual(pull.call_count,1)
    self.assertEqual(c.load(root/'sources.json').get('_collect_slot'),'2026-12-23 10:00')
    req={'id':'rf_night','requestId':'rf_night','requestedAt':c.stamp(off-5),'raw':'{"id":"rf_night"}'}
    with patch.object(c,'now',off):
     with patch.object(c,'read_refresh_request',return_value=None):
      c.run_cycle();self.assertEqual(pull.call_count,1)
     with patch.object(c,'read_refresh_request',return_value=req):
      c.run_cycle()
      self.assertEqual(pull.call_count,2)
      ack.assert_called_once()
 def test_collector_never_calls_ai(self):
  self.assertFalse(hasattr(c,'ai'));self.assertFalse(hasattr(c,'enrich'))
  response={'results':[{'title':f'新闻{i}','url':f'https://example.org/{i}','content':'内容','publishedDate':'2026-12-23T00:00:00Z'} for i in range(6)]}
  with tempfile.TemporaryDirectory(),patch.dict(c.os.environ,{'WB_SEARCH_URL':'https://search.example.test/search'}),patch.object(c,'now',int(dt.datetime(2026,12,23,10,0,tzinfo=dt.timezone(dt.timedelta(hours=8))).timestamp())),patch.object(c,'requests') as req:
   req.get.return_value.json.return_value=response
   name,rows,err=c.pull(('主动搜索',c.A,480,''))
   self.assertEqual((name,err),('主动搜索',''))
   self.assertEqual(len(rows),4)
   req.get.assert_called_once();req.post.assert_not_called();req.Session.assert_not_called()
 def test_formats(self):
  self.assertTrue(c.date('Sat, 19 Dec 2026 05:53:10 GMT'));self.assertTrue(c.date('2026-12-19T05:53:10Z'))
 def test_parse_refresh_request_json_and_legacy(self):
  req=c.parse_refresh_request('{"id":"rf_abc","requestedAt":"2026-12-19T01:02:03.000Z"}\n')
  self.assertEqual(req['id'],'rf_abc');self.assertEqual(req['requestId'],'rf_abc');self.assertEqual(req['requestedAt'],'2026-12-19T01:02:03.000Z')
  legacy=c.parse_refresh_request('2026-12-19T01:02:03.000Z\n')
  self.assertTrue(legacy['id']);self.assertEqual(legacy['requestedAt'],'2026-12-19T01:02:03.000Z')
  self.assertIsNone(c.parse_refresh_request('  \n'))
 def test_refresh_receipt_published_after_snapshot_and_not_swallowed(self):
  with tempfile.TemporaryDirectory() as t:
   root=pathlib.Path(t)/'state';feed=pathlib.Path(t)/'feed';root.mkdir();feed.mkdir()
   row=c.item('source',c.A,'新文章','https://example.org/new',c.stamp(c.now));row['checked']=c.now;row['titleZh']='新文章'
   req={'id':'rf_1','requestId':'rf_1','requestedAt':c.stamp(c.now-5),'raw':'{"id":"rf_1"}'}
   c.save(root/'sources.json',{'manual':c.now-10,'source':{'time':c.now-100,'ok':c.now-100,'rows':[]}})
   events=[]
   def fake_publish():
    events.append('publish')
    snapshot=c.load(feed/'current.json')
    self.assertIsInstance(snapshot,dict)
    self.assertFalse(ack.called)
   with patch.object(c.sys,'argv',['collect.py','--tick']),patch.object(c,'root',root),patch.object(c,'feed',feed),patch.object(c,'feeds',[('source',c.A,15,'https://example.org/feed')]),patch.object(c,'read_refresh_request',return_value=req),patch.object(c,'ack_refresh_request') as ack,patch.object(c,'publish',side_effect=fake_publish),patch.object(c,'pull',return_value=('source',[row],'')) as pull:
    c.run_cycle()
    pull.assert_called_once()
    self.assertGreaterEqual(len(events),1)
    ack.assert_called_once()
    self.assertEqual(ack.call_args[0][0]['id'],'rf_1')
   snapshot=c.load(feed/'current.json')
   receipt=snapshot['refreshReceipt']
   self.assertEqual(receipt['requestId'],'rf_1');self.assertEqual(snapshot['refresh']['requestId'],'rf_1')
   self.assertEqual(receipt['status'],'success');self.assertEqual(receipt['requestedAt'],req['requestedAt'])
   self.assertIn(row['id'],receipt['newIds']);self.assertEqual(receipt['updatedAt'],snapshot['updatedAt'])
 def test_interrupted_refresh_retries_same_request(self):
  with tempfile.TemporaryDirectory() as t:
   root=pathlib.Path(t)/'state';feed=pathlib.Path(t)/'feed';root.mkdir();feed.mkdir()
   row=c.item('source',c.A,'重试文章','https://example.org/retry',c.stamp(c.now));row['checked']=c.now;row['titleZh']='重试文章'
   req={'id':'rf_retry','requestId':'rf_retry','requestedAt':c.stamp(c.now-5),'raw':'{"id":"rf_retry"}'}
   c.save(root/'sources.json',{'source':{'time':c.now-100,'ok':c.now-100,'rows':[]}})
   with patch.object(c.sys,'argv',['collect.py','--tick']),patch.object(c,'root',root),patch.object(c,'feed',feed),patch.object(c,'feeds',[('source',c.A,15,'https://example.org/feed')]),patch.object(c,'read_refresh_request',return_value=req),patch.object(c,'ack_refresh_request') as ack,patch.object(c,'pull',return_value=('source',[row],'')):
    with patch.object(c,'publish',side_effect=RuntimeError('network down')),self.assertRaises(RuntimeError):c.run_cycle()
    self.assertFalse(ack.called)
    self.assertNotIn('refresh_receipt',c.load(root/'sources.json'))
    with patch.object(c,'publish') as retried:c.run_cycle()
    retried.assert_called()
    self.assertEqual(ack.call_count,1)
    snapshot=c.load(feed/'current.json')
    self.assertEqual(snapshot['refreshReceipt']['requestId'],'rf_retry')
 def test_partial_failure_receipt_and_consistent_cooldown(self):
  self.assertEqual(c.DEFAULT_REFRESH_COOLDOWN_MS,120000)
  with patch.dict(c.os.environ,{'NEWS_REFRESH_COOLDOWN_MS':'45000'}):
   self.assertEqual(c.refresh_cooldown_ms(),45000)
  with tempfile.TemporaryDirectory() as t:
   root=pathlib.Path(t)/'state';feed=pathlib.Path(t)/'feed';root.mkdir();feed.mkdir()
   req={'id':'rf_partial','requestId':'rf_partial','requestedAt':c.stamp(c.now-5),'raw':'{"id":"rf_partial"}'}
   old=c.item('source',c.A,'旧文章','https://example.org/old',c.stamp(c.now-1000));old['checked']=c.now;old['titleZh']='旧文章'
   c.save(root/'sources.json',{'source':{'time':c.now-100,'ok':c.now-100,'rows':[old]}})
   with patch.object(c.sys,'argv',['collect.py','--tick']),patch.object(c,'root',root),patch.object(c,'feed',feed),patch.object(c,'feeds',[('source',c.A,15,'https://example.org/feed')]),patch.object(c,'read_refresh_request',return_value=req),patch.object(c,'ack_refresh_request') as ack,patch.object(c,'publish'),patch.object(c,'pull',return_value=('source',[],'timeout')):
    c.run_cycle()
    self.assertEqual(ack.call_count,1)
   snapshot=c.load(feed/'current.json')
   self.assertEqual(snapshot['refreshReceipt']['status'],'partial')
   self.assertEqual(snapshot['refreshReceipt']['failedSources'],['source'])
   self.assertEqual(snapshot['errors'],['source'])


class StdlibParserFallbackTest(unittest.TestCase):
 def test_html_markdown_structures_and_safety(self):
  self.assertEqual(c.plain('<ul><li>one<li>two <b>bold</b></ul><ol><li>first</li><li>second</li></ol>'),'- one\n- two **bold**\n\n1. first\n2. second')
  self.assertEqual(c.plain('<a href="https://example.com/a">link</a> <a href="javascript:alert(1)">bad</a>'),'[link](https://example.com/a) bad')
  self.assertEqual(c.plain('<div>a<script>x</script>tail</div><svg><circle/></svg>svg<noscript>ns</noscript><form>f</form>end'),'atail\n\nsvgend')
  out=c.plain('<pre><code>a < b &amp; c\nline2</code></pre><p>x <code>y`z</code> tail</p>')
  self.assertIn('```\na < b & c\nline2\n```',out)
  self.assertEqual(c.plain('<p><code>plaincode</code></p>'),'`plaincode`')
  self.assertEqual(c.plain('<p>unclosed <b>bold <i>italic</p>'),'unclosed **bold *italic***')
  self.assertEqual(len(c.plain('x'*34000)),32000)
 def test_rss_namespaced_parsing_and_dtd_rejection(self):
  rss_xml=b'<?xml version="1.0" encoding="UTF-8"?><rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:media="http://search.yahoo.com/mrss/"><channel><title>T</title><item><title>One &amp; More</title><link>https://example.org/news/1</link><pubDate>Fri, 31 Dec 2026 03:00:00 GMT</pubDate><description><![CDATA[<p>sum</p>]]></description><content:encoded><![CDATA[<p>body</p>]]></content:encoded><media:thumbnail url="https://cdn.example.com/t.jpg"/></item><item><title>Two</title><link href="https://example.org/news/2"/><summary>sum2</summary></item></channel></rss>'
  with patch.object(c,'fetch',return_value=rss_xml):
   rows=c.rss('Feed',c.A,'https://example.org/feed',8)
   self.assertEqual(len(rows),2)
   self.assertEqual(rows[0]['title'],'One & More')
   self.assertEqual(rows[0]['url'],'https://example.org/news/1')
   self.assertEqual(rows[0]['_src'],'https://cdn.example.com/t.jpg')
   self.assertEqual(rows[1]['url'],'https://example.org/news/2')
   self.assertEqual(len(c.rss('Feed',c.A,'https://example.org/feed',1)),1)
  atom_xml=b'<feed xmlns="http://www.w3.org/2005/Atom"><entry><title>Atom</title><link rel="alternate" href="https://example.org/atom/1"/><updated>2026-12-31T03:00:00Z</updated><summary>a</summary></entry></feed>'
  with patch.object(c,'fetch',return_value=atom_xml):
   arows=c.rss('Atom',c.A,'https://example.org/atom',5)
   self.assertEqual(len(arows),1);self.assertEqual(arows[0]['url'],'https://example.org/atom/1')
  bad_xml=b'<?xml version="1.0"?><!DOCTYPE rss [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><rss><channel><item><title>&xxe;</title></item></channel></rss>'
  with patch.object(c,'fetch',return_value=bad_xml),self.assertRaises(ValueError):
   c.rss('Evil',c.A,'https://example.org/evil',5)
 def test_rss_gbk_gb2312_gb18030_and_utf8_bom(self):
  for label,codec in [('GBK','gbk'),('gb2312','gb2312'),('GB18030','gb18030')]:
   xml=f'<?xml version="1.0" encoding="{label}"?><rss version="2.0"><channel><title>中文源</title><item><title>科技中文标题{label}</title><link>https://example.org/{codec}</link><description><![CDATA[<p>摘要正文内容</p>]]></description></item></channel></rss>'.encode(codec)
   with patch.object(c,'fetch',return_value=xml):
    name,rows,err=c.pull(('Feed',c.A,60,'https://example.org/feed'))
    self.assertEqual((name,err,len(rows)),('Feed','',1),codec)
    self.assertEqual(rows[0]['title'],f'科技中文标题{label}')
    self.assertIn('摘要正文内容',rows[0]['excerpt'])
  bom_xml=b'\xef\xbb\xbf'+('<?xml version="1.0" encoding="UTF-8"?><rss><channel><item><title>带BOM标题</title><link>https://example.org/bom</link></item></channel></rss>').encode()
  with patch.object(c,'fetch',return_value=bom_xml):
   rows=c.rss('Bom',c.A,'https://example.org/bom',5)
   self.assertEqual(len(rows),1);self.assertEqual(rows[0]['title'],'带BOM标题')
  corrupt=b'<?xml version="1.0" encoding="GBK"?><rss><channel><item><title>bad\xff\xff</title></item></channel></rss>'
  with self.assertRaises(ValueError):c._parse_xml(corrupt)
  dtd_gbk=('<?xml version="1.0" encoding="GBK"?><!DOCTYPE rss [<!ENTITY x "y">]><rss><channel><item><title>中文</title></item></channel></rss>').encode('gbk')
  with self.assertRaises(ValueError):c._parse_xml(dtd_gbk)
 def test_import_and_run_without_third_party_packages(self):
  script="""
import sys
class Blocker:
 def find_spec(self, fullname, path=None, target=None):
  if fullname.split('.')[0] in ('lxml', 'PIL', 'requests'):
   raise ModuleNotFoundError('blocked third-party import: ' + fullname)
  return None
sys.meta_path.insert(0, Blocker())
import collect as c
assert c.requests is None and c.Image is None
assert c.plain('<p>ok <b>fine</b></p><script>bad()</script>') == 'ok **fine**'
c.fetch = lambda u: b"<rss><channel><item><title>T1</title><link>https://example.org/1</link><description>d</description></item></channel></rss>"
rows = c.rss('S', c.A, 'https://example.org/feed', 5)
assert len(rows) == 1 and rows[0]['title'] == 'T1'
c.image({'id': 'x', '_src': ''})
"""
  # setUpModule blocks subprocess.run only; Popen runs a clean stdlib-only interpreter.
  proc=subprocess.Popen([sys.executable,'-B','-c',script],cwd=str(pathlib.Path(c.__file__).resolve().parent),stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True)
  out,err=proc.communicate(timeout=20)
  self.assertEqual(proc.returncode,0,out+'\n'+err)
 def test_stdlib_urllib_fallback_fetch_and_search(self):
  feed_bytes=b'<rss><channel><item><title>U1</title><link>https://example.org/u1</link><description>d</description></item></channel></rss>'
  search_bytes=json.dumps({'results':[{'title':'S1','url':'https://example.org/s1','content':'c','publishedDate':'2026-12-31T00:00:00Z'}]}).encode()
  big_payload=b'x'*(5_600_000)
  class Handler(http.server.BaseHTTPRequestHandler):
   def log_message(self,*args):
    return
   def do_GET(self):
    if self.path=='/feed':
     self.send_response(200);self.end_headers();self.wfile.write(feed_bytes)
    elif self.path.startswith('/search'):
     self.send_response(200);self.end_headers();self.wfile.write(search_bytes)
    elif self.path=='/redirect':
     self.send_response(302);self.send_header('Location','/feed');self.end_headers()
    elif self.path=='/missing':
     self.send_response(404);self.end_headers()
    elif self.path=='/big':
     self.send_response(200);self.end_headers()
     try:self.wfile.write(big_payload)
     except (BrokenPipeError,ConnectionResetError):return
    else:
     self.send_response(500);self.end_headers()
  srv=http.server.ThreadingHTTPServer(('127.0.0.1',0),Handler)
  thread=threading.Thread(target=srv.serve_forever,daemon=True);thread.start()
  base=f'http://127.0.0.1:{srv.server_address[1]}'
  try:
   with patch.object(c,'requests',None):
    self.assertEqual(c.fetch(base+'/feed'),feed_bytes)
    for path,code in [('/redirect','http302'),('/missing','http404'),('/big','size')]:
     with self.assertRaises(ValueError) as ctx:c.fetch(base+path)
     self.assertEqual(str(ctx.exception),code)
    with patch.dict(c.os.environ,{'WB_SEARCH_URL':base+'/search'}):
     name,rows,err=c.pull(('主动搜索',c.A,480,''))
     self.assertEqual((name,err,len(rows)),('主动搜索','',1));self.assertEqual(rows[0]['title'],'S1')
  finally:
   srv.shutdown();srv.server_close();thread.join(2)


class FileLockRegression(unittest.TestCase):
    def test_nonblocking_rejects_and_blocking_waits_until_release(self):
        with tempfile.TemporaryDirectory() as t:
            path = pathlib.Path(t) / "lock"
            holder = path.open("w", encoding="utf-8")
            waiter_acquired = threading.Event()
            errors = []

            def waiter():
                try:
                    with path.open("a", encoding="utf-8") as handle:
                        file_lock.acquire_exclusive(handle, blocking=True)
                        waiter_acquired.set()
                        file_lock.release(handle)
                except OSError as exc:
                    errors.append(exc)

            file_lock.acquire_exclusive(holder, blocking=False)
            thread = None
            released = False
            try:
                with path.open("a", encoding="utf-8") as other, self.assertRaises(BlockingIOError):
                    file_lock.acquire_exclusive(other, blocking=False)
                thread = threading.Thread(target=waiter)
                thread.start()
                self.assertFalse(waiter_acquired.wait(0.15))
                file_lock.release(holder)
                released = True
                self.assertTrue(waiter_acquired.wait(2))
                thread.join(2)
                self.assertFalse(thread.is_alive())
                self.assertEqual(errors, [])
            finally:
                if not released:
                    file_lock.release(holder)
                holder.close()
                if thread is not None:
                    thread.join(2)

    def test_collect_main_refuses_when_lock_held(self):
        with tempfile.TemporaryDirectory() as t:
            root = pathlib.Path(t)
            with patch.object(c, "root", root), (root / "lock").open("w", encoding="utf-8") as held:
                file_lock.acquire_exclusive(held, blocking=False)
                try:
                    with self.assertRaises(BlockingIOError):
                        c.main()
                finally:
                    file_lock.release(held)

    def test_windows_msvcrt_backend_retries_and_maps_nonblocking_contention(self):
        class FakeMsvcrt:
            LK_NBLCK = 1
            LK_UNLCK = 2

            def __init__(self, busy_attempts):
                self.busy_attempts = busy_attempts
                self.calls = []

            def locking(self, fd, mode, nbytes):
                self.calls.append((mode, nbytes))
                if mode == self.LK_NBLCK and self.busy_attempts > 0:
                    self.busy_attempts -= 1
                    raise OSError(errno.EACCES, "locked")

        with tempfile.TemporaryDirectory() as t:
            path = pathlib.Path(t) / "lock"
            fake = FakeMsvcrt(busy_attempts=2)
            with (
                patch.object(file_lock, "fcntl", None),
                patch.object(file_lock, "msvcrt", fake),
                patch.object(file_lock.time, "sleep", return_value=None) as sleep,
                path.open("w", encoding="utf-8") as handle,
            ):
                file_lock.acquire_exclusive(handle, blocking=True)
                self.assertEqual(fake.calls, [(fake.LK_NBLCK, 1)] * 3)
                self.assertEqual(sleep.call_count, 2)
                file_lock.release(handle)
                self.assertEqual(fake.calls[-1], (fake.LK_UNLCK, 1))
            busy = FakeMsvcrt(busy_attempts=99)
            with (
                patch.object(file_lock, "fcntl", None),
                patch.object(file_lock, "msvcrt", busy),
                path.open("w", encoding="utf-8") as handle,
                self.assertRaises(BlockingIOError),
            ):
                file_lock.acquire_exclusive(handle, blocking=False)
            self.assertEqual(busy.calls, [(busy.LK_NBLCK, 1)])


@contextlib.contextmanager
def simulated_cp1252_locale():
    real_text_encoding = io.text_encoding

    def fake_text_encoding(encoding=None):
        return "cp1252" if encoding in (None, "locale") else real_text_encoding(encoding)

    with patch.object(io, "text_encoding", fake_text_encoding), patch("locale.getpreferredencoding", return_value="cp1252"):
        yield


def _has_utf8_encoding(call):
    enc = next((kw.value for kw in call.keywords if kw.arg == "encoding"), None)
    return isinstance(enc, ast.Constant) and enc.value == "utf-8"


def _literal_open_mode(call):
    func = call.func
    if isinstance(func, ast.Name) and func.id == "open":
        mode = next((kw.value for kw in call.keywords if kw.arg == "mode"), call.args[1] if len(call.args) > 1 else None)
        return mode.value if isinstance(mode, ast.Constant) and isinstance(mode.value, str) else "r"
    if isinstance(func, ast.Attribute) and isinstance(func.value, ast.Name) and func.value.id == "os" and func.attr == "fdopen":
        mode = next((kw.value for kw in call.keywords if kw.arg == "mode"), call.args[1] if len(call.args) > 1 else None)
        return mode.value if isinstance(mode, ast.Constant) and isinstance(mode.value, str) else "r"
    if isinstance(func, ast.Attribute) and func.attr == "open" and not (isinstance(func.value, ast.Name) and func.value.id in ("os", "Image")):
        mode = next((kw.value for kw in call.keywords if kw.arg == "mode"), call.args[0] if call.args else None)
        if isinstance(mode, ast.Constant) and isinstance(mode.value, str):
            return mode.value
        return None
    return None


class Utf8EncodingRegression(unittest.TestCase):
    def test_save_and_load_roundtrip_utf8_under_cp1252_locale(self):
        data = {"主动搜索": {"rows": [{"id": "r1", "title": "货币公开新闻", "body": "中文正文摘要"}]}}
        expected_bytes = json.dumps(data, ensure_ascii=False).encode("utf-8")
        with tempfile.TemporaryDirectory() as t, simulated_cp1252_locale():
            path = pathlib.Path(t) / "sources.json"
            path.write_bytes(expected_bytes)
            self.assertEqual(c.load(path), data)
            c.save(path, data)
            self.assertEqual(path.read_bytes(), expected_bytes)
            self.assertEqual(c.load(path), data)

    def test_all_news_reader_py_files_declare_utf8_for_text_io(self):
        base = pathlib.Path(c.__file__).resolve().parent
        py_files = sorted(base.glob("*.py"))
        expected = {
            "collect.py", "collect_local.py", "file_lock.py",
            "collect_test.py", "collect_local_test.py", "collect_local_cache_test.py",
            "collect_local_public_test.py", "collect_local_r2_test.py", "collect_local_recovery_test.py",
        }
        self.assertTrue(expected.issubset({p.name for p in py_files}))
        checked = 0
        for path in py_files:
            tree = ast.parse(path.read_text(encoding="utf-8"), filename=path.name)
            for call in (n for n in ast.walk(tree) if isinstance(n, ast.Call)):
                func = call.func
                if isinstance(func, ast.Attribute) and func.attr in ("read_text", "write_text"):
                    checked += 1
                    self.assertTrue(_has_utf8_encoding(call), f"{path.name}:{call.lineno} must pass encoding='utf-8'")
                    continue
                mode = _literal_open_mode(call)
                if mode is None or "b" in mode:
                    continue
                checked += 1
                self.assertTrue(_has_utf8_encoding(call), f"{path.name}:{call.lineno} text open mode={mode}")
        self.assertGreaterEqual(len(py_files), 9)
        self.assertGreaterEqual(checked, 40)


if __name__ == "__main__":
    unittest.main()

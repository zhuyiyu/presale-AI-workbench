import collect as c, tempfile, http.client, shutil, pathlib, unittest, sys, datetime as dt, json, errno, threading
import file_lock
from unittest.mock import patch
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
   pk=c.root/'sources.json';data=c.item('source',c.A,'test','https://invalid.example.org/page',c.stamp(slot-1000));data['checked']=slot;c.save(pk,{'source':dict(time=slot-1000,ok=slot-1000,rows=[data])});c.main();r=c.load(c.feed/'current.json');self.assertEqual(r['updatedAt'],c.stamp(slot-1000));self.assertEqual(r['errors'],['source']);self.assertEqual(r['items'][0]['id'],data['id'])
 def test_beijing_collection_schedule(self):
  tz=dt.timezone(dt.timedelta(hours=8))
  allowed=[(0,0),(4,0),(8,0),(9,0),(10,0),(10,30),(11,0),(11,30),(12,0),(12,30),(13,0),(13,30),(14,0),(14,30),(15,0),(15,30),(16,0),(16,30),(17,0),(19,0),(21,0)]
  for h,m in allowed:
   ts=int(dt.datetime(2026,12,23,h,m,tzinfo=tz).timestamp());self.assertTrue(c.is_collection_time(ts),(h,m));self.assertTrue(c.collection_slot(ts))
  for h,m in [(0,30),(1,0),(3,30),(4,30),(5,0),(7,30),(8,30),(9,30),(10,15),(10,45),(16,45),(17,30),(18,0),(20,0),(21,30),(22,0),(23,59)]:
   ts=int(dt.datetime(2026,12,23,h,m,tzinfo=tz).timestamp());self.assertFalse(c.is_collection_time(ts),(h,m));self.assertEqual(c.collection_slot(ts),'')
  # UTC date differs from Beijing date.
  self.assertTrue(c.is_collection_time(int(dt.datetime(2026,12,22,16,0,tzinfo=dt.timezone.utc).timestamp())))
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
    # Metadata persisted in sources.json keeps the slot idempotent.
    self.assertEqual(c.load(root/'sources.json').get('_collect_slot'),'2026-12-23 10:00')
    # Manual refresh works outside schedule.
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
  with tempfile.TemporaryDirectory() as t,patch.dict(c.os.environ,{'WB_SEARCH_URL':'https://search.example.test/search'}),patch.object(c,'now',int(dt.datetime(2026,12,23,10,0,tzinfo=dt.timezone(dt.timedelta(hours=8))).timestamp())),patch.object(c,'requests') as req:
   req.get.return_value.json.return_value=response
   name,rows,err=c.pull(('主动搜索',c.A,480,''))
   self.assertEqual((name,err),( '主动搜索',''))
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
   c.save(root/'sources.json',{'manual':c.now-10,'source':dict(time=c.now-100,ok=c.now-100,rows=[])})
   events=[]
   def fake_publish():
    events.append('publish')
    snapshot=c.load(feed/'current.json')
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
   c.save(root/'sources.json',{'source':dict(time=c.now-100,ok=c.now-100,rows=[])})
   with patch.object(c.sys,'argv',['collect.py','--tick']),patch.object(c,'root',root),patch.object(c,'feed',feed),patch.object(c,'feeds',[('source',c.A,15,'https://example.org/feed')]),patch.object(c,'read_refresh_request',return_value=req),patch.object(c,'ack_refresh_request') as ack,patch.object(c,'pull',return_value=('source',[row],'')):
    with patch.object(c,'publish',side_effect=RuntimeError('network down')):
     with self.assertRaises(RuntimeError): c.run_cycle()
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
   c.save(root/'sources.json',{'source':dict(time=c.now-100,ok=c.now-100,rows=[old])})
   with patch.object(c.sys,'argv',['collect.py','--tick']),patch.object(c,'root',root),patch.object(c,'feed',feed),patch.object(c,'feeds',[('source',c.A,15,'https://example.org/feed')]),patch.object(c,'read_refresh_request',return_value=req),patch.object(c,'ack_refresh_request') as ack,patch.object(c,'publish'),patch.object(c,'pull',return_value=('source',[],'timeout')):
    c.run_cycle()
    self.assertEqual(ack.call_count,1)
   snapshot=c.load(feed/'current.json')
   self.assertEqual(snapshot['refreshReceipt']['status'],'partial')
   self.assertEqual(snapshot['refreshReceipt']['failedSources'],['source'])
   self.assertEqual(snapshot['errors'],['source'])


class FileLockRegression(unittest.TestCase):
    def test_nonblocking_rejects_and_blocking_waits_until_release(self):
        with tempfile.TemporaryDirectory() as t:
            path = pathlib.Path(t) / "lock"
            holder = path.open("w")
            waiter_acquired = threading.Event()
            errors = []

            def waiter():
                try:
                    with path.open("a") as handle:
                        file_lock.acquire_exclusive(handle, blocking=True)
                        waiter_acquired.set()
                        file_lock.release(handle)
                except OSError as exc:
                    errors.append(exc)

            file_lock.acquire_exclusive(holder, blocking=False)
            thread = None
            released = False
            try:
                with path.open("a") as other, self.assertRaises(BlockingIOError):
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
            with patch.object(c, "root", root), (root / "lock").open("w") as held:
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
                path.open("w") as handle,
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
                path.open("w") as handle,
                self.assertRaises(BlockingIOError),
            ):
                file_lock.acquire_exclusive(handle, blocking=False)
            self.assertEqual(busy.calls, [(busy.LK_NBLCK, 1)])


if __name__ == "__main__":
    unittest.main()

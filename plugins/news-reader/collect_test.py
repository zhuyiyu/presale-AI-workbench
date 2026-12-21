import collect as c, tempfile, http.client, shutil, pathlib, unittest, sys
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
  with tempfile.TemporaryDirectory() as t,patch.object(c,'root',pathlib.Path(t)),patch.object(c,'feed',pathlib.Path(t)),patch.object(c,'feeds',[('source',c.A,15,'https://invalid.example.org')]),patch.object(c,'pull',return_value=('source',[],'timeout')),patch.object(c,'publish'):
   pk=c.root/'sources.json';data=c.item('source',c.A,'test','https://invalid.example.org/page',c.stamp(c.now-1000));data['checked']=c.now;c.save(pk,{'source':dict(time=c.now-1000,ok=c.now-1000,rows=[data])});c.main();r=c.load(c.feed/'current.json');self.assertEqual(r['updatedAt'],c.stamp(c.now-1000));self.assertEqual(r['errors'],['source']);self.assertEqual(r['items'][0]['id'],data['id'])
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
if __name__=='__main__':unittest.main()

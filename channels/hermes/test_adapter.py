"""Run under Hermes 1.0.6 with an isolated HOME. No real listener or model required."""
import asyncio,os,uuid
from worker import platform
from workdashboard.adapter import _valid_session,_valid_job_id
async def test():
    a=platform()
    try:await a.connect()
    except RuntimeError:pass
    else:raise AssertionError('wide gateway permitted')
    record=[]
    async def handle(event):
        record.append(event.source.chat_id)
        assert not (await a.send('b'*64,'invalid')).success
        return 'ok'
    setattr(handle,'wb_restricted',True)
    a.set_message_handler(handle)
    try:await a.connect()
    except RuntimeError:pass
    else:raise AssertionError('missing relay credential accepted')
    os.environ['WB_AGENT_KEY']=uuid.uuid4().hex
    event=asyncio.Event()
    job={'id':str(uuid.uuid4()),'session':'a'*64,'messages':[]}
    assert _valid_job_id(job['id']) and not _valid_job_id('bogus') and _valid_session(job['session']) and not _valid_session('wrong')
    async def post(url,payload,key,*,parse_json):
        if url.endswith('/take'):
            if record:await asyncio.sleep(300)
            return 200,job
        assert payload==dict(id=job['id'],session=job['session'],text='ok')
        event.set();return 200,None
    a._post_json=post
    assert await asyncio.wait_for(a.connect(),1)
    first=a._loop_task
    assert await a.connect(is_reconnect=True) and a._loop_task is first
    await asyncio.wait_for(event.wait(),2)
    assert record==['a'*64]
    assert not (await a.send('a'*64,'late')).success
    await a.disconnect();await a.disconnect();assert first.done() and a._session is None
    assert await a.connect(is_reconnect=True) and a._loop_task is not first
    await a.disconnect();print('Hermes registry, untrusted handler, key guard, one listener, session, reply, disconnect/reconnect PASS')
if __name__=='__main__':asyncio.run(test())

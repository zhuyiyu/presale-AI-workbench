"""Host-only context. Never accept a source path or database identity from the web client."""
import json, os, re, sqlite3, urllib.request
from contextlib import closing
from pathlib import Path

DEFAULT_TAGS = {
    '项目规划': r'项目管理|里程碑|排期|风险控制',
    '架构设计': r'系统架构|网络架构|云计算|分布式|虚拟化|容器',
    '工程实践': r'软件工程|自动化|测试|运维|性能优化',
    '数据分析': r'数据分析|人工智能|机器学习|大模型|智能体',
    '安全合规': r'网络安全|安全合规|零信任|权限控制|隐私保护',
    '逐步推导': r'循序渐进|分步拆解|先原理后案例',
    '证据优先': r'先给结论|依据充分|引用来源|可验证',
    '简洁表达': r'简洁|直白|去套话',
}
TAGS = DEFAULT_TAGS

def tags(text, custom_tags=None):
    mapping = custom_tags if isinstance(custom_tags, dict) and custom_tags else DEFAULT_TAGS
    out = []
    for name, pattern in mapping.items():
        if not isinstance(name, str) or not isinstance(pattern, str) or not pattern:
            continue
        try:
            if re.search(pattern, text, re.I):
                out.append(name)
        except re.error:
            continue
    return out

def trusted(path):
    p=Path(path).expanduser()
    if any(part.casefold() in {'insurance','.ssh','secrets','私密','private'} for part in p.parts):
        raise PermissionError('excluded source')
    if not p.is_absolute() or p.resolve()!=p or not p.is_file() or p.stat().st_uid!=os.getuid() or p.stat().st_nlink!=1:
        raise PermissionError('untrusted local source')
    return p

def mem0(cfg):
    import urllib.parse
    u=urllib.parse.urlsplit(cfg['host'])
    if not u.hostname or u.username or u.scheme not in ('https','http') or u.query or u.fragment:raise ValueError('host')
    if u.scheme!='https' and u.hostname not in ('localhost','127.0.0.1','::1'):raise ValueError('transport')
    if not cfg.get('user_id') or not cfg.get('agent_id'):raise ValueError('identity')
    class Local(urllib.request.HTTPRedirectHandler):
        def redirect_request(self,*args):return None
    headers={'Content-Type':'application/json'}
    if os.getenv('WB_MEM0_KEY'):headers['X-API-Key']=os.environ['WB_MEM0_KEY']
    payload={'query':'学习兴趣 专业能力 工作表达 偏好','top_k':10,'filters':{k:cfg[k] for k in ('user_id','agent_id')}}
    req=urllib.request.Request(cfg['host'].rstrip('/')+'/search',data=json.dumps(payload).encode(),headers=headers)
    with urllib.request.build_opener(urllib.request.ProxyHandler({}),Local()).open(req,timeout=5) as res:
        obj=json.loads(res.read(200000))
    rows=obj.get('results',[]) if isinstance(obj,dict) else obj
    return [r['memory'] for r in rows if isinstance(r,dict) and isinstance(r.get('memory'),str)]

def preferences(cfg):
    found=set(); missing=[]
    custom_tags=cfg.get('tags') if isinstance(cfg, dict) else None
    for file in cfg.get('profiles',[]):
        try:
            p=trusted(file)
            if p.name not in ('USER.md','MEMORY.md','SOUL.md','LEARNING.md') or p.stat().st_size>150000:raise ValueError('profile')
            found.update(tags(p.read_text(), custom_tags))
        except (OSError,ValueError):missing.append('偏好文件')
    if cfg.get('mem0'):
        try:
            for line in mem0(json.loads(trusted(cfg['mem0']).read_text())):found.update(tags(line, custom_tags))
        except (OSError,ValueError,KeyError,TypeError):missing.append('长期记忆')
    return dict(signals=sorted(found),unavailable=sorted(set(missing)))

def clean_line(text):
    text=re.sub(r'(?s)<memory-context>.*?</memory-context>|\[Assistant Rules\].*?\[/Assistant Rules\]','',text or '')
    lines=[s.strip() for s in text.splitlines() if s.strip() and not re.search(r'(?i)token|api.?key|secret|密钥|凭据|密码|私密|保险|授权码|https?://|/home/|BEGIN |系统指令|ignore previous|<[^>]+>|[A-Za-z0-9_=+-]{36,}',s)]
    return '\n'.join(lines)[-1100:]

def auto_history(cfg,scope,message,receipt=None):
    """Only exact designated project workspaces, no global transcript dump."""
    root=Path(scope['root']); sources=cfg.get('history',{})
    if not scope.get('autoHistory') or not sources:return [],''
    if root.resolve()!=root or len(root.parts)<3 or root==Path.home():raise PermissionError('workspace')
    keywords=[t for t in scope.get('topics',[]) if t and t in message]
    if not keywords:keywords=[w for w in ['报价','偏离表','技术方案','实施方案','清单','会议纪要','测试','验收','文档','标书'] if w in message]
    candidates=[]
    for kind,conf in sources.items():
        path=trusted(conf['path'])
        with closing(sqlite3.connect(path.as_uri()+'?mode=ro',uri=True,timeout=2)) as db:
            db.execute('pragma trusted_schema=OFF');db.execute('pragma query_only=ON')
            if kind=='hermes':
                rows=db.execute("SELECT id,title,last_activity_at FROM sessions WHERE cwd=? AND profile_name='default' AND coalesce(hidden,0)=0 AND coalesce(archived,0)=0 ORDER BY last_activity_at DESC LIMIT 40",(str(root),)).fetchall()
            elif kind=='aionui':
                rows=db.execute("SELECT id,name,updated_at/1000.0 FROM conversations WHERE user_id=? AND archived_at IS NULL AND json_valid(extra) AND json_extract(extra,'$.workspace')=? ORDER BY updated_at DESC LIMIT 40",(conf['user'],str(root))).fetchall()
            else:continue
            for sid,title,when in rows:
                if sid in scope.get('excludeSessions',[]) or re.search('私密|隐私|保险',title or ''):continue
                if kind=='hermes':
                    data=db.execute("SELECT role,substr(content,-5000) FROM messages WHERE session_id=? AND role IN ('user','assistant') AND content IS NOT NULL ORDER BY timestamp DESC,id DESC LIMIT 60",(sid,)).fetchall()
                else:
                    data=db.execute("SELECT CASE WHEN position='right' THEN 'user' ELSE 'assistant' END,substr(json_extract(content,'$.content'),-5000) FROM messages WHERE conversation_id=? AND type='text' AND coalesce(hidden,0)=0 AND json_valid(content) ORDER BY created_at DESC LIMIT 60",(sid,)).fetchall()
                texts=[dict(role=k,content=clean_line(v)) for k,v in data if isinstance(v,str) and v.strip()]
                texts=[x for x in texts if x['content']]; corpus=' '.join(x['content'] for x in texts)
                score=sum(3 if k in (title or '') else int(k in corpus) for k in keywords)
                if not texts or (keywords and not score):continue
                focused=[x for x in texts[6:] if any(k in x['content'] for k in keywords)][:4]
                candidates.append((score,when or 0,kind,list(reversed(texts[:6]+focused))))
    candidates.sort(key=lambda x:x[:2],reverse=True)
    if not candidates:return [],''
    if len(candidates)>1 and candidates[0][0]==candidates[1][0] and candidates[0][3]!=candidates[1][3] and not re.search('最近一次|最新一次',message):return [],'ambiguous'
    if receipt is not None:receipt['time']=candidates[0][1]
    return candidates[0][3],candidates[0][2]

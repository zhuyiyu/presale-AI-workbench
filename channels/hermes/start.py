import os,sys,subprocess,tempfile,yaml
from pathlib import Path
os.umask(0o077)
root=Path(__file__).resolve().parent
home=Path.home()
repo=(home/'.hermes/hermes-agent').resolve()
c=yaml.safe_load((home/'.hermes/config.yaml').read_text())
provider_name=os.environ.get('WB_MODEL_PROVIDER') or c.get('model',{}).get('provider') or ''
p=(c.get('providers') or {}).get(provider_name,{})
base_url=(os.environ.get('WB_MODEL_BASE_URL') or p.get('base_url') or '').rstrip('/')
api_key=(os.environ.get('WB_MODEL_KEY') or p.get('api_key') or '').strip()
model_name=(os.environ.get('WB_MODEL') or c.get('model',{}).get('default') or '').strip()
if not base_url or not api_key or not model_name:raise RuntimeError('missing model route config (WB_MODEL_BASE_URL/WB_MODEL_KEY/WB_MODEL)')
keys=Path(os.environ['WB_TEST_KEYS']) if '--local' in sys.argv else Path(os.environ.get('WB_CONFIG_DIR',str(home/'.config/presale-ai-workbench')))
key=(keys/'agent').read_text().strip()
if len(key)<32:raise RuntimeError('agent credential')
with tempfile.TemporaryDirectory(prefix='wb-run-',dir=os.environ.get('TMPDIR')) as d:
    sources_default=str((root/'learning-sources.example.json').resolve())
    env=dict(HOME=d,HERMES_HOME=d,TMPDIR=d,PATH='/usr/bin:/usr/sbin:/bin',PYTHONPATH=f'{repo}:{root}',WB_AGENT_KEY=key,WB_MODEL_BASE_URL=base_url,WB_MODEL_KEY=api_key,WB_MODEL=model_name,WB_USER_HOME=str(home),WB_LEARNING_SOURCES=os.environ.get('WB_LEARNING_SOURCES',sources_default),WB_AGENT_DRIVER=os.environ.get('WB_AGENT_DRIVER','hermes'),LANG='C.UTF-8',TZ=os.environ.get('TZ','UTC'),NO_PROXY='*')
    env['WB_RELAY_BASE_URL']=os.environ.get('WB_RELAY_BASE_URL','http://127.0.0.1:8081')
    sys.exit(subprocess.call([str(repo/'venv/bin/python'),'-B',str(root/'worker.py'),*sys.argv[1:]],cwd=d,env=env))

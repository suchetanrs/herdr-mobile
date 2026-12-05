# Archive / Restore, shared with my-spaces and the herdr-mobile bridge (visual only: archived things keep running).
# One file: {"version":1,"spaces":[space ids],"agents":[terminal addresses]} in ~/.local/state/herdr-mobile/archived.json
# (or $XDG_STATE_HOME/herdr-mobile/, or $HERDR_MOBILE_ARCHIVE_FILE). Last writer wins; written to a temp file, then renamed.
#   archive.py path | get | set space|agent <id> on|off
import os,sys,json,tempfile
def path():
    p=os.environ.get('HERDR_MOBILE_ARCHIVE_FILE','')
    if os.path.isabs(p): return p
    return os.path.join(os.environ.get('XDG_STATE_HOME') or os.path.expanduser('~/.local/state'),'herdr-mobile','archived.json')
def ids(v): return sorted({x for x in v if isinstance(x,str) and 0<len(x)<=200}) if isinstance(v,list) else []
def load(p):
    try:
        d=json.load(open(p))
        if d.get('version')==1: return {'version':1,'spaces':ids(d.get('spaces')),'agents':ids(d.get('agents'))}
    except Exception: pass
    return {'version':1,'spaces':[],'agents':[]}
a=sys.argv[1:]; p=path()
if a==['path']: os.makedirs(os.path.dirname(p),mode=0o700,exist_ok=True); print(p)
elif a==['get']: print(json.dumps(load(p)))
elif len(a)==4 and a[0]=='set' and a[1] in ('space','agent') and a[3] in ('on','off') and 0<len(a[2])<=200:
    os.makedirs(os.path.dirname(p),mode=0o700,exist_ok=True)
    d=load(p); k=a[1]+'s'; s=set(d[k])
    if a[3]=='on': s.add(a[2])
    else: s.discard(a[2])
    d[k]=sorted(s)
    fd,tmp=tempfile.mkstemp(prefix='.archived.json.',suffix='.tmp',dir=os.path.dirname(p))
    try:
        with os.fdopen(fd,'w') as f: f.write(json.dumps(d,separators=(',',':'))+'\n')
        os.replace(tmp,p)
    except Exception:
        os.unlink(tmp); raise
    print(json.dumps(d))
else:
    print('usage: archive.py path | get | set space|agent <id> on|off',file=sys.stderr); sys.exit(2)

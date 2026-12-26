import re
src=open("httpserver.go").read().split("\n")
fs=next(i for i,l in enumerate(src) if l.startswith("func (s *HTTPServer) Start(ctx context.Context) error {"))
fe=next(i for i in range(fs,len(src)) if src[i]=="}")
routes=re.findall(r'\{"(/[^"]*)", (true|false),', open("box_routes.go").read())
def serves(p):
    import posixpath
    p=posixpath.normpath("/"+p.lstrip("/"))
    return any(p==r or (pre=="true" and (p+"/").startswith(r)) for r,pre in routes)
drop_names=["s.finalizeMgr","s.startMachineActivityMonitor","SetDevBundleServerRef","s.register","s.mountConsoleEmbed","go s.runnerAuthHealthLoop","go s.codexCredentialKeepaliveLoop"]
i=fs+1; out=src[:fs+1]; kept=dropped=0; pend=[]
while i<fe:
    l=src[i]
    if l.strip()=="" or l.startswith("\t//"):
        pend.append(l); i+=1; continue
    j=i; depth=0
    while True:
        s=re.sub(r'"(\\.|[^"\\])*"|`[^`]*`|\'(\\.|[^\'\\])*\'',"",src[j]); s=re.sub(r'//.*',"",s)
        depth+=s.count("(")+s.count("{")+s.count("[")-s.count(")")-s.count("}")-s.count("]")
        if depth<=0: break
        j+=1
    block=src[i:j+1]; first=l.strip()
    keep=True
    m=re.match(r'mux\.Handle(Func)?\("([^"]*)"',first)
    if first.startswith("mux.Handle"):
        keep=bool(m) and serves(m.group(2))
    elif any(first.startswith(d) for d in drop_names):
        keep=False
    if keep:
        out+=pend+block; kept+=1
    else:
        dropped+=1
    pend=[]
    i=j+1
out+=pend+src[fe:]
t="\n".join(out)
t=t.replace("boxOnly(s.boxRemoteGate(s.browserShortcutOriginRouter(mux)))","boxOnly(s.boxRemoteGate(mux))")
t=t.replace("""		if s.projectPreviewMgr != nil {
			s.projectPreviewMgr.StopAll()
		}
		if s.validationMgr != nil {
			s.validationMgr.StopAll()
		}
""","")
open("httpserver.go","w").write(t)
print("kept",kept,"dropped",dropped)

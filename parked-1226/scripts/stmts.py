import sys,re
src=open(sys.argv[1]).read().split("\n")
start=int(sys.argv[2])-1; end=int(sys.argv[3])-1  # func line, closing brace line
def stmts():
    i=start+1; out=[]
    while i<end:
        line=src[i]
        if line.strip()=="" or line.startswith("\t//"):
            out.append(("blank",i,i)); i+=1; continue
        j=i; depth=0; instr=None
        while True:
            l=src[j]
            # crude bracket count ignoring strings
            s=re.sub(r'"(\\.|[^"\\])*"|`[^`]*`|\'(\\.|[^\'\\])*\'',"",l)
            s=re.sub(r'//.*',"",s)
            depth+=s.count("(")+s.count("{")+s.count("[")-s.count(")")-s.count("}")-s.count("]")
            if depth<=0: break
            j+=1
        out.append(("stmt",i,j)); i=j+1
    return out
for kind,a,b in stmts():
    if kind=="stmt": print(a+1,b+1,src[a].strip()[:110])

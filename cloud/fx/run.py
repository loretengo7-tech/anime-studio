# Each effect → GLM proposes an AE-faithful improvement as a unified diff → git apply in a worktree → tsc → keep or reject.
import re,json,subprocess,urllib.request,time,os,sys
REPO=os.getcwd(); SRC=REPO+'/source/src/lib/engine'
LOG=sys.stdout
def say(*a): print(*a,file=LOG,flush=True)
def glm(prompt):
  body=json.dumps({"model":"nvidia/nemotron-3-ultra-550b-a55b","max_tokens":16000,"messages":[{"role":"user","content":prompt}]}).encode()
  for a in range(60):
    try:
      r=urllib.request.urlopen(urllib.request.Request("https://integrate.api.nvidia.com/v1/chat/completions",body,{"Content-Type":"application/json","Authorization":"Bearer "+os.environ["NVIDIA_API_KEY"]}),timeout=900)
      return json.load(r)["choices"][0]["message"]["content"] or ""
    except urllib.error.HTTPError as e:
      t=e.read().decode()[:200]
      if e.code in (429,500,502,503) or '1305' in t: time.sleep(30); continue
      say('HTTP',e.code,t); return ''
    except Exception as e: say('ERR',e); time.sleep(30)
  return ''
RULES='''You improve ONE video effect of ANIME STUDIO (a web After Effects clone, WebGL1 / GLSL ES 1.00).
Goal: make it behave and look like the After Effects (or the named third-party plugin) equivalent: same parameter names, order, ranges and defaults as AE where they exist; better visual quality (smoother sampling, correct gamma/premultiplied alpha, no banding, no edge artifacts). Keep it real-time.
HARD RULES:
- Change ONLY the lines of this effect shown below. Keep every param "key" and uniform name that already exists (old projects use them); you may add params at the end and change labels, ranges, defaults.
- GLSL ES 1.00 only: loops need constant bounds, no dynamic indexing, declare float literals with a dot (1.0).
- If the effect is already good, answer exactly: NO_CHANGE
- Otherwise answer ONLY the full corrected version of the code block shown (the exact same lines, from the first to the last, with your changes), inside one ```ts block. No explanations.'''
def effects():
  out=[]
  for f in ['fxpack.ts','effects.ts']:
    L=open(f'{SRC}/{f}').read().split('\n')
    for i,l in enumerate(L):
      m=re.search(r"type: '([a-z0-9_]+)', name: '([^']+)'",l)
      if m: out.append((f,i,m.group(1),m.group(2)))
  return out
done=set(open('cloud/fx/done.txt').read().split()) if os.path.exists('cloud/fx/done.txt') else set()
N=0
T0=time.time()
for f,i,t,name in effects():
  if t in done: continue
  N+=1
  if N>int(os.environ.get('LIMIT','999')): break
  if t in done: continue
  L=open(f'{SRC}/{f}').read().split('\n')
  a,b=max(0,i-6),min(len(L),i+60)
  snippet='\n'.join(f'{L[k]}' for k in range(a,b))
  extra=''
  if f=='effects.ts':
    extra='\nNOTE: this file holds only the parameter definitions (the shader lives elsewhere): improve names/labels/ranges/defaults/description only, never add params.'
  p=f"{RULES}{extra}\n\nEffect: {name} ({t})\nFile: source/src/lib/engine/{f} (lines {a+1}-{b})\n```ts\n{snippet}\n```\nOnly the effect whose type is '{t}' may change."
  ans=glm(p)
  st='skip'
  if 'NO_CHANGE' in ans[:40]: st='nochange'
  else:
    d=re.search(r'```(?:ts|typescript)?\n([\s\S]*?)```',ans)
    if d and d.group(1).strip():
      orig=open(f'{SRC}/{f}').read()
      L2=orig.split('\n'); L2[a:b]=d.group(1).rstrip('\n').split('\n')
      open(f'{SRC}/{f}','w').write('\n'.join(L2))
      tsc=lambda: subprocess.run('npx tsc --noEmit -p . 2>&1 | grep -v "prisma" | grep "error TS"',shell=True,cwd=REPO+'/source',capture_output=True,text=True).stdout.strip()
      errs=tsc()
      if errs:
        ans2=glm(p+"\n\nYour previous answer:\n```ts\n"+d.group(1)+"```\nIt fails TypeScript with:\n"+errs[:1500]+"\nAnswer the fixed full block only, inside one ```ts block.")
        d2=re.search(r'```(?:ts|typescript)?\n([\s\S]*?)```',ans2)
        if d2 and d2.group(1).strip():
          L2=orig.split('\n'); L2[a:b]=d2.group(1).rstrip('\n').split('\n')
          open(f'{SRC}/{f}','w').write('\n'.join(L2)); errs=tsc()
      tc='0' if not errs else '1'
      types_ok=len(re.findall(r"type: '",'\n'.join(L2)))==len(re.findall(r"type: '",orig))
      if tc=='0' and types_ok:
        subprocess.run(['git','add','-A','source/src','cloud/fx']);subprocess.run(['git','commit','-qm',f'fx: {name} closer to AE (Nemotron draft)'],cwd=REPO); st='applied'
      else: open(f'{SRC}/{f}','w').write(orig); st='tsc_fail'
    else: st='bad_answer'
  say(t,st); open('cloud/fx/done.txt','a').write(t+'\n')
  if time.time()-T0>5*3600: break
say('ALL DONE')

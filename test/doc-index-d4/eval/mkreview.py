import json,random,re,os,sys
D='/private/tmp/claude-501/s/072697055761/scratchpad/d4'
drafts={q['id']:q for q in json.load(open(D+'/theme-drafts.json'))['questions']}
EXCL={'TH10','TH12','TH13','TH47','TH49','TH50','TH45','TH42','TH37'}
r=random.Random(20261222); out={}
for qid in sorted(drafts):
  if qid in EXCL: continue
  L=json.load(open(f'{D}/labels/{qid}.json'))
  ins=[str(x) for x in L['in']]; dbt=[str(x) for x in L.get('doubtful',[])]
  if not 3<=len(ins)<=30: continue
  pool=re.findall(r'^=== § (\S+)\.',open(f'{D}/pools/{qid}.txt').read(),re.M)
  outs=[p for p in pool if p not in ins and p not in dbt][:3]
  items=[('doubtful',x) for x in r.sample(dbt,min(8,len(dbt)))]+[('in',x) for x in r.sample(ins,3)]+[('out',x) for x in outs]
  r.shuffle(items); out[qid]={'q':drafts[qid]['q'],'criterion':drafts[qid]['criterion'],'check':[x for _,x in items],'_first':dict((x,l) for l,x in items)}
json.dump(out,open(D+'/review/_plan.json','w'),indent=1)
print(len(out), sum(len(v['check']) for v in out.values()))

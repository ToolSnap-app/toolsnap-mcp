import json,glob,collections
D='/private/tmp/claude-501/s/072697055761/scratchpad/d4'
plan=json.load(open(D+'/review/_plan.json')); rev={}
for f in glob.glob(D+'/review/out*.json'): rev.update(json.load(open(f)))
res={}; agree=collections.Counter(); tot=collections.Counter(); conf=collections.Counter()
for q,p in plan.items():
  r=rev.get(q); 
  if r is None: print('FALTA',q); continue
  d={'in_to_doubt':[],'out_to_doubt':[],'doubt_to_in':[],'doubt_to_out':[]}
  for s,first in p['_first'].items():
    v=r.get(s) or r.get('§'+s) or r.get(s.lower())
    if v is None: print('falta',q,s); continue
    tot[first]+=1; conf[(first,v)]+=1
    if first==v: agree[first]+=1
    if first=='in' and v!='in': d['in_to_doubt'].append(s)
    if first=='out' and v!='out': d['out_to_doubt'].append(s)
    if first=='doubtful' and v=='in': d['doubt_to_in'].append(s)
    if first=='doubtful' and v=='out': d['doubt_to_out'].append(s)
  res[q]=d
json.dump(res,open(D+'/review.json','w'),indent=1)
print('acuerdo',{k:f'{agree[k]}/{tot[k]}' for k in tot}); print(dict(conf))

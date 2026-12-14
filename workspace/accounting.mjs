// USD per million disjoint token classes, from the operator's 2026-12-14
// oh-my-cpa catalog. Apply prompt tiers per answer, never per chat.
const sol = [2,10,0.1,2.5,272000,4,15,0.2,5];
const rates = new Map([
  ['gpt-6.1-sol',sol],['gpt-6.2-sol',sol],['gpt-6-sol',[2,10,0.2,2.5,272000,4,15,0.4,5]],
  ['gpt-5.6-sol',[5.5,33,0.55,6.875,272000,11,49.5,1.1,13.75]],
  ['gpt-6-luna',[0.1,0.5,0.01,0.125,272000,0.2,0.75,0.02,0.25]],
  ['claude-haiku-5-5',[0.1,0.5,0.01,0.125,100000,0.5,2.5,0.05,0.625]],
  ['claude-sonnet-5-5',[2,10,0.1,2.5]],['claude-opus-5-5',[4,20,0.2,5]],
]);
export function account(previous, event) {
  const model=String(event.model??'unknown').slice(0,120), key=model.toLowerCase().replace(/^homelab\//,'');
  const rate=rates.get(key), counts=[event.input,event.output,event.cacheRead??0,event.cacheWrite??0];
  const valid=counts.every(n=>Number.isSafeInteger(n)&&n>=0);
  const tier=rate && counts[0]+counts[2]+counts[3]>=rate[4]?5:0;
  const reported=Number.isFinite(event.costUsd)&&event.costUsd>0;
  const local=/^glm-5\.3-flash(-single)?$/.test(key);
  const source=reported?'reported':local?'local':valid&&rate?'catalog':'unpriced';
  const nanos=reported?Math.round(event.costUsd*1e9):source==='catalog'?counts.reduce((sum,n,i)=>sum+n*Math.round(rate[tier+i]*1000),0):0;
  const ledger=previous?.ledger??{rows:[],legacy:!!previous?.totals};
  let row=ledger.rows.find(r=>r.model===model&&r.source===source&&r.tier===tier);
  if(!row){row={model,source,tier,answers:0,nanos:0};ledger.rows.push(row);}
  row.answers++;row.nanos+=nanos;
  return ledger;
}

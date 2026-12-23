/** Normalize only evidence advertised by the selected chat. A returned turn or
 * a successful tool is not a completed assignment. No history or tool payloads. */
export function workOverview(page) {
  if (!Array.isArray(page?.records)) return {status:'unavailable'};
  const tasks=[], seen=new Set();
  for(const record of page.records){
    if(!record || typeof record!=='object')continue;
    if(record.dispatchId){if(seen.has(record.dispatchId))continue;seen.add(record.dispatchId);}
    const d=record.dispatchStatus, plan=record.dispatchPlan ?? (record.dispatchId ? page.records.find(r=>r?.dispatchId===record.dispatchId && r.dispatchPlan)?.dispatchPlan : undefined);
    const steps=Array.isArray(plan?.steps)?plan.steps:[];
    const raw=record.jobState??record.state;
    const status=d?.holdCause==='ownership'||record.questions?.length?'needs_decision':
      d?.phase==='verified'?'verified':d?.phase==='executing'?'running':
      ['held','checking','retry','blocked','waiting','paused','cancelled','expired','stopped','unresolved'].includes(d?.phase)?d.phase:
      raw==='active'?'running':['open','queued','pending','returned','interrupted','blocked','failed','waiting','paused','running','scheduled','finished','stopped','ended'].includes(raw)?raw:'unknown';
    const item={task:String(plan?.title??record.goal??record.stepTitle??'').slice(0,160),status};
    if(steps.length){item.completed=steps.filter(s=>s?.state==='done').length;item.total=steps.length;}
    if(d?.automaticResume===false)item.automaticResume=false;
    if(d?.holdCause==='ownership')item.holdCause='ownership';
    if(Number.isSafeInteger(d?.assessmentStep)&&d.assessmentStep>0)item.step=d.assessmentStep;
    if(Number.isSafeInteger(d?.lastMilestoneAt))item.lastMilestoneAt=d.lastMilestoneAt;
    tasks.push(item);
  }
  return {status:tasks.length?'available':page.partial?'unavailable':'no_records',tasks:tasks.slice(0,12),more:tasks.length>12||page.total>page.records.length,...(page.partial?{partial:true}:{})};
}

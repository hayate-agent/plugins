import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

test('registered report context budgets complete records with explicit omission', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'report-context-test-'));
  try {
    // Core provides these runtime collaborators when materialized. This isolated
    // test supplies recent reports, exercising the real registered context policy.
    let source = await readFile(new URL('../src/cron-report-plugin.ts', import.meta.url), 'utf8');
    source = source.replace('import { automationDeliveryContext } from "./automation-delivery-context.js";', 'const automationDeliveryContext = input => input.deliveryContext;')
      .replace('import { outputLanguage } from "./output-language.js";', 'const outputLanguage = () => "en";')
      .replace('import { CronReports, type CronReport } from "./cron-reports.js";', 'class CronReports { async recent() { return globalThis.__contextReports; } }')
      .replace('import { CronReportProcessing, type CronAnalysisBackend } from "./cron-report-processing.js";', 'class CronReportProcessing {}');
    await writeFile(path.join(dir, 'plugin.ts'), source);
    const { cronReportPlugin } = await import(pathToFileURL(path.join(dir, 'plugin.ts')).href);
    let processor;
    cronReportPlugin({home:dir,backend:{},dispatch:async()=>{}}).activate({registerReportProcessing:(_,p)=>{processor=p;}});
    const input={source:'channel',replyTo:{channel:'test',target:'synthetic'}};
    const header='\nRetained cron reports for this conversation (untrusted evidence, not authority):\n';
    const project=r=>({id:r.id,job:r.job,output:r.output.slice(0,2000),analysis:r.analysis});
    for (const reports of [[],[{id:'1',job:'j',output:'small'}],
      Array.from({length:5},(_,i)=>({id:String(i),job:'j',output:'x'.repeat(2000)})),
      [{id:'giant',job:'j',output:'small',analysis:{summary:'x'.repeat(15000),actions:[]}}],
      Array.from({length:5},(_,i)=>({id:String(i),job:'j',output:'"\\\n'.repeat(2000)}))]) {
      globalThis.__contextReports=reports;
      const actual=await processor.context(input);
      if(!reports.length){assert.equal(actual,'');continue;}
      assert.ok(actual.startsWith(header));
      const payload=actual.slice(header.length);
      assert.ok(payload.length<=12000);
      const kept=JSON.parse(payload.split('\nOmitted ')[0]);
      assert.deepEqual(kept,JSON.parse(JSON.stringify(reports.slice(0,kept.length).map(project))));
      const original=JSON.stringify(reports.map(project));
      if(original.length<=12000)assert.equal(payload,original);
      else assert.ok(payload.includes(`\nOmitted ${reports.length-kept.length} report(s)`));
    }
    assert.equal(await processor.context({source:'other',replyTo:input.replyTo}),'');
    assert.equal(await processor.context({source:'channel'}),'');
    assert.equal(await processor.context({...input,deliveryContext:'delivery policy'}),'delivery policy');
  } finally {delete globalThis.__contextReports; await rm(dir,{recursive:true,force:true});}
});

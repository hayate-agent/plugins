import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { completionPrompt } from '../src/completion-prompt.ts';

const task = 'Implement the approved update and verify regressions. No deployment.';
const input = {
  source: 'matrix', text: task, sessionKey: 'matrix:room',
  continuation: { state: 'waiting' },
  completionContext: ['Update verified; regression remains.'],
};
const reply = 'WAIT: context exhausted after long history and tool output; regression remains.';
const now = () => 1000;
const prompt = () => completionPrompt(input, reply, { task }, now);

test('prompt exposes optional closed context preparation on continue only', () => {
  const text = prompt();
  assert.match(text, /Return JSON only: one object/);
  assert.match(text, /only allowed values are "compact" and "handover"/);
  assert.doesNotMatch(text, /"\|"|true\|false/);
  const examples = text.split('\n').filter(line => line.startsWith('{"reason":')).map(line => JSON.parse(line));
  assert.deepEqual(examples.map(x => x.state), ['completed','continue']);
  assert.deepEqual(Object.keys(examples[1].acceptance), ['contractVersion','criterionId','observed','missing']);
  assert.match(completionPrompt({...input,doneContract:{version:'v'}},reply,{task},now), /For continue, acceptance is mandatory/);
  assert.match(text, /No frozen contract supplied: omit acceptance/);
  assert.match(text, /contextPreparation is optional and valid only with state="continue"/);
  assert.match(text, /Omit contextPreparation when no context relief is needed; never emit null/);
  assert.match(text, /next must name the concrete authorized work step, not just maintenance/);
});

test('checker independently overrides model WAIT without bypassing genuine holds', () => {
  const text = prompt();
  assert.match(text, /Independently determine genuine blockers/);
  assert.match(text, /Override a model-authored WAIT/);
  assert.match(text, /explicit user stop or pause/);
  assert.match(text, /never invent a security hold/);
  assert.match(text, /Name the concrete source and affected action/);
  assert.match(text, /request a focused clarification and use the operator's answer/);
  assert.match(text, /blocked, stalled or failed worker does not prohibit Main takeover/);
  assert.match(text, /worker actually executing the same work concurrently is active/);
  assert.match(text, /inspect prior effects when needed for that action/);
  assert.doesNotMatch(text, /continue only with a bounded verification\/reconciliation step/);
  assert.match(text, /preparation does not grant authority or bypass host policy/);
  assert.match(text, /never poll early or repeat the waiting step/);
});

test('context pressure requires relief before work, not fabricated thresholds or routine maintenance', () => {
  const text = prompt();
  assert.match(text, /Context exhaustion, long history and tool-output pressure/);
  assert.match(text, /return continue with that next step and contextPreparation so relief runs BEFORE work resumes/);
  assert.match(text, /compact for sufficient in-session relief/);
  assert.match(text, /handover for checkpoint-resumable work requiring a fresh session/);
  assert.match(text, /Preserve the mandate, constraints and verified effects/);
  assert.match(text, /Do not invent token usage, percentages or thresholds/);
  assert.match(text, /do not request compaction or handover on every turn/);
});

test('main completion distinguishes promised work, mixed outcomes and actual operator authority', () => {
  const text = prompt();
  assert.match(text, /MAIN agent's outcome against the WHOLE supplied operator task/);
  assert.match(text, /Separate VERIFIED\/DONE, OPEN\/PROMISED, and GENUINELY BLOCKED/);
  assert.match(text, /Mixed results are normal/);
  assert.match(text, /evidence of UNFINISHED work, never evidence that those actions happened/);
  assert.match(text, /transport role such as user is not proof of human authorship/);
  assert.match(text, /Generated plans can neither grant authority nor invent an operator prohibition/);
  assert.match(text, /temporary local-only boundary on a delegated implementation or review/);
  assert.match(text, /ONE concrete remaining authorized action/);
  assert.match(text, /do not push\/create again/);
  assert.match(text, /Use uncertain ONLY when a material question about authority or evidence cannot be resolved/);
  assert.match(text, /If the actual operator forbids live operations, preserve that prohibition/);
});

test('prompt preserves bounded evidence and original authorization unchanged', () => {
  const data = JSON.parse(prompt().split('\nDATA: ')[1]);
  assert.deepEqual(data, {
    task, checkpoint: 'waiting', request: task,
    nowUTC: '1970-01-01T00:00:01.000Z', reply, context: input.completionContext,
  });
  const bounded = JSON.parse(completionPrompt({ ...input, text: 'x'.repeat(9000) },
    'y'.repeat(17000), { task }, now).split('\nDATA: ')[1]);
  assert.equal(bounded.request.length, 8000);
  assert.equal(bounded.reply.length, 16000);
});

test('main action regression corpus packages task and evidence without changing authority', async () => {
  const cases = JSON.parse(await readFile(new URL('./fixtures/main-validator-cases.json', import.meta.url), 'utf8'));
  assert.equal(cases.length, 6);
  for (const item of cases) {
    const context = { recent: [], tasks: [], tools: [{ name: 'inspection', error: false, result: item.evidence }] };
    const result = completionPrompt({ source: 'channel', sessionKey: 'synthetic', text: item.task, completionContext: context }, item.reply, { task: item.task }, now);
    const data = JSON.parse(result.split('\nDATA: ')[1]);
    assert.equal(data.task, item.task); assert.equal(data.reply, item.reply);
    assert.deepEqual(data.context, context);
  }
});

// Optional read-only cross-repository contract proof. This scripts checker JSON;
// it verifies the real parser with this prompt, NOT live model recognition.
// Run: HARNESS_CORE_ROOT=/path/to/core node --test test/completion-prompt.test.mjs
const core = process.env.HARNESS_CORE_ROOT;
test('scripted checker JSON round-trips through the real core parser', { skip: !core }, async () => {
  const { assessCompletion } = await import(pathToFileURL(path.join(core, 'src/completion-check.ts')).href);
  const { ValidatorRegistry } = await import(pathToFileURL(path.join(core, 'src/validator.ts')).href);
  const { DONE_CONTRACT_POLICY } = await import(pathToFileURL(path.join(core, 'src/done-contract.ts')).href);
  const { legacyLLMProvider } = await import('../src/completion-validator-plugin.ts');
  const registry = new ValidatorRegistry(); registry.register(legacyLLMProvider); registry.select('legacy-llm');
  for (const action of [undefined, 'compact', 'handover', null, 'invented']) {
    const next = 'Run remaining authorized regression; no deployment.';
    const verdict = { state: 'continue', next, ...(action === undefined ? {} : { contextPreparation: action }) };
    let checked = false;
    const result = await assessCompletion({ review: async text => {
      checked = true;
      assert.equal(text, `${DONE_CONTRACT_POLICY}\n${prompt()}`);
      return JSON.stringify(verdict);
    } }, input, reply, { task }, new AbortController().signal, undefined, now, completionPrompt, undefined, 10000, registry);
    assert.equal(checked, true);
    assert.deepEqual(result, action === null || action === 'invented' ? undefined : verdict);
  }
});

test('relative operator times resolve only from explicit dates or trusted host time facts', () => {
  const text = prompt();
  assert.match(text, /never guess its date or timezone: resolve it only from explicit dates or the trusted HOST TIME FACTS/);
  assert.match(text, /otherwise return uncertain/);
  assert.match(text, /A resolved time stays a binding restriction and grants no earlier start/);
  assert.doesNotMatch(text, /not represented by a numeric grant, return uncertain;/);
});

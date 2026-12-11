import assert from 'node:assert/strict';
import { test } from 'node:test';
import crypto from 'node:crypto';
import { stripTypeScriptTypes, syncBuiltinESMExports } from 'node:module';
import { readFileSync } from 'node:fs';
import { pruneToolResults } from '../src/tool-result-projector.ts';

// Verbatim src/tool-result-projector.ts from upstream commit
// a2449fa1849b3214ccd4df59d0ab9e94736400ed (repository LICENSE applies).
// A fixture keeps shallow clones and source archives independent of Git history.
const source = readFileSync(new URL('./fixtures/tool-result-projector-baseline.ts', import.meta.url), 'utf8');
const baseline = (await import(`data:text/javascript;base64,${Buffer.from(stripTypeScriptTypes(source)).toString('base64')}`)).pruneToolResults;
const policy = { enabled: true, proactivePruneTokens: 0, keepRecent: 6, minResultChars: 20, maxResultChars: 400 };
const messages = Array.from({ length: 20 }, (_, i) => ({ role: 'toolResult', toolCallId: `call-${i}`, toolName: 'read', content: [{ type: 'text', text: `duplicate-${i % 3}:` + '😀text'.repeat(200) }] }));

test('protected suffix avoids six hashes, retaining byte-identical projections', () => {
  const original = crypto.createHash;
  let calls = 0;
  crypto.createHash = (...args) => { calls++; return original(...args); };
  syncBuiltinESMExports();
  try {
    const before = baseline(messages, policy);
    assert.equal(calls, 20);
    calls = 0;
    assert.deepEqual(pruneToolResults(messages, policy), before);
    assert.equal(calls, 14);
  } finally { crypto.createHash = original; syncBuiltinESMExports(); }
});

test('321 boundary and mixed-content cases preserve results and input', () => {
  for (let i = 0; i < 321; i++) {
    const input = structuredClone(messages);
    if (i % 2) input[0].isError = true;
    if (i % 3) input[1].content = [{ type: 'image', data: 'opaque' }];
    if (i % 5) input[2].content = [{ type: 'text', text: 'short' }];
    if (i % 7) delete input[3].toolCallId;
    input.splice(4, 0, { role: 'assistant', content: 'unchanged' });
    const snapshot = structuredClone(input);
    const p = { ...policy, keepRecent: i % 23, maxResultChars: 100 + i, proactivePruneTokens: i % 11 === 0 ? 1e9 : 0 };
    const output = pruneToolResults(input, p);
    assert.deepEqual(output, baseline(input, p), `case ${i}`);
    assert.deepEqual(input, snapshot);
    for (const m of output) for (const part of Array.isArray(m.content) ? m.content : []) {
      if (part.type === 'text') assert.ok(part.text.isWellFormed());
    }
  }
  assert.equal(pruneToolResults(messages, { ...policy, enabled: false }), messages);
  assert.equal(pruneToolResults(messages, { ...policy, keepRecent: 20 }), messages);
});

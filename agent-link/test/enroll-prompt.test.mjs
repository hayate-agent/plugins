import test from 'node:test';
import assert from 'node:assert/strict';
import { AGENT_TYPES, enrollmentPrompt } from '../enroll-prompt.mjs';
const input = { name: 'kalliope-7.3', endpoint: 'https://dash.example.org', code: 'PRIVATE_TEST_CODE', expiresAt: 2000000000000 };
test('all agent types get complete distinct self-setup prompts', () => {
 assert.deepEqual(AGENT_TYPES, ['hayate', 'pi', 'hermes']);
 for (const agentType of AGENT_TYPES) {
  const prompt = enrollmentPrompt({ ...input, agentType });
  for (const value of [input.name, input.endpoint, input.code, new Date(input.expiresAt).toISOString()]) assert.ok(prompt.includes(value));
  assert.match(prompt, /approval/i); assert.match(prompt, /expired/);
 }
 assert.equal(enrollmentPrompt(input), enrollmentPrompt({ ...input, agentType: 'hayate' }));
 assert.throws(() => enrollmentPrompt({ ...input, agentType: 'unknown' }));
 const hermes = enrollmentPrompt({ ...input, agentType: 'hermes' });
 assert.match(hermes, /hermes:pair.*--code-stdin/); assert.match(hermes, /hermes:service -- install/);
 assert.match(hermes, /transport "canonical"/); assert.match(hermes, /profile/);
 assert.match(hermes, /not manual configuration homework/); assert.match(hermes, /Keep attach tickets private/);
 assert.doesNotMatch(hermes, /192\.168\.|kalliope-7-3/);
 assert.doesNotMatch(hermes, /Call `plugin_agent_link_connect`/);
 const hayate = enrollmentPrompt(input);
 assert.ok(hayate.includes('/component install agent-link latest relay=https://dash.example.org'), 'operator gets the exact install command');
 assert.match(hayate, /\/sudo/); assert.match(hayate, /\/restart/);
 assert.match(hayate, /Do not edit plugin configuration files yourself/);
 assert.doesNotMatch(hayate, /agent-link-outbound\.json/, 'no manual configuration homework');
 const pi = enrollmentPrompt({ ...input, agentType: 'pi' });
 assert.match(pi, /pi:pair.*--code-stdin/); assert.match(pi, /pi:install-connector/);
 assert.match(pi, /sessionRoots \[\]/); assert.match(pi, /Do not restart Pi itself/);
});
test('Hermes uses only canonical attach and never provisions a second API', () => {
 const hermes = enrollmentPrompt({ ...input, agentType: 'hermes' });
 assert.match(hermes, /gateway attach --json/);
 assert.match(hermes, /never printed/);
 assert.match(hermes, /directly under this profile's home/);
 assert.match(hermes, /If attach is unavailable, report/);
 assert.doesNotMatch(hermes, /API_SERVER_|native-runs|gateway-plugin|nativeKeyFile|nativeUrl/);
});

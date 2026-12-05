import test from 'node:test';
import assert from 'node:assert/strict';
import { isPiAvailabilityError } from './pi-review-availability.mjs';

const event = (stopReason, errorMessage) => ({ type: 'message_end', message: { role: 'assistant', stopReason, errorMessage } });
test('recognizes availability diagnostics only in explicit assistant error events', () => {
  for (const detail of ['HTTP 429', 'server_is_overloaded', 'ECONNRESET', 'fetch failed']) assert.equal(isPiAvailabilityError(event('error', detail)), true);
  for (const sample of [event('stop', 'HTTP 429'), event('aborted', 'timeout'), event('error', 'review blocked'), { type: 'message_end', message: { role: 'user', stopReason: 'error', errorMessage: '429' } }, null]) assert.equal(isPiAvailabilityError(sample), false);
});

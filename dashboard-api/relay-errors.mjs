// Operator-facing reasons for failures between the dashboard and a connected agent.
// Only these fixed texts are ever shown; raw error messages never leave the server.
const KNOWN = [
  [/^Outbound agent disconnected/, 503, 'The agent is not connected right now; nothing was sent. Start or reload its connector, then try again.'],
  [/^Agent disconnected/, 502, 'The agent disconnected while working; the message may or may not have been delivered. Check the chat before sending it again.'],
  [/^Agent response timed out/, 504, 'The agent did not answer in time; the message may still be processed. Check the chat before sending it again.'],
  [/^Agent send failed/, 502, 'Sending to the agent failed; the message may or may not have been delivered. Check the chat before sending it again.'],
  [/^Target refused/, 502, 'The agent refused the request (it may run an older connector). Reload or update its connector.'],
  [/^Relay request/, 503, 'The relay is busy or the request is too large; nothing was sent. Try again in a moment.'],
  [/^(Wait cancelled|Request cancelled)/, 499, 'The request was cancelled; accepted work may continue. Check the chat.'],
];
// Why an agent refused (it names the reason itself): only an agent that gives none is blamed on an older connector.
const REFUSED = {
  'not-delivered': [409, 'Input was not delivered.'],
  'send-unknown': [502, 'The message may or may not have been delivered. Check the chat before sending it again.'],
  'not-found': [404, 'The agent no longer has this item (a message, image or chat that was removed or never saved).'],
  'too-large': [413, 'The answer is too large to send through the relay.'],
  invalid: [400, 'The agent rejected the request as invalid.'],
  forbidden: [403, 'The agent does not allow this.'],
  limit: [409, 'This agent already runs the most chats it may have at once. Close one it no longer needs, then try again.'],
  conflict: [409, 'The agent refused: this conflicts with its current state.'],
  timeout: [504, 'The agent took too long to read it; try again.'],
  unavailable: [502, 'The agent could not read it right now; try again in a moment.'],
};
export function describeAgentFailure(error) {
  const message = String(error?.message ?? '');
  if (/^Target refused/.test(message) && Object.hasOwn(REFUSED, error?.reason)) { const [status, text] = REFUSED[error.reason]; return { status, error: text }; }
  for (const [pattern, status, text] of KNOWN) if (pattern.test(message)) return { status, error: text };
  return { status: 502, error: 'Agent operation failed or outcome unknown; check the chat before sending again.' };
}

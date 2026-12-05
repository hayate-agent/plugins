// Classify only explicit assistant error events, never ordinary model text or
// repository evidence. The caller must still check cancellation and completion.
export function isPiAvailabilityError(event) {
  const message = event?.message;
  if (event?.type !== 'message_end' || message?.role !== 'assistant' || message.stopReason !== 'error' || typeof message.errorMessage !== 'string') return false;
  return /(?:\b(?:429|502|503|504)\b|auth_unavailable|server_is_overloaded|rate.?limit|gateway unavailable|authentication is unavailable|child model is unavailable|timed out|timeout|ECONNREFUSED|ECONNRESET|fetch failed)/i.test(message.errorMessage);
}

const states = new Set(['accepted', 'steer-queued', 'follow-up-queued', 'idle-queued', 'processing', 'completed', 'incomplete', 'failed', 'cancelled', 'unknown']);
const settled = new Set(['completed', 'incomplete', 'failed', 'cancelled']);

// Status is bound to the exact user row, never inferred from chat busy flags,
// the latest message with matching text, or the assistant's prose.
export function applyMessageStatus(messages, id, status) {
  const row = messages.find(message => message.id === id && message.role === 'user');
  if (!row || !states.has(status) || row.deliveryStatus === status) return;
  const verifiedClosure = row.deliveryStatus === 'incomplete' && status === 'completed';
  if (settled.has(row.deliveryStatus) && status !== 'cancelled' && !verifiedClosure) return;
  if (row.deliveryStatus === 'processing' && !settled.has(status)) return;
  row.accepted = true;
  row.deliveryStatus = status;
  return { messageId: id, status };
}

export function markInputStarted(messages, prefix, input) {
  if (!(typeof input.id === 'string' && input.id.startsWith(prefix))) return;
  return applyMessageStatus(messages, input.id.slice(prefix.length), 'processing');
}

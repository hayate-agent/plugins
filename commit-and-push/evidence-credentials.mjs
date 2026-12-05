// Defense in depth for explicitly configured credential values. This is not a
// general secret scanner: unknown, transformed or encoded credentials require
// a separate disclosure policy. Never report matched material or its location.
export function rejectKnownCredentials(credentials, authorizeEvidence) {
  if (!Array.isArray(credentials) || credentials.some(value =>
    !(typeof value === 'string' || Buffer.isBuffer(value)) || !value.length)) {
    throw new TypeError('Invalid configured credential markers');
  }
  if (typeof authorizeEvidence !== 'function') throw new TypeError('Evidence disclosure policy required');
  const markers = credentials.map(value => Buffer.from(value));
  return async (payload, signal) => {
    if (signal?.aborted) return false;
    const seen = new Set();
    function contains(value) {
      if (typeof value === 'string' || Buffer.isBuffer(value)) {
        const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value);
        return markers.some(marker => bytes.includes(marker));
      }
      if (value === null || typeof value !== 'object') return false;
      if (seen.has(value)) return false;
      seen.add(value);
      return Object.entries(value).some(([key, child]) => contains(key) || contains(child));
    }
    if (contains(payload)) return false;
    const decision = await authorizeEvidence(payload, signal);
    return !signal?.aborted && decision === true;
  };
}

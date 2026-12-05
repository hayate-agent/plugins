import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';

// A child receipt authenticates the result of one invocation, not operator approval.
export function parseChildReviewReceipt(raw, token) {
  if (typeof raw !== 'string' || Buffer.byteLength(raw, 'utf8') > 1000) return undefined;
  try {
    const value = JSON.parse(raw);
    if (!value || Array.isArray(value) || typeof value !== 'object' ||
        Object.keys(value).length !== 2 || value.token !== token) return undefined;
    return value.state === 'PASS' || value.state === 'BLOCKED' ? value.state : undefined;
  } catch {
    return undefined;
  }
}

export function readChildReviewReceipt(path, token) {
  let fd;
  try {
    if (constants.O_NOFOLLOW === undefined) return undefined;
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_NONBLOCK ?? 0));
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 1000) return undefined;
    const buffer = Buffer.alloc(1001);
    const size = readSync(fd, buffer, 0, buffer.length, 0);
    if (size > 1000) return undefined;
    return parseChildReviewReceipt(buffer.subarray(0, size).toString('utf8'), token);
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

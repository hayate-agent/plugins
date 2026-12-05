import { spawn } from 'node:child_process';
import { serialize } from 'node:v8';

// A configured independent process receives one JSON line containing the full
// V8-serialized payload. It must return a single JSON review receipt on stdout.
// This transport neither chooses a reviewer nor authorizes disclosure.
export function createProcessReviewer({ executable, args = [], timeoutMs = 120000, maxOutputBytes = 1048576 } = {}) {
  if (typeof executable !== 'string' || !executable || executable.includes('\0') ||
      !Array.isArray(args) || args.some(arg => typeof arg !== 'string' || arg.includes('\0')) ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 ||
      !Number.isSafeInteger(maxOutputBytes) || maxOutputBytes < 1) {
    throw new TypeError('Invalid reviewer process configuration');
  }
  // Preserve the host-selected reviewer even if its configuration array is
  // later mutated while a workflow is awaiting inspection or validation.
  const reviewerArgs = [...args];
  return (payload, signal) => new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('Review cancelled'));
    const request = JSON.stringify({ version: 1, encoding: 'v8-base64', payload: serialize(payload).toString('base64') }) + '\n';
    let child;
    try { child = spawn(executable, reviewerArgs, { stdio: ['pipe', 'pipe', 'ignore'], shell: false }); }
    catch { return reject(new Error('Reviewer process failed')); }
    let done = false, size = 0;
    const chunks = [];
    const finish = (error, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (error) { child.kill(); reject(error); } else resolve(value);
    };
    const abort = () => finish(new Error('Review cancelled'));
    const timer = setTimeout(() => finish(new Error('Reviewer process timed out')), timeoutMs);
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    child.on('error', () => finish(new Error('Reviewer process failed')));
    child.stdin.on('error', () => finish(new Error('Reviewer process input failed')));
    child.stdout.on('error', () => finish(new Error('Reviewer process output failed')));
    child.stdout.on('data', chunk => {
      size += chunk.length;
      if (size > maxOutputBytes) return finish(new Error('Reviewer process output too large'));
      chunks.push(chunk);
    });
    child.on('close', code => {
      if (code !== 0) return finish(new Error('Reviewer process failed'));
      try { finish(null, JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { finish(new Error('Invalid reviewer process receipt')); }
    });
    if (!done) child.stdin.end(request);
  });
}

// Optional provider-owned repository-relative protected paths. Tool arguments do
// not configure this policy. Directory entries protect the entire subtree.
export function protectedPathPolicy(configured = []) {
  if (!Array.isArray(configured) || !configured.every(p => typeof p === 'string' && p.length &&
      !p.includes('\0') && !p.startsWith('/') && p.split('/').every(part => part && part !== '.' && part !== '..'))) {
    throw new Error('Invalid protected path configuration');
  }
  const paths = [...configured];
  return selected => Array.isArray(selected) && selected.every(path =>
    typeof path === 'string' && !paths.some(protectedPath => path === protectedPath || path.startsWith(`${protectedPath}/`)));
}

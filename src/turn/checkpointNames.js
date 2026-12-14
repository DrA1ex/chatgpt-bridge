export const safeName = name => typeof name === 'string' && name.trim() === name && name.length > 0 && name.length <= 180
  && name !== '.' && name !== '..' && !/[\\/:\x00-\x1f\x7f]/.test(name);
const globPattern = /^[^/\\:\x00-\x1f\x7f]+$/u;

export function checkpointFilename(policy) {
  if (policy.selector === 'sole') return '';
  if (policy.selector === 'exact') {
    if (!safeName(policy.filename)) throw new Error('Choose a single safe checkpoint filename');
    return policy.filename;
  }
  if (policy.selector !== 'glob' || typeof policy.filename !== 'string') throw new Error('Invalid checkpoint filename glob');
  // Pasted Markdown can carry escapes and invisible separators around the glob.
  const filename = policy.filename.replace(/^[\s\u200b\u2060]+|[\s\u200b\u2060]+$/gu, '').replace(/\\([*?_])/g, '$1');
  if (!globPattern.test(filename) || filename.length > 180) throw new Error('Invalid checkpoint filename glob');
  return filename;
}

export function matchesName(policy) {
  const filename = checkpointFilename(policy);
  if (policy.selector === 'sole') return () => true;
  if (policy.selector === 'exact') return name => name === filename;
  // Match a basename using only * and ?. Keep regex metacharacters literal.
  const pattern = filename.replace(/\*+/g, '*');
  const tokens = [...pattern];
  return name => {
    const chars = [...name];
    let reachable = Array(chars.length + 1).fill(false);
    reachable[0] = true;
    for (const token of tokens) {
      const next = Array(chars.length + 1).fill(false);
      if (token === '*') {
        next[0] = reachable[0];
        for (let i = 1; i <= chars.length; i++) next[i] = reachable[i] || next[i - 1];
      } else {
        for (let i = 1; i <= chars.length; i++) next[i] = reachable[i - 1] && (token === '?' || token === chars[i - 1]);
      }
      reachable = next;
    }
    return reachable[chars.length];
  };
}

export function checkpointNamingRule(checkpoint) {
  if (checkpoint.selector === 'sole') return 'Include only one downloadable file in the reply.';
  const name = JSON.stringify(checkpointFilename(checkpoint));
  if (checkpoint.selector === 'exact') return `Use the exact filename ${name}.`;
  return `Use a filename matching the case-sensitive pattern ${name} (* matches any number of characters, ? matches one). Replace wildcards with actual filename characters.`;
}

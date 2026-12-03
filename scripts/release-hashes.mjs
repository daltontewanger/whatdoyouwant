// Writes a SHA-256 manifest of what a production deploy sends: every file of
// the built site and app, and every file of the functions source the Firebase
// CLI uploads. Kept with each deploy run, it shows later exactly what went
// live, and lets anyone rebuild a commit and compare.
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

// The same folders and files firebase.production.json leaves out of the
// functions upload.
const FUNCTIONS_IGNORED = new Set(['node_modules', '.git', 'firebase-debug.log']);
const ignoredFunctionFile = name => FUNCTIONS_IGNORED.has(name) || name.endsWith('.local');

function filesUnder(dir, skip = () => false) {
  const found = [];
  for (const name of readdirSync(dir).sort()) {
    if (skip(name)) continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) found.push(...filesUnder(path, skip));
    else found.push(path);
  }
  return found;
}

const sha256 = path => createHash('sha256').update(readFileSync(path)).digest('hex');

// Returns the manifest's text. [parts] names each folder to hash and what to
// skip in it; paths are written relative to [root] with forward slashes.
export function manifest(root, parts, header = []) {
  const lines = header.map(line => `# ${line}`);
  for (const { label, dir, skip } of parts) {
    lines.push(`# ${label}`);
    for (const file of filesUnder(join(root, dir), skip)) {
      lines.push(`${sha256(file)}  ${relative(root, file).split(sep).join('/')}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

export function releaseParts({ site, functions }) {
  return [
    ...(site ? [{ label: 'site and web app (build/hosting)', dir: 'build/hosting' }] : []),
    ...(functions ? [{ label: 'functions source (rooms)', dir: 'rooms', skip: ignoredFunctionFile }] : []),
  ];
}

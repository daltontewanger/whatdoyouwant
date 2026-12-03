// Deploys the site, the web app and the room backend to production, and nowhere else.
// Usage: node scripts/deploy-production.mjs --confirm what-do-you-want-8a404
//          [--only site|backend|functions] [--dry-run] [--skip-tests]
// Every run needs the owner's approval. Uses the Firebase CLI login of whoever
// runs it, or the "Deploy to production" workflow's federated identity; no key
// files are involved.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { manifest, releaseParts } from './release-hashes.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PRODUCTION = 'what-do-you-want-8a404';
const TARGETS = {
  site: 'hosting',
  backend: 'firestore:rules,firestore:indexes,functions:rooms',
  // The room functions alone, for a code-only change. A change that needs a
  // new index or rule goes out with backend: functions that query before
  // their index exists fail until it is built.
  functions: 'functions:rooms',
};
const args = process.argv.slice(2);
const valueOf = flag => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const confirm = valueOf('--confirm');
const only = valueOf('--only');
const dryRun = args.includes('--dry-run');
const skipTests = args.includes('--skip-tests');
const known = new Set(['--confirm', PRODUCTION, '--only', 'site', 'backend', 'functions', '--dry-run', '--skip-tests']);
const usage = `Usage: node scripts/deploy-production.mjs --confirm ${PRODUCTION} [--only site|backend|functions] [--dry-run] [--skip-tests]`;
if (confirm !== PRODUCTION || (args.includes('--only') && !TARGETS[only]) || args.some(arg => !known.has(arg))) {
  console.error(usage);
  process.exit(2);
}
if (![22, 24].includes(Number(process.versions.node.split('.')[0]))) {
  throw new Error('Deploying requires Node 22 or 24.');
}

const env = { ...process.env };
// Emulator variables would silently point the CLI or tests somewhere else.
for (const key of Object.keys(env)) if (/_EMULATOR_HOST$|^FUNCTIONS_EMULATOR$/.test(key)) delete env[key];

function step(title, command, commandArgs) {
  console.log(`\n== ${title}`);
  const result = spawnSync(command, commandArgs, { cwd: root, env, stdio: 'inherit', shell: process.platform === 'win32' });
  if (result.status !== 0) {
    console.error(`Stopped: ${title} failed.`);
    process.exit(result.status ?? 1);
  }
}

const deploysSite = !only || only === 'site';
const deploysBackend = !only || only === 'backend' || only === 'functions';
step('Configuration preflight', process.execPath, ['scripts/check-environments.mjs']);
if (deploysBackend) {
  step('Restore rooms dependencies from the lockfile', 'npm', ['ci', '--prefix', 'rooms', '--no-audit', '--no-fund']);
}
if (!skipTests) {
  step('Unit tests', 'npm', ['run', 'test:unit']);
  step('Room rules and callable tests (local emulators)', 'npm', ['run', 'test:policy']);
}
if (deploysSite) step('Build the site and web app', process.execPath, ['scripts/build-hosting.mjs', '--env', 'production']);

const cli = join(root, 'node_modules/firebase-tools/lib/bin/firebase.js');
if (!existsSync(cli)) throw new Error('Firebase CLI not found. Run npm ci in the repository root.');
const expectedCli = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).devDependencies['firebase-tools'];
const actualCli = JSON.parse(readFileSync(join(root, 'node_modules/firebase-tools/package.json'), 'utf8')).version;
if (actualCli !== expectedCli) throw new Error(`Expected Firebase CLI ${expectedCli}; found ${actualCli}. Run npm ci.`);

const targets = only ? TARGETS[only] : `${TARGETS.site},${TARGETS.backend}`;

// What this run sends, hashed before it goes; the workflow keeps the file with the run.
// Local changes count only where they reach the deploy, not in other platforms' files.
const BUILT_FROM = ['rooms', 'site', 'lib', 'web', 'assets', 'scripts', 'pubspec.yaml', 'pubspec.lock',
  'firebase.production.json'];
const git = gitArgs => spawnSync('git', gitArgs, { cwd: root, encoding: 'utf8' }).stdout.trim();
const hashes = join(root, 'build/release/hashes.txt');
mkdirSync(dirname(hashes), { recursive: true });
writeFileSync(hashes, manifest(root, releaseParts({ site: deploysSite, functions: deploysBackend }), [
  `${dryRun ? 'Dry run' : 'Deploy'} to ${PRODUCTION}: ${targets}`,
  `Commit ${git(['rev-parse', 'HEAD'])}${git(['status', '--porcelain', '--untracked-files=no', '--', ...BUILT_FROM])
    ? ' with local changes' : ''}`,
  `Firebase CLI ${actualCli}, ${new Date().toISOString()}`,
]));
console.log(`\nRelease hashes written to ${relative(root, hashes)}.`);
step(dryRun ? `Dry run against ${PRODUCTION}` : `Deploy to ${PRODUCTION}`, process.execPath, [cli, 'deploy',
  '--config', 'firebase.production.json', '--project', PRODUCTION, '--only', targets, '--non-interactive',
  ...(dryRun ? ['--dry-run'] : [])]);
console.log(dryRun ? '\nDry run finished; nothing was deployed.' : `\nDeployed to ${PRODUCTION}.`);

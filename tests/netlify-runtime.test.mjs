// Netlify provides CONTEXT during the build but not to running functions. Production on 2026-11-27
// treated itself as a preview and refused its own database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';

const RUNTIME = { PATH: process.env.PATH, AWS_LAMBDA_FUNCTION_NAME: 'fn', LAMBDA_TASK_ROOT: '/var/task' };

function tierAfterBuild(context) {
  const dir = mkdtempSync(path.join(tmpdir(), 'ctx-'));
  for (const p of ['build.js', 'scripts', 'src', 'public', 'package.json', 'netlify.toml']) cpSync(p, path.join(dir, p), { recursive: true });
  execFileSync('node', ['build.js'], { cwd: dir, env: { PATH: process.env.PATH, JAN_2027_BUILD_TEST: 'true', ...(context ? { CONTEXT: context } : {}) }, stdio: 'pipe' });
  return execFileSync('node', ['--experimental-strip-types', '--input-type=module', '-e',
    "const m = await import(process.cwd() + '/src/lib/environment.ts'); process.stdout.write(m.deploymentTier())"],
    { cwd: dir, env: RUNTIME, stdio: ['ignore', 'pipe', 'pipe'] }).toString();
}

test('a production build runs as production without CONTEXT at runtime', () => {
  assert.equal(tierAfterBuild('production'), 'production');
});

test('preview, branch and unknown builds stay non-production', () => {
  for (const context of ['deploy-preview', 'branch-deploy', '']) assert.equal(tierAfterBuild(context), 'staging', context || 'unknown');
});

test('module paths tolerate the CommonJS bundle used for the api function', () => {
  const source = readFileSync('src/lib/storage/order-repository.ts', 'utf8');
  assert.match(source, /fileURLToPath\(import\.meta\.url \|\| /);
});

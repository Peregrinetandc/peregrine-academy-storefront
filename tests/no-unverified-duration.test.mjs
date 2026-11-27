// Course duration has not been measured. No page may state one until it has.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const files = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
  e.isDirectory() ? files(join(dir, e.name)) : /\.(html|js|ts)$/.test(e.name) ? [join(dir, e.name)] : []);

test('no page or product text states a course duration in hours', () => {
  // Targets course-length claims only; the refund policy's 48-hour window is a policy term.
  const claim = /contact[ -]hours?|advertised[^.<]{0,30}hours?|\b30[ -]?hours?\b/i;
  const hits = [...files('public'), ...files('src')].filter((f) => claim.test(readFileSync(f, 'utf8')));
  assert.deepEqual(hits, []);
});

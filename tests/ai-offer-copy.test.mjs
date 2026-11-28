import {test} from 'node:test';
import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';

test('the public bundle offer advertises only verified AI benefits', () => {
  const html = readFileSync(new URL('../public/index.html',import.meta.url),'utf8');
  assert.doesNotMatch(html,/FREE 1st Month|real-time pronunciation feedback/i);
});

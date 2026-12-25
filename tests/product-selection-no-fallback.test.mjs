import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const html = fs.readFileSync('public/index.html', 'utf8');

test('URL product aliases include course, package, bundle, and reader without silent fallback', () => {
  const viewsMatch = html.match(/const views = \{([^}]+)\};/);
  assert.ok(viewsMatch, 'views map must exist');
  for (const pair of ["reader: 'reader'", "book: 'reader'", "course: 'course'", "lms: 'course'", "bundle: 'bundle'", "package: 'bundle'"]) {
    assert.ok(viewsMatch[1].includes(pair), `views missing ${pair}`);
  }

  const wantedMatch = html.match(/const wanted = \{([^}]+)\}\[/);
  assert.ok(wantedMatch, 'wanted product map must exist');
  for (const pair of [
    "reader: 'SKU_BOOK_KHALIJI_STORIES'",
    "book: 'SKU_BOOK_KHALIJI_STORIES'",
    "course: 'SKU_LMS_SPOKEN_ARABIC'",
    "lms: 'SKU_LMS_SPOKEN_ARABIC'",
    "bundle: 'SKU_BUNDLE_ALL_IN_ONE'",
    "package: 'SKU_BUNDLE_ALL_IN_ONE'",
  ]) {
    assert.ok(wantedMatch[1].includes(pair), `wanted missing ${pair}`);
  }

  assert.doesNotMatch(html, /const fallback\s*=/, 'No silent fallback to another product may exist');
  assert.match(html, /if \(btnBadge\) btnBadge\.innerText = '';/, 'clearSelection must clear the hidden price badge');
});

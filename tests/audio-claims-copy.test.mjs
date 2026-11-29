// Audio is generated with AI neural voices (ar-AE). Customer copy must say so and must not claim
// native-speaker or studio recordings, or an unverified 30-hour video total.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import test from 'node:test';

const root = new URL('../', import.meta.url);
const pages = readdirSync(new URL('public/', root)).flatMap((n) =>
  n.endsWith('.html') ? [`public/${n}`] : existsSync(new URL(`public/${n}/index.html`, root)) ? [`public/${n}/index.html`] : []);
const files = [...pages, 'src/config/products.ts'];
const read = (f) => readFileSync(new URL(f, root), 'utf8');

test('no native-speaker, studio or recorded-audio claims', () => {
  for (const f of files) {
    const s = read(f);
    assert.doesNotMatch(s, /native (audio|emirati (audio|speaker|pronunciation))|native recordings|native pronunciation|studio audio|recorded by|audio recordings?/i, f);
  }
});

test('audio is described as AI neural voices on the main pages and in Terms', () => {
  for (const f of ['public/index.html', 'public/pricing.html', 'public/about-us.html', 'public/terms-and-conditions.html', 'src/config/products.ts']) {
    assert.match(read(f), /950 Emirati-dialect audio clips.{0,40}AI neural voices/is, f);
  }
});

test('no 30-hour video claim; the badge names the 8-week course', () => {
  for (const f of files) assert.doesNotMatch(read(f), />\s*30h\s*<|30[- ]?(h|hr|hrs|hours?) (of )?(lms )?video/i, f);
  assert.match(read('public/index.html'), />8-Week<\/div>\s*<div[^>]*>Structured Arabic Course</);
});

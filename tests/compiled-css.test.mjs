import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { checkCompiledCss, missingClasses } from '../scripts/check-compiled-css.mjs';

const root = new URL('..', import.meta.url).pathname;

test('every page uses compiled CSS (no Tailwind Play CDN) and the CSS covers every class used', () => {
  assert.deepEqual(checkCompiledCss(root), []);
});

test('the coverage check fails when a page uses a class the compiled CSS lacks', () => {
  const css = fs.readFileSync(new URL('../public/assets/css/site.css', import.meta.url), 'utf8');
  assert.deepEqual(missingClasses('<div class="flex text-xs tw-not-compiled-123"></div>', css), ['tw-not-compiled-123']);
  assert.deepEqual(missingClasses('<div class="min-h-[44px] hover:bg-slate-200"></div>', css), []);
});

test('compiled stylesheet keeps the brand theme', () => {
  const css = fs.readFileSync(new URL('../public/assets/css/site.css', import.meta.url), 'utf8');
  assert.match(css, /tailwindcss v3\.4\./);
  assert.match(css, /\.bg-peregrine-900\{--tw-bg-opacity:1;background-color:rgb\(6 78 59/);
  assert.match(css, /\.bg-peregrine-ivory\{--tw-bg-opacity:1;background-color:rgb\(252 250 247/);
  assert.match(css, /font-family:"?Plus Jakarta Sans"?,Inter,system-ui/);
});

test('homepage assets: optimised seal image and favicon', () => {
  const html = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  assert.ok(!html.includes('peregrine-academy-seal.png'), 'the 8 MB PNG is no longer referenced');
  const seal = fs.statSync(new URL('../public/images/peregrine-academy-seal-480.webp', import.meta.url)).size;
  assert.ok(seal < 100 * 1024, `seal WebP is ${seal} bytes`);
  for (const m of html.matchAll(/<img[^>]*peregrine-academy-seal-480\.webp[^>]*>/g)) {
    assert.match(m[0], /loading="lazy"/);
    assert.match(m[0], /width="480" height="268"/);
  }
  assert.ok(fs.statSync(new URL('../public/favicon.svg', import.meta.url)).size < 20 * 1024);
});

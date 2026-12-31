/**
 * Verifies that the committed, compiled Tailwind CSS covers every utility class used by the pages.
 * The storefront ships pre-compiled CSS (public/assets/css/site.css and pages.css, Tailwind v3.4.17,
 * same configuration the Play CDN used). If a page gains a class that the CSS lacks, the build fails
 * until the CSS is regenerated (see tailwind.site.config.cjs / tailwind.pages.config.cjs).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Classes with no Tailwind v3 rule. They had no effect under the Play CDN either (Tailwind v4 names,
// non-default scales) and are kept so the rendered result is unchanged.
export const KNOWN_NO_OP_CLASSES = new Set([
  'shadow-xs', 'shadow-2xs', 'blur-xs', 'scale-98', 'active:scale-98', 'active:scale-99', 'group-hover:scale-102'
]);

// Custom classes defined in the pages' own <style> blocks or used only as JavaScript hooks.
export const CUSTOM_CLASSES = new Set([
  'book-spine-effect', 'editorial-border', 'sound-bar', 'wave-bounce', 'font-amiri', 'group', 'peer', 'btn-price-badge', 'btn-text',
  'is-playing', 'pa-acc-body', 'pa-accordion', 'pa-chev', 'pa-container', 'pa-eyebrow', 'pa-eyebrow-dark', 'pa-gloss-chip', 'pa-hero-pattern', 'pa-play-btn', 'pa-sample-line', 'pa-section'
]);

function escapeClass(name) {
  return name.replace(/([:/.[\]%#(),!&>*+~'"@])/g, '\\$1');
}

export function extractClassTokens(html) {
  const tokens = new Set();
  const add = (value) => {
    for (const t of value.split(/\s+/)) {
      const token = t.trim();
      if (token && !token.includes('${') && /^[!a-z0-9:\-[\]/.%#_&>*+~()]+$/i.test(token)) tokens.add(token);
    }
  };
  for (const m of html.matchAll(/\sclass="([^"]*)"/g)) add(m[1]);
  for (const m of html.matchAll(/className\s*=\s*['"`]([^'"`]*)['"`]/g)) add(m[1]);
  for (const m of html.matchAll(/classList\.(?:add|remove|toggle|contains)\(([^)]*)\)/g)) {
    for (const s of m[1].matchAll(/['"`]([^'"`]+)['"`]/g)) add(s[1]);
  }
  return tokens;
}

export function missingClasses(html, css) {
  const missing = [];
  for (const token of extractClassTokens(html)) {
    if (KNOWN_NO_OP_CLASSES.has(token) || CUSTOM_CLASSES.has(token)) continue;
    const selector = '.' + escapeClass(token);
    let idx = css.indexOf(selector);
    let found = false;
    while (idx !== -1) {
      const next = css[idx + selector.length];
      if (!next || !/[A-Za-z0-9_-]/.test(next)) { found = true; break; }
      idx = css.indexOf(selector, idx + 1);
    }
    if (!found) missing.push(token);
  }
  return missing.sort();
}

export function checkCompiledCss(rootDir) {
  const pub = path.join(rootDir, 'public');
  const problems = [];
  const siteCss = fs.readFileSync(path.join(pub, 'assets', 'css', 'site.css'), 'utf8');
  const pagesCss = fs.readFileSync(path.join(pub, 'assets', 'css', 'pages.css'), 'utf8');
  const pages = [];
  for (const entry of fs.readdirSync(pub, { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith('.html')) pages.push(entry.name);
    if (entry.isDirectory() && fs.existsSync(path.join(pub, entry.name, 'index.html'))) pages.push(path.join(entry.name, 'index.html'));
  }
  for (const rel of pages) {
    const html = fs.readFileSync(path.join(pub, rel), 'utf8');
    if (/cdn\.tailwindcss\.com/.test(html)) problems.push(`${rel}: still loads the Tailwind Play CDN`);
    const isHome = rel === 'index.html';
    const tokens = extractClassTokens(html);
    // Self-contained pages with inline <style> and zero utility classes do not need an external Tailwind stylesheet.
    if (!isHome && tokens.size === 0) continue;
    const href = isHome ? '/assets/css/site.css?v=202702' : '/assets/css/pages.css?v=202701';
    if (!html.includes(`href="${href}"`)) problems.push(`${rel}: missing <link rel="stylesheet" href="${href}">`);
    const missing = missingClasses(html, isHome ? siteCss : pagesCss);
    if (missing.length) problems.push(`${rel}: classes missing from compiled CSS: ${missing.join(' ')}`);
  }
  return problems;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const problems = checkCompiledCss(root);
  if (problems.length) {
    console.error(problems.join('\n'));
    process.exit(1);
  }
  console.log('Compiled CSS covers every class used by the pages.');
}

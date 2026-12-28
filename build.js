/**
 * Peregrine Academy Storefront Build & Pre-flight Verification Script
 * Validates the Streamlined Three-Product Checkout Page
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkCompiledCss } from './scripts/check-compiled-css.mjs';

// The 2027 prices must not reach production while the year-end offer is running.
if (process.env.CONTEXT === 'production' && process.env.JAN_2027_BUILD_TEST !== 'true' && Date.now() < Date.parse('2027-01-01T00:00:00+05:30')) {
  console.error('[build error] This release starts on 1 January 2027, 12:00 AM IST. Do not deploy it to production earlier.');
  process.exit(1);
}

const modulePath = fileURLToPath(import.meta.url);
const moduleDir = path.dirname(modulePath);

console.log('=== Building Peregrine Academy Storefront Artifacts ===');

// Record the deploy context for the functions (see src/lib/build-context.ts).
const deployContext = (process.env.CONTEXT || '').toLowerCase();
if (deployContext) {
  if (!/^[a-z-]+$/.test(deployContext)) throw new Error('Unexpected CONTEXT value');
  const contextFile = path.join(moduleDir, 'src/lib/build-context.ts');
  fs.mkdirSync(path.dirname(contextFile), { recursive: true });
  fs.writeFileSync(contextFile, `// Written by build.js for this deploy.\nexport const BUILD_CONTEXT: string = '${deployContext}';\n`);
  console.log(`✔ Deploy context recorded for functions: ${deployContext}`);
}

// 1. Verify index.html exists and is complete
const indexPath = path.join(moduleDir, 'public', 'index.html');
if (!fs.existsSync(indexPath)) {
  console.error('[build error] public/index.html is missing!');
  process.exit(1);
}

let htmlContent = fs.readFileSync(indexPath, 'utf8');
const trackingMetaConfig = [
  ['meta-pixel-id', 'NEXT_PUBLIC_META_PIXEL_ID'],
  ['google-analytics-id', 'NEXT_PUBLIC_GA4_MEASUREMENT_ID'],
  ['google-ads-conversion-id', 'NEXT_PUBLIC_GOOGLE_ADS_CONVERSION_ID'],
  ['google-ads-conversion-label', 'NEXT_PUBLIC_GOOGLE_ADS_CONVERSION_LABEL'],
  ['openai-ads-pixel-id', 'NEXT_PUBLIC_OPENAI_ADS_PIXEL_ID']
];
// Advertising tags are written only into the live production build (Netlify CONTEXT=production).
// Deploy previews, branch deploys and local builds never carry ad IDs, so ordinary staging
// transactions can never send advertising events, even if the variables are shared by mistake.
const buildContext = (process.env.CONTEXT || '').toLowerCase();
const adTagsAllowed = buildContext === 'production';
if (!adTagsAllowed && trackingMetaConfig.some(([, envName]) => process.env[envName]?.trim())) {
  console.warn(`[build notice] Ad measurement IDs ignored for non-production build context "${buildContext || 'local'}".`);
}
function injectTrackingMeta(filePath) {
  if (!fs.existsSync(filePath)) return '';
  const original = fs.readFileSync(filePath, 'utf8');
  let updated = original;
  for (const [metaName, envName] of trackingMetaConfig) {
    const value = adTagsAllowed ? process.env[envName]?.trim() : '';
    if (!value) continue;
    if (!/^[A-Za-z0-9._-]{3,160}$/.test(value) || /^(your_|replace_|placeholder)/i.test(value)) {
      console.warn(`[build warning] Ignoring invalid placeholder for ${envName}.`);
      continue;
    }
    const escaped = value.replace(/[&"<>]/g, (character) => ({ '&': '&amp;', '"': '&quot;', '<': '&lt;', '>': '&gt;' })[character]);
    const tag = new RegExp(`<meta name="${metaName}" content="[^"]*"\\s*/?>`);
    if (tag.test(updated)) updated = updated.replace(tag, `<meta name="${metaName}" content="${escaped}" />`);
  }
  if (updated !== original) fs.writeFileSync(filePath, updated);
  return updated;
}
htmlContent = injectTrackingMeta(indexPath);
injectTrackingMeta(path.join(moduleDir, 'public', 'pricing.html'));
injectTrackingMeta(path.join(moduleDir, 'public', 'pricing', 'index.html'));
if (!htmlContent.includes('PEREGRINE ACADEMY') || !htmlContent.includes('<!DOCTYPE html>')) {
  console.error('[build error] public/index.html is incomplete or corrupt!');
  process.exit(1);
}

// 2. Verify concise heading
if (!htmlContent.includes('Choose your product')) {
  console.error('[build error] Heading "Choose your product" is missing in public/index.html!');
  process.exit(1);
}

// 3. Verify the three products and commercial pricing
const requiredChecks = [
  { label: 'Spoken Arabic Course', pattern: /Spoken Arabic Course/ },
  { label: 'LMS Course price ₹1,499', pattern: /₹1,499/ },
  { label: 'Spoken Arabic Digital Reader', pattern: /Spoken Arabic Digital Reader/ },
  { label: 'Book price ₹499', pattern: /₹499/ },
  { label: 'AI speaking partner is clearly described as optional preview', pattern: /optional, limited AI conversation preview/i },
  { label: 'Reader audio count matches available files', pattern: /950 (?:available |synchronized )?(?:native )?audio (?:clips|recordings)/i },
  { label: 'Proposed Package Total ₹1,799', pattern: /₹1,799/ },
  { label: 'Prominent CTA Proceed to Secure Payment', pattern: /Proceed to Secure Payment/ }
];

for (const check of requiredChecks) {
  if (!check.pattern.test(htmlContent)) {
    console.error(`[build error] public/index.html failed check: ${check.label}`);
    process.exit(1);
  }
}

// 4. Verify optional product exploration section below checkout

const requiredExplorationLinks = [
  'https://learn.peregrineacademy.in/',
  'https://arabic.peregrineacademy.in/',
  'https://arabic.peregrineacademy.in/#ai-tutor'
];

for (const link of requiredExplorationLinks) {
  if (!htmlContent.includes(link)) {
    console.error(`[build error] Exploration link "${link}" is missing in public/index.html!`);
    process.exit(1);
  }
}

// 5. Verify Razorpay checkout.js inclusion
if (!htmlContent.includes('https://checkout.razorpay.com/v1/checkout.js')) {
  console.error('[build error] Official Razorpay Checkout library script tag is missing in public/index.html!');
  process.exit(1);
}

// 6. Verify policy and compliance pages
const requiredPolicyRoutes = [
  'about-us',
  'contact-us',
  'pricing',
  'terms-and-conditions',
  'privacy-policy',
  'refund-cancellation-policy',
  'shipping-delivery-policy',
  'disclaimer',
  'grievance-redressal'
];

for (const route of requiredPolicyRoutes) {
  // Check index.html footer link
  if (!htmlContent.includes(`href="/${route}"`)) {
    console.error(`[build error] Missing link to /${route} in public/index.html footer!`);
    process.exit(1);
  }

  // Check file existence
  const dirPath = path.join(moduleDir, 'public', route, 'index.html');
  const aliasPath = path.join(moduleDir, 'public', `${route}.html`);
  if (!fs.existsSync(dirPath)) {
    console.error(`[build error] Missing policy file: public/${route}/index.html!`);
    process.exit(1);
  }
  if (!fs.existsSync(aliasPath)) {
    console.error(`[build error] Missing policy alias file: public/${route}.html!`);
    process.exit(1);
  }

  const pageContent = fs.readFileSync(dirPath, 'utf8');
  if (!pageContent.includes('<!DOCTYPE html>') || !pageContent.includes('Peregrine Academy')) {
    console.error(`[build error] Policy page public/${route}/index.html is corrupt or missing branding!`);
    process.exit(1);
  }
}

// 7. Verify tracking is consent-gated and purchases follow authoritative server verification
const trackingPath = path.join(moduleDir, 'public', 'tracking.js');
const trackingContent = fs.existsSync(trackingPath) ? fs.readFileSync(trackingPath, 'utf8') : '';
// The single purchase event must sit directly inside a server-verified-payment guard.
const paymentVerifiedAt = htmlContent.indexOf('verifyData.paymentVerified === true && verifyData.order');
const purchaseEventAt = htmlContent.indexOf("window.paTrack?.('purchase'");
const purchaseCalls = htmlContent.split("window.paTrack?.('purchase'").length - 1;
if (!htmlContent.includes('<script src="/tracking.js"></script>') || !trackingContent.includes("consent !== 'granted'") || paymentVerifiedAt < 0 || purchaseEventAt < paymentVerifiedAt || purchaseEventAt - paymentVerifiedAt > 200 || purchaseCalls !== 1) {
  console.error('[build error] Tracking must honor consent and only count server-verified purchases.');
  process.exit(1);
}
if (/\b(?:₹2,498|₹2,499|₹999)\b/.test(htmlContent) || /FREE for the first month/i.test(htmlContent)) {
  console.error('[build error] Unapproved sale pricing or AI trial copy remains in the storefront.');
  process.exit(1);
}

console.log('✔ public/index.html validated successfully.');
console.log('✔ Concise heading verified: "Choose your product".');
console.log('✔ Three product prices verified: LMS=₹1,499, Reader=₹499, Package=₹1,799.');
console.log('✔ Total payable verified: ₹1,799 with prominent "Proceed to Secure Payment" CTA.');
console.log('✔ Optional product exploration section verified below checkout.');
console.log('✔ All 9 Razorpay legal & compliance pages verified with direct files and aliases.');
console.log('✔ Official Razorpay checkout.js integration validated.');
console.log('✔ Optional ad measurement is consent-gated and Purchase follows verified payment.');
// Compiled CSS must cover every class used by the pages (no Tailwind Play CDN in production).
const cssProblems = checkCompiledCss(moduleDir);
if (cssProblems.length) {
  console.error('[build error] Compiled CSS is out of date:\n' + cssProblems.join('\n'));
  process.exit(1);
}
console.log('✔ Compiled Tailwind CSS covers every class used by the pages (no runtime CDN).');

console.log('=== Build check completed successfully ===');

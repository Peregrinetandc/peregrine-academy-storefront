# Homepage 2027: handover for integration

Branch `feat/academy-storefront-2027`, from `main` at 2550e1b. Presentation only.

## Not changed (byte-identical to main in `public/index.html`)
Checkout block, commerce script, `/?product=` router, access-recovery form and its script. Nothing under
`src/api`, `src/lib`, `src/config`, `netlify/functions` or `supabase` is touched.

## Changed
- `public/index.html`: header menu, homepage sections, FAQ, footer text size, phone bar.
- `src/styles/site.input.css`: new source for `site.css`. Homepage classes start with `h27-`.
- `public/assets/fonts`: fonts now come from this site instead of Google Fonts (homepage only).
- `site.css` cache key is `?v=202702`, so returning visitors never get old CSS with new HTML.
- `public/pricing.html` and `pricing/index.html`: footer contrast, link size and year only.
- `tests/compiled-css.test.mjs`: one probe class swapped, because the old one is no longer used on the page.

## Rebuild and check
    npx tailwindcss@3.4.17 -c tailwind.site.config.cjs -i src/styles/site.input.css -o public/assets/css/site.css --minify
    npm run build && npm test
    python3 scripts/homepage-ui-check.py

## Before merging
1. Dr. Swalih approves the Malayalam wording. It is new copy and nobody has proofread it.
2. Open the preview on a real Android phone and a real iPhone, including one tap on each hero word's audio.
3. Load `/?product=bundle` on the preview and confirm products show as available. Do not pay.
4. Merge and release only with his separate approval. Rollback: revert the commit. There is no data to undo.

## Waiting for real material (do not fill with placeholders)
- Founder photo: replace `academy-seal-square.webp` in `#founder`, keep the 268 x 268 square and set real alt text.
- Other instructors: add to `#founder` with name, role, photo and consent.
- Reviews: only with written consent. Add before `#products`, inside `<section class="h27 h27-white">`:
  `<figure><blockquote lang="ml">Exact words</blockquote><figcaption>Real name, place, product bought</figcaption></figure>`
- Course screenshot: take it from the LMS after `feat/academy-learner-experience-2027` is live.
- `peregrine-academy-seal-480.webp` has an image-generator mark in its corner. The homepage now uses a crop without it.

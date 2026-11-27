/**
 * Tailwind v3.4.17 configuration for public/assets/css/pages.css (legal and information pages).
 * Identical to the theme those pages previously passed to the Play CDN. Regenerate with:
 *   npx tailwindcss@3.4.17 -c tailwind.pages.config.cjs -i src/styles/tailwind.input.css -o public/assets/css/pages.css --minify
 */
module.exports = {
  content: ['./public/*.html', './public/*/index.html', '!./public/index.html'],
  theme: {
    extend: {
      colors: {
        peregrine: { 50: '#f0fdf4', 100: '#dcfce7', 600: '#16a34a', 700: '#15803d', 800: '#166534', 900: '#064e3b', navy: '#0b192c', gold: '#c5a059' }
      }
    }
  }
};

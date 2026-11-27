/**
 * Tailwind v3.4.17 configuration for public/assets/css/site.css (homepage). Identical to the theme
 * the page previously passed to the Play CDN. Regenerate after changing classes in index.html:
 *   npx tailwindcss@3.4.17 -c tailwind.site.config.cjs -i src/styles/tailwind.input.css -o public/assets/css/site.css --minify
 * then run: node scripts/check-compiled-css.mjs
 */
module.exports = {
  content: ['./public/index.html', './public/tracking.js'],
  theme: {
    extend: {
      colors: {
        peregrine: {
          50: '#f0fdf4', 100: '#dcfce7', 200: '#bbf7d0', 300: '#86efac', 400: '#4ade80', 500: '#22c55e',
          600: '#16a34a', 700: '#15803d', 800: '#166534', 900: '#064e3b', 950: '#022c22',
          teal: '#0d9488', tealDark: '#115e59', tealDeep: '#042f2e', navy: '#0b192c', navyDark: '#060d17',
          navyMuted: '#1e293b', gold: '#c5a059', goldLight: '#e4caa0', goldDark: '#9a7532', goldMuted: '#d4af37',
          ivory: '#fcfaf7', warmIvory: '#f7f4ed', sand: '#f2ede4', parchment: '#fcfbf9'
        }
      },
      fontFamily: {
        sans: ['"Plus Jakarta Sans"', 'Inter', 'system-ui', '-apple-system', 'sans-serif'],
        serif: ['"Playfair Display"', 'Merriweather', 'Georgia', 'serif'],
        arabic: ['"IBM Plex Sans Arabic"', 'Amiri', 'serif'],
        amiri: ['"Amiri"', 'serif']
      },
      boxShadow: {
        book: '0 25px 50px -12px rgba(11, 25, 44, 0.25), 0 0 0 1px rgba(11, 25, 44, 0.05)',
        'subtle-elevated': '0 10px 30px -5px rgba(2, 44, 34, 0.06), 0 0 0 1px rgba(2, 44, 34, 0.04)',
        'gold-glow': '0 0 25px rgba(197, 160, 89, 0.22)'
      }
    }
  }
};

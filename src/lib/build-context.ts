/**
 * Netlify deploy context of this build. Netlify sets CONTEXT while building but NOT while functions
 * run, so build.js records it here. Empty means unknown, which hosted code treats as non-production.
 */
export const BUILD_CONTEXT: string = '';

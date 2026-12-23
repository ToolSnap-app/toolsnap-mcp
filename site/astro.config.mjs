import { defineConfig } from 'astro/config';
import sitemap from '@astrojs/sitemap';

export default defineConfig({
  site: 'https://mcp.toolsnap.app',
  output: 'static',
  trailingSlash: 'never',
  integrations: [sitemap()],
  // Astro 7 strips the space between inline elements by default ("POST to"
  // + <code> came out glued). `true` keeps the HTML rules of Astro 5 and 6.
  compressHTML: true,
  // Vite 8 minifies CSS with Lightning CSS, which adds the vendor prefixes for
  // these browsers (Vite's own defaults). Write only the standard property: a
  // hand-written `-webkit-backdrop-filter` after it made the standard one vanish.
  vite: {
    build: {
      cssTarget: ['chrome111', 'edge111', 'firefox114', 'safari16.4', 'ios16.4'],
    },
  },
});

import { defineConfig } from 'vitest/config';

export default defineConfig({
  // The service makes these files for the pages from src/languages. Tests read the pages from their source.
  plugins: [{
    name: 'page-texts',
    enforce: 'pre',
    resolveId(id, importer) {
      if (!importer?.includes('/src/page/client/')) return;
      if (id === './texts.js') return '\0page-texts';
      if (id === './languages.js') return '\0page-languages';
      if (id === './say.js') return new URL('./src/languages/say.mjs', import.meta.url).pathname.replace(/^\/(?=[A-Za-z]:)/, '');
    },
    async load(id) {
      if (id === '\0page-languages') return 'export const languages = [];';
      if (id === '\0page-texts') return 'export const texts = ' + JSON.stringify((await import('./src/languages/index.js')).english) + ';';
    },
  }],
  test: {
    include: ['src/**/*.test.ts'],
    exclude: ['dist/**', 'node_modules/**'],
    // Shared test machines can pause for several seconds.
    testTimeout: 20_000,
  },
});

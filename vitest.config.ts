import { configDefaults, defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Stryker copies the project into `.stryker-tmp/` while mutation testing;
    // never pick up those sandboxed copies as extra test files.
    exclude: [...configDefaults.exclude, '.stryker-tmp/**'],
    coverage: {
      include: ['src/index.ts'],
      // The library is a single module: keep it fully covered.
      thresholds: {
        statements: 100,
        branches: 100,
        functions: 100,
        lines: 100,
      },
    },
  },
});

import { configDefaults, defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Stryker copies the project into `.stryker-tmp/` while mutation testing;
    // never pick up those sandboxed copies as extra test files.
    exclude: [...configDefaults.exclude, '.stryker-tmp/**'],
  },
});

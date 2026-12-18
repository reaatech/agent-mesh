import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: false,
    environment: 'node',
    exclude: ['dist/**', 'node_modules/**'],
    coverage: {
      reporter: ['text', 'json-summary'],
    },
  },
});

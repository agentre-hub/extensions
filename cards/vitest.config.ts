import { defineConfig } from 'vitest/config';

export default defineConfig({
  root: import.meta.dirname,
  test: {
    environment: 'happy-dom',
    globals: true,
    include: ['src/**/*.spec.tsx'],
  },
});

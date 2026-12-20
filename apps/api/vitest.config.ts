import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    env: {
      DATABASE_URL: 'sqlite::memory:',
      NODE_ENV: 'test',
    },
  },
});

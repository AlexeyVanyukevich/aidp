import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'

// Two projects: every unit test runs in Node; a `*.dom.test.tsx` file runs in jsdom, where a
// test can press, focus and read ARIA state against the real component kit.
export default defineConfig({
  test: {
    projects: [
      {
        plugins: [react()],
        test: {
          name: 'unit',
          environment: 'node',
          include: ['tests/unit/**/*.test.{ts,tsx}'],
          exclude: ['tests/unit/**/*.dom.test.tsx', '**/node_modules/**'],
        },
      },
      {
        plugins: [react()],
        test: {
          name: 'dom',
          environment: 'jsdom',
          include: ['tests/unit/**/*.dom.test.tsx'],
          setupFiles: ['tests/unit/dom-setup.ts'],
          server: { deps: { inline: [/@zellige\//] } },
        },
      },
    ],
  },
})

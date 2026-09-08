import { defineConfig } from 'vitest/config'
import { WxtVitest } from 'wxt/testing/vitest-plugin'

/**
 * WXT's plugin supplies the auto-imports the entrypoints rely on
 * (`defineUnlistedScript`, `injectScript`) and a fake `browser` API, so the
 * WebMCP bridge can be exercised as the real modules rather than as copies.
 *
 * Note: test files must not live under `src/entrypoints/`. WXT scans that
 * directory and treats `foo.test.ts` as a second entrypoint named `foo`, which
 * fails the build. Tests for an entrypoint go beside their collaborator instead.
 */
export default defineConfig({
	plugins: [WxtVitest()],
	test: {
		name: 'extension',
		environment: 'happy-dom',
		include: ['src/**/*.test.ts'],
		silent: 'passed-only',
	},
})

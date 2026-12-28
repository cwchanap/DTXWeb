import { defineConfig } from 'vitest/config';
import { svelte, vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import path from 'path';

export default defineConfig({
	plugins: [svelte({ hot: false, preprocess: vitePreprocess() })],
	test: {
		environment: 'jsdom',
		globals: true,
		setupFiles: ['./src/tests/setup.ts'],
		// Exclude playwright tests and build outputs
		exclude: ['**/node_modules/**', '**/dist/**', '**/out/**', '**/src-tauri/**', '**/e2e/**'],
		server: {
			deps: {
				inline: [/^svelte/, /@lucide\/svelte/, /@testing-library\/svelte/, /@dtx\/common/],
				external: ['svelte/server']
			}
		},
		pool: 'forks',
		coverage: {
			provider: 'v8',
			reporter: ['text', 'json', 'html', 'lcov'],
			exclude: [
				'**/node_modules/**',
				'**/dist/**',
				'**/out/**',
				'**/build/**',
				'**/src-tauri/**',
				'**/tests/**',
				'**/test/**',
				'**/*.test.ts',
				'**/*.spec.ts',
				'**/vite.config.ts',
				'**/vitest.config.ts',
				'**/e2e/**'
			],
			include: ['src/**/*.{js,ts,svelte}'],
			all: true
		},
		deps: {
			// Tell Vitest to look for modules in the root directory as well
			moduleDirectories: ['node_modules', path.resolve(__dirname, '../..')]
		},
		env: {
			// Set test environment variables
			VITE_DTX_API_URL: 'http://localhost:5173',
			PUBLIC_SIMFILE_BUCKET_URL: 'http://localhost:5173'
		}
	},
	resolve: {
		alias: {
			'@': path.resolve(__dirname, './src/renderer/src'),
			$lib: path.resolve(__dirname, './src/renderer/src'),
			'svelte-i18n': path.resolve(__dirname, './src/tests/svelte-i18n-mock.ts'),
			'@dtx/common/components': path.resolve(
				__dirname,
				'../../__mocks__/@dtx/common/components.ts'
			)
		},
		conditions: ['browser']
	}
});

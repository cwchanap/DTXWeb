import { sveltekit } from '@sveltejs/kit/vite';
import wasm from 'vite-plugin-wasm';
import { defineConfig } from 'vite';
import { fileURLToPath } from 'url';
import path from 'path';
import tailwindcss from '@tailwindcss/vite';

const workspaceRoot = fileURLToPath(new URL('../../', import.meta.url));

export default defineConfig({
	envDir: workspaceRoot,
	plugins: [wasm(), tailwindcss(), sveltekit()],
	resolve: {
		alias: {
			'@': path.resolve(__dirname, 'src')
		}
	},
	optimizeDeps: {
		exclude: ['xa_decoder']
	},
	server: {
		fs: {
			allow: [workspaceRoot]
		}
	}
});

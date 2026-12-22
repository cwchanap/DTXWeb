// @vitest-environment node
//
// Runs the real decodeChartText from @dtx/common inside workerd (Miniflare),
// the runtime the publisher uses, so Shift_JIS and UTF-16 decoding are
// checked where they ship and not only under Node's TextDecoder. The module
// is transpiled with the workspace TypeScript compiler; it has no imports.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Miniflare } from 'miniflare';
import ts from 'typescript';

vi.setConfig({ testTimeout: 20_000, hookTimeout: 30_000 });

const ENCODING_UTILS = join(
	__dirname,
	'..',
	'..',
	'..',
	'common',
	'src',
	'lib',
	'chart',
	'encoding-utils.ts'
);

const ENTRY = `
import { decodeChartText } from './encoding-utils.js';
export default {
	async fetch(request) {
		const text = decodeChartText(await request.arrayBuffer());
		return Response.json({ text });
	}
};
`;

let mf: Miniflare;

beforeAll(() => {
	const transpiled = ts.transpileModule(readFileSync(ENCODING_UTILS, 'utf8'), {
		compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 }
	}).outputText;
	mf = new Miniflare({
		modules: [
			{ type: 'ESModule', path: 'index.js', contents: ENTRY },
			{ type: 'ESModule', path: 'encoding-utils.js', contents: transpiled }
		]
	});
});

afterAll(async () => {
	await mf?.dispose();
});

const decodeInWorkers = async (bytes: Uint8Array): Promise<string | null> => {
	const response = await mf.dispatchFetch('http://localhost/', {
		method: 'POST',
		body: bytes
	});
	const body = (await response.json()) as { text: string | null };
	return body.text;
};

const ascii = (text: string): number[] => [...text].map((char) => char.charCodeAt(0));

describe('decodeChartText in the Workers runtime', () => {
	it('decodes Shift_JIS chart text', async () => {
		// "#TITLE: 日本" and "#L1FILE: 曲.dtx" in Shift_JIS (checked with Python's codec).
		const title = new Uint8Array([...ascii('#TITLE: '), 0x93, 0xfa, 0x96, 0x7b]);
		const file = new Uint8Array([...ascii('#L1FILE: '), 0x8b, 0xc8, ...ascii('.dtx')]);

		await expect(decodeInWorkers(title)).resolves.toBe('#TITLE: 日本');
		await expect(decodeInWorkers(file)).resolves.toBe('#L1FILE: 曲.dtx');
	});

	it('decodes UTF-16LE with a BOM and strips the BOM', async () => {
		const text = '#L1FILE: 曲.dtx';
		const bytes = new Uint8Array([
			0xff,
			0xfe,
			...[...text].flatMap((c) => [c.charCodeAt(0) & 0xff, c.charCodeAt(0) >> 8])
		]);

		await expect(decodeInWorkers(bytes)).resolves.toBe(text);
	});

	it('decodes BOM-less UTF-8 Japanese text', async () => {
		await expect(decodeInWorkers(new TextEncoder().encode('#TITLE: 日本'))).resolves.toBe(
			'#TITLE: 日本'
		);
	});

	it('returns null for bytes no supported encoding accepts', async () => {
		await expect(decodeInWorkers(new Uint8Array([0x41, 0x81]))).resolves.toBeNull();
	});

	it('returns null for a malformed UTF-8 BOM instead of reinterpreting it as Shift_JIS', async () => {
		await expect(
			decodeInWorkers(new Uint8Array([0xef, 0xbb, 0xbf, 0x93, 0xfa]))
		).resolves.toBeNull();
	});
});

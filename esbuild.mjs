import * as esbuild from 'esbuild';
import * as fs from 'node:fs';
import * as path from 'node:path';

const isWatch = process.argv.includes('--watch');

/**
 * Strips legacy .woff and .ttf fallbacks from KaTeX CSS so only modern .woff2
 * fonts are bundled into dist/webview/fonts (saves ~1 MB in the VSIX).
 */
const katexWoff2OnlyPlugin = {
	name: 'katex-woff2-only',
	setup(build) {
		build.onLoad({ filter: /katex(?:-[a-z]+)?(?:\.min)?\.css$/ }, async (args) => {
			const raw = await fs.promises.readFile(args.path, 'utf8');
			const stripped = raw
				.replace(/,url\(fonts\/[^)]+\.woff\)\s*format\("woff"\)/g, '')
				.replace(/,url\(fonts\/[^)]+\.ttf\)\s*format\("truetype"\)/g, '');
			return {
				contents: stripped,
				loader: 'css',
				resolveDir: path.dirname(args.path),
			};
		});
	},
};

/** @type {esbuild.BuildOptions} */
const extensionConfig = {
	entryPoints: ['src/extension.ts'],
	bundle: true,
	platform: 'node',
	format: 'cjs',
	outfile: 'dist/extension.js',
	external: ['vscode'],
	sourcemap: true,
	logLevel: 'info',
};

/** @type {esbuild.BuildOptions} */
const webviewConfig = {
	entryPoints: {
		renderer: 'src/webview/renderer.ts',
	},
	bundle: true,
	platform: 'browser',
	target: ['chrome120'],
	format: 'esm',
	splitting: true,
	minify: !isWatch,
	sourcemap: true,
	outdir: 'dist/webview',
	chunkNames: 'chunks/[name]-[hash]',
	assetNames: 'fonts/[name]',
	loader: {
		'.woff2': 'file',
		'.woff': 'empty',
		'.ttf': 'empty',
	},
	plugins: [katexWoff2OnlyPlugin],
	logLevel: 'info',
};

async function main() {
	// Clean stale webview chunks before a fresh build
	fs.rmSync('dist/webview', { recursive: true, force: true });

	if (isWatch) {
		const [extCtx, webCtx] = await Promise.all([
			esbuild.context(extensionConfig),
			esbuild.context(webviewConfig),
		]);
		await Promise.all([extCtx.watch(), webCtx.watch()]);
		console.log('[esbuild] watching extension and webview bundles...');
		return;
	}

	await Promise.all([
		esbuild.build(extensionConfig),
		esbuild.build(webviewConfig),
	]);
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});

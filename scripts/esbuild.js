const fs = require('fs');
const path = require('path');
const esbuild = require('esbuild');

const production = process.argv.includes('--production');
const watch = process.argv.includes('--watch');

/** SQLite is loaded from the folder of the bundle. */
function copySqlite() {
    const source = path.dirname(require.resolve('node-sqlite3-wasm'));
    fs.mkdirSync('out', { recursive: true });
    fs.copyFileSync(path.join(source, 'node-sqlite3-wasm.wasm'), 'out/node-sqlite3-wasm.wasm');
}

async function main() {
    copySqlite();
    // Extension host (Node) context
    const extensionContext = await esbuild.context({
        entryPoints: ['src/extension.ts'],
        bundle: true,
        format: 'cjs',
        minify: production,
        sourcemap: !production,
        sourcesContent: false,
        platform: 'node',
        outfile: 'out/extension.js',
        external: ['vscode'],
        logLevel: 'warning',
        plugins: [esbuildProblemMatcherPlugin]
    });

    // Webview (browser) context: the monitor page script and its stylesheet.
    // The css entry point makes esbuild copy/minify it next to the js bundle,
    // so watch mode also picks up stylesheet changes.
    const webviewContext = await esbuild.context({
        entryPoints: ['src/webview/main.ts', 'src/webview/webview.css'],
        bundle: true,
        format: 'iife',
        minify: production,
        sourcemap: !production,
        sourcesContent: false,
        platform: 'browser',
        outdir: 'out/webview',
        logLevel: 'warning',
        plugins: [esbuildProblemMatcherPlugin]
    });

    if (watch) {
        await Promise.all([extensionContext.watch(), webviewContext.watch()]);
    } else {
        await extensionContext.rebuild();
        await webviewContext.rebuild();
        await Promise.all([extensionContext.dispose(), webviewContext.dispose()]);
    }
}

/**
 * @type {import('esbuild').Plugin}
 */
const esbuildProblemMatcherPlugin = {
    name: 'esbuild-problem-matcher',

    setup(build) {
        build.onStart(() => {
            console.log('[watch] build started');
        });
        build.onEnd(result => {
            result.errors.forEach(({ text, location }) => {
                console.error(`✘ [ERROR] ${text}`);
                if (location == null) return;
                console.error(`    ${location.file}:${location.line}:${location.column}:`);
            });
            console.log('[watch] build finished');
        });
    }
};

main().catch(e => {
    console.error(e);
    process.exit(1);
});

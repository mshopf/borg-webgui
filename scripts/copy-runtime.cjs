// Copies what the server and the browser need beside the compiled code. Nothing is fetched from other hosts at runtime.
const { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } = require ('node:fs');
const { dirname, join, resolve } = require ('node:path');

const root = resolve (__dirname, '..');
const modules = join (root, 'node_modules');
const copy = (from, to) => {
    mkdirSync (dirname (to), { recursive: true });
    copyFileSync (from, to);
};

// The bOt index tool and its binary reader stay JavaScript: copy both beside the emitted code that uses them.
for (const file of ['tree.js', 'dbuffer.js', 'borg.js']) copy (join (root, 'src/bot', file), join (root, 'dist/bot', file));

// The web UI: compiled modules are ES modules (also when tests import them), plus the stylesheet.
writeFileSync (join (root, 'public/app/package.json'), '{ "type": "module" }\n');
copy (join (root, 'src/web/styles.css'), join (root, 'public/app/styles.css'));

// Preact, loaded through the import map in public/index.html.
const vendor = join (root, 'public/vendor');
rmSync (vendor, { recursive: true, force: true });
for (const [from, to] of [['dist/preact.mjs', 'preact.mjs'], ['hooks/dist/hooks.mjs', 'hooks.mjs'], ['jsx-runtime/dist/jsxRuntime.mjs', 'jsx-runtime.mjs']]) {
    copy (join (modules, 'preact', from), join (vendor, 'preact', to));
}
copy (join (modules, 'preact/LICENSE'), join (vendor, 'preact/LICENSE'));

// Fonts (SIL Open Font License): the @font-face rules and every file they reference.
const fonts = join (root, 'public/fonts');
rmSync (fonts, { recursive: true, force: true });
for (const [name, stylesheets] of [['archivo', ['@fontsource-variable/archivo/index.css']], ['ibm-plex-mono', ['@fontsource/ibm-plex-mono/400.css', '@fontsource/ibm-plex-mono/500.css']]]) {
    let css = '';
    for (const stylesheet of stylesheets) {
        const source = join (modules, stylesheet);
        const text = readFileSync (source, 'utf8');
        for (const [, file] of text.matchAll (/url\(\.\/files\/([\w.-]+)\)/g)) copy (join (dirname (source), 'files', file), join (fonts, 'files', file));
        css += text + '\n';
    }
    writeFileSync (join (fonts, name + '.css'), css);
    copy (join (modules, dirname (stylesheets[0]), 'LICENSE'), join (fonts, name + '-LICENSE'));
}

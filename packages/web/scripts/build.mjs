// Web Functions に載せる .zip の中身を .build/ に作る。サーバーと画面のスクリプトを、それぞれ1つのファイルに束ねる。
// サーバーの依存パッケージは束ねず、node_modules に入れる。ADOT（NODE_OPTIONS で読み込む）の自動の計装は、
// node_modules から読み込まれたパッケージ（AWS SDK など）にしか効かない。
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { build } from 'esbuild';

const root = path.resolve(import.meta.dirname, '..');
const out = path.join(root, '.build');
fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(path.join(out, 'public'), { recursive: true });

await build({
  entryPoints: [path.join(root, 'src/index.ts')], outfile: path.join(out, 'index.js'),
  bundle: true, platform: 'node', format: 'esm', target: 'node24', minify: false, packages: 'external',
});
await build({
  entryPoints: [path.join(root, 'client/app.js')], outfile: path.join(out, 'public/app.js'),
  bundle: true, platform: 'browser', format: 'esm', target: 'es2022', minify: true,
});
fs.copyFileSync(path.join(root, 'client/index.html'), path.join(out, 'public/index.html'));
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
// 画面だけが使うパッケージ（@ag-ui/client、@ag-ui/core）は束ねたので、サーバーの分だけを入れる
const serverDeps = Object.fromEntries(Object.entries(pkg.dependencies).filter(([d]) => !d.startsWith('@ag-ui/')));
fs.writeFileSync(path.join(out, 'package.json'), JSON.stringify({ name: 'web', private: true, type: 'module', dependencies: serverDeps }, null, 2));
execFileSync('npm', ['install', '--omit=dev', '--os=linux', '--cpu=arm64', '--no-audit', '--no-fund'], { cwd: out, stdio: 'inherit' });
for (const f of ['index.js', 'public/app.js', 'public/index.html']) console.log(`${f.padEnd(20)} ${(fs.statSync(path.join(out, f)).size / 1024).toFixed(0)} KiB`);
console.log(`staged: ${execFileSync('du', ['-sh', out], { encoding: 'utf8' }).trim()}`);

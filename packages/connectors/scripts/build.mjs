// Runtime に載せる .zip の中身を .build/ に作る。つなぎ先ごとの入口を、それぞれ1つの .js に束ねる。
// 依存パッケージは束ねず、node_modules に入れる（自分のコードだけを束ねる）。ADOT（NODE_OPTIONS で読み込む）の自動の計装は、
// node_modules から読み込まれたパッケージ（AWS SDK など）にしか効かない。@opentelemetry/api も、ADOT が登録した実体を共有する。
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { build } from 'esbuild';

const root = path.resolve(import.meta.dirname, '..');
const out = path.join(root, '.build');
fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
for (const name of ['aws', 'github', 'status', 'activity']) {
  await build({
    entryPoints: [path.join(root, `src/${name}.ts`)], outfile: path.join(out, `${name}-main.js`),
    bundle: true, platform: 'node', format: 'esm', target: 'node22', packages: 'external',
    // ESM の束で、CommonJS の依存が require を使えるようにする
    banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
  });
}
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
fs.writeFileSync(path.join(out, 'package.json'), JSON.stringify({ name: 'connectors', private: true, type: 'module', dependencies: pkg.dependencies }, null, 2));
execFileSync('npm', ['install', '--omit=dev', '--os=linux', '--cpu=arm64', '--no-audit', '--no-fund'], { cwd: out, stdio: 'inherit' });
for (const f of fs.readdirSync(out).filter((f) => f.endsWith('.js'))) console.log(`${f.padEnd(16)} ${(fs.statSync(path.join(out, f)).size / 1024).toFixed(0)} KiB`);
console.log(`staged: ${execFileSync('du', ['-sh', out], { encoding: 'utf8' }).trim()}`);

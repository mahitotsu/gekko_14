// Runtime に載せる .zip の中身を .build/ に作る。つなぎ先ごとの入口を、それぞれ1つの .js に束ねる。
// トレースの部品（@opentelemetry/api と ADOT）は束ねず、node_modules に入れる。ADOT は NODE_OPTIONS で読み込まれ、
// 全体の tracer provider を @opentelemetry/api に登録する。束ねた別の実体を使うと、その登録が見えないことがある。
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { build } from 'esbuild';

const root = path.resolve(import.meta.dirname, '..');
const out = path.join(root, '.build');
fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
for (const name of ['aws', 'github']) {
  await build({
    entryPoints: [path.join(root, `src/${name}.ts`)], outfile: path.join(out, `${name}-main.js`),
    bundle: true, platform: 'node', format: 'esm', target: 'node22', external: ['@opentelemetry/api'],
    // ESM の束で、CommonJS の依存が require を使えるようにする
    banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
  });
}
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const runtimeDeps = Object.fromEntries(['@opentelemetry/api', '@aws/aws-distro-opentelemetry-node-autoinstrumentation'].map((d) => [d, pkg.dependencies[d]]));
fs.writeFileSync(path.join(out, 'package.json'), JSON.stringify({ name: 'connectors', private: true, type: 'module', dependencies: runtimeDeps }, null, 2));
execFileSync('npm', ['install', '--omit=dev', '--os=linux', '--cpu=arm64', '--no-audit', '--no-fund'], { cwd: out, stdio: 'inherit' });
for (const f of fs.readdirSync(out).filter((f) => f.endsWith('.js'))) console.log(`${f.padEnd(16)} ${(fs.statSync(path.join(out, f)).size / 1024).toFixed(0)} KiB`);
console.log(`staged: ${execFileSync('du', ['-sh', out], { encoding: 'utf8' }).trim()}`);

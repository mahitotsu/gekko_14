// Runtime に載せる .zip の中身を .build/ に作る。つなぎ先ごとの入口を、それぞれ1つの .js に束ねる。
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
    bundle: true, platform: 'node', format: 'esm', target: 'node22',
    // ESM の束で、CommonJS の依存が require を使えるようにする
    banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
  });
}
fs.writeFileSync(path.join(out, 'package.json'), JSON.stringify({ type: 'module' }));
for (const f of fs.readdirSync(out)) console.log(`${f.padEnd(16)} ${(fs.statSync(path.join(out, f)).size / 1024).toFixed(0)} KiB`);

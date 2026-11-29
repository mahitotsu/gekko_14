// Web Functions に載せる .zip の中身を .build/ に作る。サーバーと画面のスクリプトを、それぞれ1つのファイルに束ねる。
import fs from 'node:fs';
import path from 'node:path';
import { build } from 'esbuild';

const root = path.resolve(import.meta.dirname, '..');
const out = path.join(root, '.build');
fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(path.join(out, 'public'), { recursive: true });

await build({
  entryPoints: [path.join(root, 'src/index.ts')], outfile: path.join(out, 'index.js'),
  bundle: true, platform: 'node', format: 'esm', target: 'node24', minify: false,
  // ESM の束で、CommonJS の依存が require を使えるようにする
  banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
});
await build({
  entryPoints: [path.join(root, 'client/app.js')], outfile: path.join(out, 'public/app.js'),
  bundle: true, platform: 'browser', format: 'esm', target: 'es2022', minify: true,
});
fs.copyFileSync(path.join(root, 'client/index.html'), path.join(out, 'public/index.html'));
fs.writeFileSync(path.join(out, 'package.json'), JSON.stringify({ type: 'module' }));
for (const f of fs.readdirSync(out, { recursive: true })) {
  const p = path.join(out, String(f));
  if (fs.statSync(p).isFile()) console.log(`${String(f).padEnd(20)} ${(fs.statSync(p).size / 1024).toFixed(0)} KiB`);
}

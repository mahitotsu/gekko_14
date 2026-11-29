// スクリプト共通の小物。秘密の値は .local/（git の対象外）にだけ置く。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const localDir = path.join(root, '.local');
fs.mkdirSync(localDir, { recursive: true, mode: 0o700 });

export function outputs(stack = 'GekkoProbeStack') {
  const all = JSON.parse(fs.readFileSync(path.join(localDir, 'probe-outputs.json'), 'utf8'));
  return all[stack];
}

export function readLocal(name) {
  const p = path.join(localDir, name);
  return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : undefined;
}

export function writeLocal(name, data) {
  fs.writeFileSync(path.join(localDir, name), JSON.stringify(data, null, 2), { mode: 0o600 });
}

export function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : fallback;
}

export function decodeClaims(jwt) {
  return JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString('utf8'));
}

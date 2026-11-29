// Runtime に載せる .zip の中身を .build/ に作る。依存パッケージは linux-arm64 用だけを入れる（上限: 圧縮 250MB / 展開 750MB）。
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const out = path.join(root, '.build');
fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
fs.cpSync(path.join(root, 'dist'), path.join(out, 'dist'), { recursive: true });
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
fs.writeFileSync(path.join(out, 'package.json'), JSON.stringify({ name: pkg.name, private: true, type: 'module', dependencies: pkg.dependencies }, null, 2));
execFileSync('npm', ['install', '--omit=dev', '--os=linux', '--cpu=arm64', '--no-audit', '--no-fund'], { cwd: out, stdio: 'inherit' });
const du = execFileSync('du', ['-sh', out], { encoding: 'utf8' }).trim();
console.log(`staged: ${du}`);

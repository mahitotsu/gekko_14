// 同じスレッドで2回続けて呼び、会話の続き（SDK のセッションの再開）ができるかを確かめる。
//   node agui-multiturn.mjs [--via gateway|runtime]
import crypto from 'node:crypto';
import { runOnce } from './agui-run.mjs';
import { arg } from '../scripts/lib.mjs';

const via = arg('via', 'gateway');
const threadId = crypto.randomUUID();
const a = await runOnce({ via, threadId, prompt: '私の好きな果物は「かりん」です。覚えておいてください。「了解」とだけ答えてください。' });
console.log(JSON.stringify({ turn: 1, via, finished: a.finished, error: a.error, text: a.text, totalMs: a.totalMs }));
const b = await runOnce({ via, threadId, history: [...a.messages, a.reply], prompt: '私の好きな果物は何でしたか？果物の名前だけを答えてください。' });
console.log(JSON.stringify({ turn: 2, via, finished: b.finished, error: b.error, text: b.text, totalMs: b.totalMs }));

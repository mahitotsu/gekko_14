// 自分の claude.ai の setup-token を、自分のアカウントの AgentCore Identity（API キーの credential provider）に登録する。
//
// 使い方（ご自身の端末で実行してください）:
//   cd scripts && node register-setup-token.mjs
//   → 「setup-token を貼り付けて Enter」と表示されたら、トークンを貼り付けて Enter を押す（入力は画面に表示されない）。
//   環境変数 CLAUDE_SETUP_TOKEN が設定されていれば、入力は求めずにそれを使う。
//
// トークンの値は表示しない。表示するのは長さと形式だけ。
import {
  BedrockAgentCoreControlClient,
  CreateApiKeyCredentialProviderCommand,
  UpdateApiKeyCredentialProviderCommand,
  GetApiKeyCredentialProviderCommand,
} from '@aws-sdk/client-bedrock-agentcore-control';
import { arg } from './lib.mjs';

// 画面に表示せずに1行を読む（端末のエコーを止める）
function readHidden(prompt) {
  return new Promise((resolve, reject) => {
    const { stdin, stdout } = process;
    if (!stdin.isTTY) { reject(new Error('端末から実行してください（標準入力が端末ではありません）。')); return; }
    stdout.write(prompt);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    let value = '';
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') { finish(); return; }
        if (ch === '\u0003') { stdin.setRawMode(false); stdout.write('\n'); process.exit(130); } // Ctrl-C
        if (ch === '\u007f' || ch === '\b') { value = value.slice(0, -1); continue; }
        if (ch >= ' ') value += ch;
      }
    };
    const finish = () => { stdin.setRawMode(false); stdin.pause(); stdin.off('data', onData); stdout.write('\n'); resolve(value); };
    stdin.on('data', onData);
  });
}

const name = arg('name', 'claude-subscription');
const token = (process.env.CLAUDE_SETUP_TOKEN ?? await readHidden('setup-token を貼り付けて Enter（表示されません）: ')).replace(/\s+/g, '');
if (!token) {
  console.error('トークンが入力されませんでした。');
  process.exit(1);
}
if (!token.startsWith('sk-ant-oat')) {
  console.error(`想定した形式（sk-ant-oat...）ではありません（長さ ${token.length}）。登録を中止します。`);
  process.exit(1);
}

const client = new BedrockAgentCoreControlClient({ region: 'ap-northeast-1' });
let exists = true;
try {
  await client.send(new GetApiKeyCredentialProviderCommand({ name }));
} catch (e) {
  if (e.name === 'ResourceNotFoundException') exists = false; else throw e;
}

const res = exists
  ? await client.send(new UpdateApiKeyCredentialProviderCommand({ name, apiKey: token }))
  : await client.send(new CreateApiKeyCredentialProviderCommand({ name, apiKey: token, tags: { project: 'gekko' } }));

console.log(`${exists ? '更新' : '登録'}しました: provider=${name}, 長さ=${token.length}`);
console.log(`credentialProviderArn=${res.credentialProviderArn}`);

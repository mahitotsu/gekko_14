// 段階3: AgentCore Identity に、GitHub（GitHub App のユーザーのトークン）の OAuth2 の provider を作る。
//
// GitHub App のコールバックの URL は、provider を作ったときに決まる。そのため、2回に分けて実行する。
//   1. node create-github-provider.mjs
//      → 仮の値で provider を作り、コールバックの URL を表示する。これを GitHub App の Callback URL に入れる。
//   2. node create-github-provider.mjs --update
//      → GitHub App の Client ID と Client secret を入力する（secret は画面に表示されない）。provider を本物の値に更新する。
//
// secret の値は表示しない。表示するのは長さだけ。
import readline from 'node:readline/promises';
import {
  BedrockAgentCoreControlClient,
  CreateOauth2CredentialProviderCommand,
  UpdateOauth2CredentialProviderCommand,
  GetOauth2CredentialProviderCommand,
} from '@aws-sdk/client-bedrock-agentcore-control';
import { arg } from './lib.mjs';

const name = arg('name', 'github');
const update = process.argv.includes('--update');
const client = new BedrockAgentCoreControlClient({ region: 'ap-northeast-1' });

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

async function existing() {
  try { return await client.send(new GetOauth2CredentialProviderCommand({ name })); }
  catch (e) { if (e.name === 'ResourceNotFoundException') return undefined; throw e; }
}

const current = await existing();
if (!update) {
  const r = current ?? await client.send(new CreateOauth2CredentialProviderCommand({
    name,
    credentialProviderVendor: 'GithubOauth2',
    // 仮の値。GitHub App を作ったあとに --update で本物にする。
    oauth2ProviderConfigInput: { githubOauth2ProviderConfig: { clientId: 'placeholder-client-id', clientSecret: 'placeholder-client-secret' } },
    tags: { project: 'gekko' },
  }));
  console.log(`${current ? '既にあります' : '作りました'}: provider=${name}`);
  console.log(`GitHub App の Callback URL に入れる値: ${r.callbackUrl}`);
} else {
  if (!current) { console.error(`provider ${name} がありません。先に --update なしで実行してください。`); process.exit(1); }
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const clientId = (await rl.question('GitHub App の Client ID: ')).trim();
  rl.close();
  const clientSecret = (await readHidden('GitHub App の Client secret を貼り付けて Enter（表示されません）: ')).trim();
  if (!clientId || !clientSecret) { console.error('入力が空なので、中止します。'); process.exit(1); }
  await client.send(new UpdateOauth2CredentialProviderCommand({
    name,
    credentialProviderVendor: 'GithubOauth2',
    oauth2ProviderConfigInput: { githubOauth2ProviderConfig: { clientId, clientSecret } },
  }));
  console.log(`更新しました: provider=${name}, Client ID の長さ=${clientId.length}, secret の長さ=${clientSecret.length}`);
}

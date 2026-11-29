// デモデータ: テスト用ユーザー（me、other）に、メールアドレスと「確認済み」を管理者の操作で付ける。
// 段階3で、GitHub の確認済みのメールアドレスと照合するために使う。
//
// 使い方（ご自身の端末で実行してください）:
//   cd scripts && node set-demo-emails.mjs
//   → me には GitHub にサインインするメールアドレス、other には GitHub に登録していないメールアドレスを入力する。
//
// メールアドレスは Cognito にだけ渡す。ファイルには残さず、画面にも入力した文字以外は出さない。メールは送られない。
import readline from 'node:readline/promises';
import { CognitoIdentityProviderClient, AdminUpdateUserAttributesCommand } from '@aws-sdk/client-cognito-identity-provider';
import { outputs } from './lib.mjs';

const o = outputs();
const cip = new CognitoIdentityProviderClient({ region: 'ap-northeast-1' });
const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const prompts = {
  me: 'me のメールアドレス（GitHub にサインインするアドレス）: ',
  other: 'other のメールアドレス（GitHub に登録していないアドレス）: ',
};
for (const [username, prompt] of Object.entries(prompts)) {
  const email = (await rl.question(prompt)).trim();
  if (!EMAIL.test(email)) { console.error(`${username}: メールアドレスの形ではないので、飛ばします。`); continue; }
  await cip.send(new AdminUpdateUserAttributesCommand({
    UserPoolId: o.UserPoolId,
    Username: username,
    UserAttributes: [{ Name: 'email', Value: email }, { Name: 'email_verified', Value: 'true' }],
  }));
  console.log(`${username}: メールアドレスと確認済みを付けました（長さ ${email.length}）。`);
}
rl.close();

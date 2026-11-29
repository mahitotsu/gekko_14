// テスト用のユーザー（me と other）を作る。パスワードは乱数で作り、.local/users.json にだけ保存する。
import crypto from 'node:crypto';
import { CognitoIdentityProviderClient, AdminCreateUserCommand, AdminSetUserPasswordCommand } from '@aws-sdk/client-cognito-identity-provider';
import { outputs, readLocal, writeLocal } from './lib.mjs';

const o = outputs();
const cip = new CognitoIdentityProviderClient({ region: 'ap-northeast-1' });
const users = readLocal('users.json') ?? {};

for (const username of ['me', 'other']) {
  if (users[username]) continue;
  const password = `${crypto.randomBytes(18).toString('base64url')}Aa1!`;
  await cip.send(new AdminCreateUserCommand({ UserPoolId: o.UserPoolId, Username: username, MessageAction: 'SUPPRESS' }));
  await cip.send(new AdminSetUserPasswordCommand({ UserPoolId: o.UserPoolId, Username: username, Password: password, Permanent: true }));
  users[username] = { password };
  console.log(`created ${username}`);
}
writeLocal('users.json', users);

// テスト用のユーザーを作り、表示名（name、given_name、family_name）を付ける。パスワードは乱数で作り、.local/users.json にだけ保存する。
// - chikage.sanjo（三条 千景）: デモの主役。scripts/login.mjs と bench/*.mjs の既定
// - minato.wakasa（若狭 湊）: 相手役。他人の情報が取れないことを確かめるのに使う
// 照合用のメールアドレス（段階3）は、set-demo-emails.mjs で付ける。
import crypto from 'node:crypto';
import {
  CognitoIdentityProviderClient, AdminCreateUserCommand, AdminSetUserPasswordCommand, AdminUpdateUserAttributesCommand,
} from '@aws-sdk/client-cognito-identity-provider';
import { outputs, readLocal, writeLocal } from './lib.mjs';

const USERS = [
  { username: 'chikage.sanjo', given: '千景', family: '三条' },
  { username: 'minato.wakasa', given: '湊', family: '若狭' },
];

const o = outputs();
const cip = new CognitoIdentityProviderClient({ region: 'ap-northeast-1' });
const users = readLocal('users.json') ?? {};

for (const u of USERS) {
  if (!users[u.username]) {
    const password = `${crypto.randomBytes(18).toString('base64url')}Aa1!`;
    await cip.send(new AdminCreateUserCommand({ UserPoolId: o.UserPoolId, Username: u.username, MessageAction: 'SUPPRESS' }));
    await cip.send(new AdminSetUserPasswordCommand({ UserPoolId: o.UserPoolId, Username: u.username, Password: password, Permanent: true }));
    users[u.username] = { password };
    console.log(`created ${u.username}`);
  }
  const attrs = [];
  if (u.given) {
    attrs.push({ Name: 'given_name', Value: u.given }, { Name: 'family_name', Value: u.family }, { Name: 'name', Value: `${u.family} ${u.given}` });
  }
  if (attrs.length) {
    await cip.send(new AdminUpdateUserAttributesCommand({ UserPoolId: o.UserPoolId, Username: u.username, UserAttributes: attrs }));
    console.log(`${u.username}: ${attrs.map((a) => a.Name).join(', ')} を付けました`);
  }
}
writeLocal('users.json', users);

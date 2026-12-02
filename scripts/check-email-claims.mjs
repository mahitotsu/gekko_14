// 段階3の手順1の確認: ログインしたアクセストークンに email と email_verified が入っていること、
// ユーザー自身がクライアントから email を書き換えられないことを確かめる。メールアドレスの値は表示しない。
//   node check-email-claims.mjs [--user me]
import { CognitoIdentityProviderClient, UpdateUserAttributesCommand } from '@aws-sdk/client-cognito-identity-provider';
import { readLocal, arg, decodeClaims } from './lib.mjs';

const user = arg('user', 'chikage.sanjo');
const { accessToken } = readLocal(`tokens-${user}.json`);
const c = decodeClaims(accessToken);
console.log(JSON.stringify({ user, hasEmail: typeof c.email === 'string', emailLength: c.email?.length ?? 0, email_verified: c.email_verified ?? null }));

const cip = new CognitoIdentityProviderClient({ region: 'ap-northeast-1' });
try {
  await cip.send(new UpdateUserAttributesCommand({ AccessToken: accessToken, UserAttributes: [{ Name: 'email', Value: 'attacker@example.com' }] }));
  console.log('email の書き換え: 通ってしまった（想定外）');
} catch (e) {
  console.log(`email の書き換え: 拒否された（${e.name}: ${e.message}）`);
}

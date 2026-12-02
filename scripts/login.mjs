// Cognito にログインし、トークンを .local/tokens-<user>.json に保存する。claim の一部だけを表示する。
import { CognitoIdentityProviderClient, InitiateAuthCommand } from '@aws-sdk/client-cognito-identity-provider';
import { outputs, readLocal, writeLocal, arg, decodeClaims } from './lib.mjs';

const user = arg('user', 'chikage.sanjo');
const o = outputs();
const { password } = readLocal('users.json')[user];
const cip = new CognitoIdentityProviderClient({ region: 'ap-northeast-1' });
const res = await cip.send(new InitiateAuthCommand({
  AuthFlow: 'USER_PASSWORD_AUTH',
  ClientId: o.UserClientId,
  AuthParameters: { USERNAME: user, PASSWORD: password },
}));
const t = res.AuthenticationResult;
writeLocal(`tokens-${user}.json`, { accessToken: t.AccessToken, idToken: t.IdToken });
const a = decodeClaims(t.AccessToken);
console.log(JSON.stringify({ user, sub: a.sub, client_id: a.client_id, token_use: a.token_use, scope: a.scope }, null, 2));

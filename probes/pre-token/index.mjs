// Cognito の pre-token-generation トリガー（V2）。
// AssumeRoleWithWebIdentity で SourceIdentity とセッションタグを付けるための claim を、ID トークンとアクセストークンに入れる。
// アクセストークンには、外部のサービスとの照合に使うメールアドレス（email、email_verified）も入れる。
// 平らな形（https://aws.amazon.com/tags/principal_tags/<Key>）を使う。
export const handler = async (event) => {
  // ユーザーのいないトークン（M2M）では、何も足さない
  if (!event.request?.userAttributes?.sub) return event;
  const sub = event.request.userAttributes.sub;
  const claims = {
    'https://aws.amazon.com/source_identity': sub,
    'https://aws.amazon.com/tags/principal_tags/user': sub,
  };
  console.log(JSON.stringify({ triggerSource: event.triggerSource, clientId: event.callerContext?.clientId, version: event.version }));
  // 段階3: 外部のサービスとの照合のため、アクセストークンにもメールアドレスと確認済みかを入れる（ID トークンには元から入る）
  const attrs = event.request.userAttributes;
  const accessClaims = { ...claims };
  if (attrs.email) {
    accessClaims.email = attrs.email;
    accessClaims.email_verified = attrs.email_verified === 'true';
  }
  event.response = {
    claimsAndScopeOverrideDetails: {
      idTokenGeneration: { claimsToAddOrOverride: claims },
      accessTokenGeneration: { claimsToAddOrOverride: accessClaims },
    },
  };
  return event;
};

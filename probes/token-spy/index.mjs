// 診断用: AgentCore Identity がトークン交換で送るリクエストの「形」だけを記録する。
// トークンや secret の値は記録しない（項目名、token_type の値、長さだけ）。
export const handler = async (event) => {
  const host = event.requestContext?.domainName;
  const path = event.rawPath;
  if (path.endsWith('/.well-known/openid-configuration')) {
    const base = `https://${host}`;
    return json(200, {
      issuer: base,
      token_endpoint: `${base}/token`,
      authorization_endpoint: `${base}/authorize`,
      jwks_uri: `${base}/jwks`,
      response_types_supported: ['code'],
      grant_types_supported: ['client_credentials', 'urn:ietf:params:oauth:grant-type:token-exchange'],
    });
  }
  if (path.endsWith('/token')) {
    const raw = event.isBase64Encoded ? Buffer.from(event.body ?? '', 'base64').toString() : (event.body ?? '');
    const form = Object.fromEntries(new URLSearchParams(raw));
    const shape = {};
    for (const [k, v] of Object.entries(form)) {
      shape[k] = /token_type$|^grant_type$|^scope$|^audience$|^resource$|^client_id$/.test(k) ? v : `<${v.length} chars>`;
    }
    const headerNames = Object.keys(event.headers ?? {});
    const authScheme = (event.headers?.authorization ?? '').split(' ')[0] || null;
    console.log(JSON.stringify({ probe: 'token-spy', shape, headerNames, authScheme }));
    return json(400, { error: 'invalid_request', error_description: 'token-spy recorded the request shape' });
  }
  return json(404, {});
};
const json = (statusCode, body) => ({ statusCode, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

// AgentCore Runtime 上で、文書だけでは分からない点を確かめるプローブ。
// 秘密の値は返さない。トークンは「あるか・長さ・形式」だけを返す。
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import {
  BedrockAgentCoreClient,
  GetResourceApiKeyCommand,
  GetResourceOauth2TokenCommand,
} from '@aws-sdk/client-bedrock-agentcore';
import { bind } from './bind.js';

const client = new BedrockAgentCoreClient({ region: process.env.AWS_REGION });
const SENSITIVE = /authorization|token|cookie|secret|credential/i;

function describeValue(v) {
  const s = String(v ?? '');
  const scheme = s.includes(' ') ? s.split(' ')[0] : undefined;
  return { present: s.length > 0, length: s.length, scheme };
}

function redactHeaders(headers) {
  const out = {};
  for (const [k, v] of Object.entries(headers)) {
    out[k] = SENSITIVE.test(k) ? describeValue(v) : v;
  }
  return out;
}

function findHeader(headers, re) {
  const key = Object.keys(headers).find((k) => re.test(k));
  return key ? { key, value: headers[key] } : undefined;
}

function decodeJwtClaims(jwt) {
  try {
    const [, payload] = jwt.split('.');
    return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    return undefined;
  }
}

function environmentReport() {
  const tryRun = (cmd, args) => {
    try { return execFileSync(cmd, args, { encoding: 'utf8', timeout: 5000 }).trim(); } catch (e) { return `ERROR: ${e.message}`; }
  };
  const writable = (dir) => {
    try { const f = `${dir}/.probe-${process.pid}`; fs.writeFileSync(f, 'x'); fs.unlinkSync(f); return true; } catch { return false; }
  };
  return {
    node: process.version,
    arch: process.arch,
    platform: process.platform,
    cpus: os.cpus().length,
    memMB: Math.round(os.totalmem() / 1024 / 1024),
    home: os.homedir(),
    cwd: process.cwd(),
    user: tryRun('id', []),
    writable: { home: writable(os.homedir()), tmp: writable('/tmp'), cwd: writable(process.cwd()) },
    df: tryRun('df', ['-h', '/tmp', os.homedir()]),
    childProcess: tryRun('uname', ['-a']),
    envNames: Object.keys(process.env).filter((k) => /^(AWS|BEDROCK|AGENTCORE|RUNTIME)/i.test(k)).sort(),
  };
}

async function handle(body, headers) {
  const workload = findHeader(headers, /workload.*access.*token/i);
  const base = {
    receivedHeaders: redactHeaders(headers),
    workloadAccessTokenHeader: workload ? { name: workload.key, ...describeValue(workload.value) } : null,
  };
  const action = body.action ?? 'env';

  if (action === 'env') return { ...base, environment: environmentReport() };

  if (!workload) return { ...base, error: 'workload access token header not found' };

  if (action === 'identity-apikey') {
    const res = await client.send(new GetResourceApiKeyCommand({
      workloadIdentityToken: workload.value,
      resourceCredentialProviderName: body.providerName,
    }));
    const key = res.apiKey ?? '';
    return { ...base, apiKey: { length: key.length, looksLikeClaudeOAuthToken: key.startsWith('sk-ant-oat') } };
  }

  if (action === 'identity-obo') {
    const res = await client.send(new GetResourceOauth2TokenCommand({
      workloadIdentityToken: workload.value,
      resourceCredentialProviderName: body.providerName,
      scopes: body.scopes ?? [],
      oauth2Flow: 'ON_BEHALF_OF_TOKEN_EXCHANGE',
      ...(body.audiences ? { audiences: body.audiences } : {}),
    }));
    return {
      ...base,
      exchanged: res.accessToken ? { ...describeValue(res.accessToken), claims: decodeJwtClaims(res.accessToken) } : null,
      authorizationUrl: res.authorizationUrl ? true : false,
      sessionStatus: res.sessionStatus,
    };
  }

  if (action === 'bind') return { ...base, bind: await bind(client, body, headers, workload.value) };

  return { ...base, error: `unknown action: ${action}` };
}

const server = http.createServer((req, res) => {
  if (req.method === 'GET' && req.url === '/ping') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'Healthy' }));
    return;
  }
  if (req.method === 'POST' && req.url?.startsWith('/invocations')) {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', async () => {
      let body = {};
      try { body = raw ? JSON.parse(raw) : {}; } catch { /* keep empty */ }
      try {
        const result = await handle(body, req.headers);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      } catch (e) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.name, message: e.message }));
      }
    });
    return;
  }
  res.writeHead(404);
  res.end();
});

server.listen(8080, '0.0.0.0', () => console.log('probe listening on 8080'));

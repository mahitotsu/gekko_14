import * as fs from 'node:fs';
import * as path from 'node:path';
import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as s3assets from 'aws-cdk-lib/aws-s3-assets';
import * as agentcore from 'aws-cdk-lib/aws-bedrockagentcore';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { toolSchemaPayload } from './tool-schemas';

/**
 * 段階1の手順 1-0 で、文書だけでは分からない点を実機で確かめるための最小構成。
 *
 * - Cognito（Essentials）: 利用者用のクライアントと、エージェント（actor）用の M2M クライアント
 * - エージェント用 Gateway（gekko-agent、プロトコルの指定なし）: Cognito JWT で受け付け、エージェントの Runtime（HTTP ターゲット）へ
 *   JWT_PASSTHROUGH で渡す（区間①）
 * - ツール用 Gateway（gekko-tools、MCP）: つなぎ先の中継（MCP ターゲット）のツールを1つの MCP サーバーにまとめる。
 *   利用者の JWT を、つなぎ先ごとの宛先（aud）のトークンに交換して渡す（区間②、段階3）
 *   Runtime のターゲットは MCP の Gateway に置けず、信頼の境界も違うので、Gateway を分ける。
 * - Cognito ユーザー → AWS ロールセッション（B5）、Claude Agent SDK のエージェント
 * プローブの Runtime（probes/runtime-probe）は、B5 をエージェントに移したので削除した。
 */
export class ProbeStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // ---------- Cognito ----------
    const userPool = new cognito.UserPool(this, 'UserPool', {
      userPoolName: 'gekko-probe',
      featurePlan: cognito.FeaturePlan.ESSENTIALS,
      selfSignUpEnabled: false,
      signInAliases: { username: true },
      // 段階3: メールアドレスを、外部のサービスとの照合に使う。書き換えるときは、新しい値の確認が済むまで古い値を有効にしておく。
      autoVerify: { email: true },
      keepOriginal: { email: true },
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const domain = userPool.addDomain('Domain', {
      cognitoDomain: { domainPrefix: `gekko-probe-${this.account}` },
      // トークン交換はマネージドログイン（バージョン2）でしか使えない（token_exchange_requires_managed_login）
      managedLoginVersion: cognito.ManagedLoginVersion.NEWER_MANAGED_LOGIN,
    });

    const agentScope = new cognito.ResourceServerScope({ scopeName: 'act', scopeDescription: 'agent acts on behalf of a user' });
    const resourceServer = userPool.addResourceServer('AgentResourceServer', {
      identifier: 'agent',
      scopes: [agentScope],
    });

    // 利用者（自分）が CLI からログインするためのクライアント
    // クライアントからは email を書き換えさせない（照合に使うため）。書き込みを許すのは nickname だけ。
    const writeOnlyNickname = new cognito.ClientAttributes().withStandardAttributes({ nickname: true });
    const userClient = userPool.addClient('UserClient', {
      userPoolClientName: 'user-cli',
      generateSecret: false,
      authFlows: { userPassword: true },
      writeAttributes: writeOnlyNickname,
      accessTokenValidity: cdk.Duration.minutes(60),
      idTokenValidity: cdk.Duration.minutes(60),
    });

    // エージェントの身元（actor）とトークン交換に使う M2M クライアント
    const agentClient = new cognito.CfnUserPoolClient(this, 'AgentClient', {
      userPoolId: userPool.userPoolId,
      clientName: 'agent-actor',
      generateSecret: true,
      allowedOAuthFlowsUserPoolClient: true,
      allowedOAuthFlows: ['client_credentials'],
      allowedOAuthScopes: ['agent/act'],
      explicitAuthFlows: ['ALLOW_TOKEN_EXCHANGE_DELEGATION', 'ALLOW_REFRESH_TOKEN_AUTH'],
      supportedIdentityProviders: ['COGNITO'],
      writeAttributes: ['nickname'],
    });
    agentClient.node.addDependency(resourceServer);

    const discoveryUrl = `https://cognito-idp.${this.region}.amazonaws.com/${userPool.userPoolId}/.well-known/openid-configuration`;

    // ---------- Gateway（エージェント用とツール用）----------
    const agentcoreServiceRole = (id: string) => new iam.Role(this, id, {
      assumedBy: new iam.ServicePrincipal('bedrock-agentcore.amazonaws.com', {
        conditions: {
          StringEquals: { 'aws:SourceAccount': this.account },
          ArnLike: { 'aws:SourceArn': `arn:aws:bedrock-agentcore:${this.region}:${this.account}:*` },
        },
      }),
    });
    // エージェント用: 外向きは JWT_PASSTHROUGH なので、トークンの取得の権限は要らない。Runtime の呼び出しだけを、下で付ける。
    const agentGatewayRole = agentcoreServiceRole('AgentGatewayRole');
    const agentGateway = new agentcore.CfnGateway(this, 'AgentGateway', {
      name: 'gekko-agent',
      description: 'Entry point for the AG-UI agent runtime (HTTP target)',
      roleArn: agentGatewayRole.roleArn,
      authorizerType: 'CUSTOM_JWT',
      authorizerConfiguration: {
        customJwtAuthorizer: { discoveryUrl, allowedClients: [userClient.userPoolClientId] },
      },
      exceptionLevel: 'DEBUG',
    });

    // ツール用: 利用者の JWT を、B5 の中継（下）経由で Cognito のトークンと交換して、つなぎ先の中継に渡す。
    // 交換の provider（cognito-token-exchange）は scripts/create-token-exchange-provider.mjs で作る。送り元の識別に STS の JWT（AWS_IAM_ID_TOKEN_JWT）を使う。
    const tokenExchangeProvider = 'cognito-token-exchange';
    const toolsGatewayRole = agentcoreServiceRole('ToolsGatewayRole');
    const vault = (provider: string) => [
      `arn:aws:bedrock-agentcore:${this.region}:${this.account}:workload-identity-directory/default`,
      `arn:aws:bedrock-agentcore:${this.region}:${this.account}:workload-identity-directory/default/workload-identity/*`,
      `arn:aws:bedrock-agentcore:${this.region}:${this.account}:token-vault/default`,
      `arn:aws:bedrock-agentcore:${this.region}:${this.account}:token-vault/default/oauth2credentialprovider/${provider}`,
    ];
    toolsGatewayRole.addToPolicy(new iam.PolicyStatement({
      actions: ['bedrock-agentcore:GetWorkloadAccessToken', 'bedrock-agentcore:GetWorkloadAccessTokenForJWT', 'bedrock-agentcore:GetResourceOauth2Token'],
      resources: vault(tokenExchangeProvider),
    }));
    toolsGatewayRole.addToPolicy(new iam.PolicyStatement({ actions: ['sts:GetWebIdentityToken'], resources: ['*'] }));
    // セマンティック検索は、ターゲットがある Gateway にはあとから有効にできない（"Search type cannot be updated to SEMANTIC
    // for a gateway with 1 or more targets"）。そのため、検索を有効にした Gateway を新しい名前（gekko-tools-v2）で作り直した。
    const toolsGateway = new agentcore.CfnGateway(this, 'ToolsGatewayV2', {
      name: 'gekko-tools-v2',
      description: 'MCP gateway that aggregates the connector MCP servers (AWS MCP, GitHub MCP)',
      roleArn: toolsGatewayRole.roleArn,
      protocolType: 'MCP',
      protocolConfiguration: { mcp: {
        // 確かめた版だけにする（2026-07-28 はエリシテーションの仕組みが違う）
        supportedVersions: ['2025-11-25', '2025-06-18'],
        // セッション: 会話ごとに、つなぎ先の中継とのセッションを持つ。エリシテーションの前提でもある。
        sessionConfiguration: { sessionTimeoutInSeconds: 3600 },
        streamingConfiguration: { enableResponseStreaming: true },
        // セマンティック検索: Gateway が x_amz_bedrock_agentcore_search のツールを足す。ターゲットが DEFAULT のときだけ動く。
        searchType: 'SEMANTIC',
      } },
      authorizerType: 'CUSTOM_JWT',
      authorizerConfiguration: {
        customJwtAuthorizer: { discoveryUrl, allowedClients: [userClient.userPoolClientId] },
      },
      exceptionLevel: 'DEBUG',
    });

    // トレース（X-Ray、Transaction Search で aws/spans に入る）を配信する。Gateway と Runtime に付ける。
    const deliverTraces = (prefix: string, resourceArn: string, name: string) => {
      const source = new logs.CfnDeliverySource(this, `${prefix}TraceSource`, { name: `${name}-traces`, logType: 'TRACES', resourceArn });
      const destination = new logs.CfnDeliveryDestination(this, `${prefix}TraceDestination`, { name: `${name}-traces`, deliveryDestinationType: 'XRAY' });
      new logs.CfnDelivery(this, `${prefix}TraceDelivery`, { deliverySourceName: source.name, deliveryDestinationArn: destination.attrArn }).addDependency(source);
    };
    // コードのスパン: ADOT（Node.js）を読み込み、X-Ray の OTLP エンドポイントへ直接送る（SigV4 で署名される）。
    // 自動の計装（http、fetch、AWS SDK）を使う。コードは、意味を載せる内側のスパンと、文脈の受け渡しだけを持つ（packages/*/src/tracing.ts）。
    // 伏せる属性: AWS SDK の計装が記録する一時認証情報のアクセスキー ID と、URL のクエリ（値を REDACTED に置き換える）。
    // サンプリング: 入口（BFF）はすべて記録する。その先（エージェント、中継）は、呼び出し元から続くトレースだけを記録し、
    // 自分から始まるトレースは記録しない。Runtime のヘルスチェック（ping）と、エージェントの中のプロキシへのローカルの要求が、
    // 親のないトレースとして大量にできるため。
    const otelEnv = (serviceName: string, entry = false): Record<string, string> => ({
      NODE_OPTIONS: '--require @aws/aws-distro-opentelemetry-node-autoinstrumentation/register',
      OTEL_SERVICE_NAME: serviceName,
      OTEL_TRACES_EXPORTER: 'otlp',
      OTEL_EXPORTER_OTLP_TRACES_PROTOCOL: 'http/protobuf',
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: `https://xray.${this.region}.amazonaws.com/v1/traces`,
      OTEL_METRICS_EXPORTER: 'none',
      OTEL_LOGS_EXPORTER: 'none',
      OTEL_AWS_APPLICATION_SIGNALS_ENABLED: 'false',
      OTEL_NODE_DISABLED_INSTRUMENTATIONS: 'net,dns,fs',
      AWS_REDACT_SPAN_ATTRIBUTES: 'aws.auth.account.access_key,aws.remote.resource.account.access_key,url.query,url.full,http.url',
      ...(entry
        // 入口は、受け取った要求のトレースのヘッダーに関係なく記録する。Lambda（Web Functions）は、関数のトレースが無効でも
        // X-Amzn-Trace-Id（Sampled=0）を付けて渡すので、親に従う設定では、すべて捨てられる。
        ? { OTEL_TRACES_SAMPLER: 'always_on' }
        : { OTEL_TRACES_SAMPLER: 'parentbased_traceidratio', OTEL_TRACES_SAMPLER_ARG: '0' }),
    });
    const xrayWrite = new iam.PolicyStatement({
      actions: ['xray:PutTraceSegments', 'xray:PutTelemetryRecords', 'xray:GetSamplingRules', 'xray:GetSamplingTargets', 'xray:GetSamplingStatisticSummaries', 'cloudwatch:PutMetricData'],
      resources: ['*'],
    });

    // 統制と可観測性（両方の Gateway に付ける）
    const governGateway = (prefix: string, gw: agentcore.CfnGateway, name: string) => {
      // Cognito のユーザー（sub）ごとのレート制限（1分3回で効くことを確かめたあと、1分120回にした）
      new agentcore.CfnGatewayRateLimit(this, `${prefix}PerUserLimit`, {
        gatewayIdentifier: gw.attrGatewayIdentifier,
        description: 'per Cognito user',
        dimensionKeys: ['$.context.jwt.sub'],
        entries: [{ dimensions: { '$.context.jwt.sub': '*' }, requests: [{ rate: 120, period: 'minute' }] }],
      });
      // ログを CloudWatch Logs へ（リクエストとレスポンスの本文も残るので、保存期間は1日）
      const logGroup = new logs.LogGroup(this, `${prefix}Logs`, {
        logGroupName: `/aws/vendedlogs/bedrock-agentcore/gateway/APPLICATION_LOGS/${name}`,
        retention: logs.RetentionDays.ONE_DAY,
        removalPolicy: cdk.RemovalPolicy.DESTROY,
      });
      const logSource = new logs.CfnDeliverySource(this, `${prefix}LogSource`, { name: `${name}-logs`, logType: 'APPLICATION_LOGS', resourceArn: gw.attrGatewayArn });
      const logDestination = new logs.CfnDeliveryDestination(this, `${prefix}LogDestination`, { name: `${name}-logs`, destinationResourceArn: logGroup.logGroupArn });
      new logs.CfnDelivery(this, `${prefix}LogDelivery`, { deliverySourceName: logSource.name, deliveryDestinationArn: logDestination.attrArn }).addDependency(logSource);
      // トレース。レート制限の判定に使った値（sub）などが、スパンの属性に入る。
      deliverTraces(prefix, gw.attrGatewayArn, name);
    };
    governGateway('AgentGateway', agentGateway, 'gekko-agent');
    governGateway('ToolsGatewayV2', toolsGateway, 'gekko-tools-v2');


    // ---------- Cognito ユーザー → AWS ロールセッション（採用した方式 B5） ----------
    // 流れ: Runtime のエージェント → AgentCore Identity の OBO（GetResourceOauth2Token）→ 中継（送り元の識別と
    //       subject_token_type の付け直し）→ Cognito のトークン交換 → AssumeRoleWithWebIdentity
    // 比較した B1〜B4 のリソースは削除した（結果は docs/research/notes/01-preliminary-findings.md の10〜14節、
    // B4 の交換サーバーのソースは再現用に probes/rfc8693-sts に残している）。
    const issuer = `cognito-idp.${this.region}.amazonaws.com/${userPool.userPoolId}`;
    // 交換後のアクセストークンに aud を入れるためのリソースサーバー（スコープなし）。
    // Cognito のアクセストークンには通常 aud がなく、IAM の OIDC フェデレーションは aud を必須とする。
    // ツール用 Gateway は、つなぎ先ごとに、この宛先でトークンを交換する（connector-aws は、それでそのままロールを引き受ける）。
    const awsRoleAudience = 'https://aws-role.gekko.internal';
    userPool.addResourceServer('AwsRoleResourceServer', { identifier: awsRoleAudience, userPoolResourceServerName: 'aws-role' });
    // GitHub の中継の宛先。中継の Runtime は、この宛先のトークンだけを受け付ける（利用者の元のトークンでは直接呼べない）。
    const githubConnectorAudience = 'https://github-connector.gekko.internal';
    userPool.addResourceServer('GithubConnectorResourceServer', { identifier: githubConnectorAudience, userPoolResourceServerName: 'github-connector' });
    // アクティビティの中継の宛先（OBO、OAuth のまま）。GitHub と同じく、この宛先に交換したトークンだけを受け付ける。
    const activityConnectorAudience = 'https://activity.gekko.internal';
    userPool.addResourceServer('ActivityConnectorResourceServer', { identifier: activityConnectorAudience, userPoolResourceServerName: 'activity-connector' });
    // サイトの稼働状況（2LO、client_credentials）。ユーザーのいないトークンで、スコープ read を持つクライアントだけが読める。
    const statusIdentifier = 'https://status.gekko.internal';
    const statusScope = `${statusIdentifier}/read`;
    const statusResourceServer = userPool.addResourceServer('StatusResourceServer', {
      identifier: statusIdentifier,
      userPoolResourceServerName: 'status',
      scopes: [new cognito.ResourceServerScope({ scopeName: 'read', scopeDescription: 'read the site status' })],
    });
    // 2LO の身元（アプリ）。OBO の actor（agent-actor）とは分け、記録の上で混ざらないようにする。
    // secret は Identity の provider（cognito-status-m2m、scripts/create-status-provider.mjs）に預ける。
    const statusClient = new cognito.CfnUserPoolClient(this, 'StatusClient', {
      userPoolId: userPool.userPoolId,
      clientName: 'status-reader',
      generateSecret: true,
      allowedOAuthFlowsUserPoolClient: true,
      allowedOAuthFlows: ['client_credentials'],
      allowedOAuthScopes: [statusScope],
      supportedIdentityProviders: ['COGNITO'],
    });
    statusClient.node.addDependency(statusResourceServer);
    const oidc = new iam.CfnOIDCProvider(this, 'CognitoOidcProvider', {
      url: `https://${issuer}`,
      clientIdList: [awsRoleAudience],
    });

    // 交換後のトークンで引き受けるロール（区間②: AWS MCP Server 経由の読み取りだけ）
    const b5Role = new iam.Role(this, 'BindingB5', {
      roleName: 'gekko-binding-b5',
      assumedBy: new iam.FederatedPrincipal(oidc.attrArn, {
        StringEquals: new cdk.CfnJson(this, 'B5AudCondition', { value: { [`${issuer}:aud`]: awsRoleAudience } }),
      }, 'sts:AssumeRoleWithWebIdentity'),
    });
    b5Role.assumeRolePolicy?.addStatements(new iam.PolicyStatement({
      principals: [new iam.FederatedPrincipal(oidc.attrArn)],
      actions: ['sts:TagSession', 'sts:SetSourceIdentity'],
    }));
    // 読み取り（メタデータだけ。オブジェクトや secret の中身は含まない）を許可し、
    // AWS MCP Server を経由しない呼び出しは、すべて拒否する。
    b5Role.addManagedPolicy(iam.ManagedPolicy.fromAwsManagedPolicyName('job-function/ViewOnlyAccess'));
    b5Role.addToPolicy(new iam.PolicyStatement({
      sid: 'DenyUnlessViaAwsMcp',
      effect: iam.Effect.DENY,
      actions: ['*'],
      resources: ['*'],
      conditions: { BoolIfExists: { 'aws:ViaAWSMCPService': 'false' } },
    }));

    // Cognito の pre-token-generation（V2）: SourceIdentity とタグを付ける claim を入れる（交換後のトークンにも入る）
    const preToken = new lambda.Function(this, 'PreTokenGeneration', {
      runtime: lambda.Runtime.NODEJS_22_X,
      architecture: lambda.Architecture.ARM_64,
      handler: 'index.handler',
      code: lambda.Code.fromAsset(path.join(__dirname, '../../probes/pre-token')),
      timeout: cdk.Duration.seconds(5),
      logGroup: new logs.LogGroup(this, 'PreTokenLogs', { retention: logs.RetentionDays.ONE_WEEK, removalPolicy: cdk.RemovalPolicy.DESTROY }),
    });
    userPool.addTrigger(cognito.UserPoolOperation.PRE_TOKEN_GENERATION_CONFIG, preToken, cognito.LambdaVersion.V2_0);

    // エージェントの Runtime のロール（権限は下の「段階1」の節で付ける。中継の許可リストに入れるため先に作る）
    const agentRole = new iam.Role(this, 'AgentRuntimeRole', {
      assumedBy: new iam.ServicePrincipal('bedrock-agentcore.amazonaws.com', {
        conditions: {
          StringEquals: { 'aws:SourceAccount': this.account },
          ArnLike: { 'aws:SourceArn': `arn:aws:bedrock-agentcore:${this.region}:${this.account}:*` },
        },
      }),
    });

    // つなぎ先への中継（connector）の Runtime のロール
    const connectorAwsRole = agentcoreServiceRole('ConnectorAwsRole');
    const connectorGithubRole = agentcoreServiceRole('ConnectorGithubRole');
    const connectorStatusRole = agentcoreServiceRole('ConnectorStatusRole');
    const connectorActivityRole = agentcoreServiceRole('ConnectorActivityRole');

    // 中継: 送り元（Identity）を STS の JWT で識別し、subject_token_type を付け直して Cognito に渡す
    const b5Relay = new lambda.Function(this, 'B5Relay', {
      runtime: lambda.Runtime.NODEJS_22_X,
      architecture: lambda.Architecture.ARM_64,
      handler: 'index.handler',
      code: lambda.Code.fromAsset(path.join(__dirname, '../../probes/b5-relay')),
      timeout: cdk.Duration.seconds(10),
      memorySize: 512,
      environment: {
        COGNITO_ISSUER: `https://${issuer}`,
        COGNITO_DOMAIN: domain.baseUrl(),
        USER_POOL_ID: userPool.userPoolId,
        COGNITO_CLIENT_ID: agentClient.ref,
        // 送り元の識別: STS の outbound web identity federation の issuer（アカウントごと。cdk の -c assertionIssuer=... で渡す）
        ASSERTION_ISSUER: this.node.tryGetContext('assertionIssuer') ?? '',
        // 受け付ける呼び出し元: ツール用 Gateway のロール（Identity がこのロールのために STS の JWT を取得する）
        ALLOWED_PRINCIPALS: toolsGatewayRole.roleArn,
        ASSERTION_ISSUER_ACCOUNT: this.account,
        ALLOW_BASIC: 'false',
      },
      // 大量のリクエストで費用と Cognito への負荷が増え続けないよう、同時実行数に上限を設ける
      reservedConcurrentExecutions: 5,
      logGroup: new logs.LogGroup(this, 'B5RelayLogs', { retention: logs.RetentionDays.ONE_WEEK, removalPolicy: cdk.RemovalPolicy.DESTROY }),
    });
    // 中継が自分で Cognito のクライアントの secret を読む（Identity は secret を持たない）
    b5Relay.addToRolePolicy(new iam.PolicyStatement({ actions: ['cognito-idp:DescribeUserPoolClient'], resources: [userPool.userPoolArn] }));
    const b5RelayUrl = b5Relay.addFunctionUrl({ authType: lambda.FunctionUrlAuthType.NONE });
    new cdk.CfnOutput(this, 'B5RelayUrl', { value: b5RelayUrl.url });


    // ---------- 段階1: 本物の Claude Agent SDK を動かすエージェント ----------
    const agentCode = new s3assets.Asset(this, 'AgentCode', {
      path: path.join(__dirname, '../../packages/agent/.build'),
    });
    agentCode.grantRead(agentRole);
    agentRole.addToPolicy(new iam.PolicyStatement({
      actions: ['logs:CreateLogGroup', 'logs:CreateLogStream', 'logs:PutLogEvents', 'logs:DescribeLogStreams', 'logs:DescribeLogGroups'],
      resources: [`arn:aws:logs:${this.region}:${this.account}:log-group:/aws/bedrock-agentcore/runtimes/*`],
    }));
    agentRole.addToPolicy(xrayWrite);
    // setup-token の provider からの取り出しだけを許可する
    const subscriptionProvider = 'claude-subscription';
    agentRole.addToPolicy(new iam.PolicyStatement({
      actions: ['bedrock-agentcore:GetWorkloadAccessToken', 'bedrock-agentcore:GetWorkloadAccessTokenForJWT', 'bedrock-agentcore:GetResourceApiKey'],
      resources: [
        `arn:aws:bedrock-agentcore:${this.region}:${this.account}:workload-identity-directory/default`,
        `arn:aws:bedrock-agentcore:${this.region}:${this.account}:workload-identity-directory/default/workload-identity/*`,
        `arn:aws:bedrock-agentcore:${this.region}:${this.account}:token-vault/default`,
        `arn:aws:bedrock-agentcore:${this.region}:${this.account}:token-vault/default/apikeycredentialprovider/${subscriptionProvider}`,
      ],
    }));
    agentRole.addToPolicy(new iam.PolicyStatement({
      actions: ['secretsmanager:GetSecretValue'],
      resources: [`arn:aws:secretsmanager:${this.region}:${this.account}:secret:bedrock-agentcore-identity!default/apikey/${subscriptionProvider}-*`],
    }));
    // エージェントは、つなぎ先へツール用 Gateway を通してだけ出る。B5、GitHub の provider、secret の権限は、Gateway と中継のロールに置く。

    const agentRuntimeProps = {
      roleArn: agentRole.roleArn,
      networkConfiguration: { networkMode: 'PUBLIC' },
      agentRuntimeArtifact: {
        codeConfiguration: {
          code: { s3: { bucket: agentCode.s3BucketName, prefix: agentCode.s3ObjectKey } },
          runtime: 'NODE_22',
          entryPoint: ['dist/server.js'],
        },
      },
      authorizerConfiguration: {
        customJwtAuthorizer: { discoveryUrl, allowedClients: [userClient.userPoolClientId] },
      },
      requestHeaderConfiguration: { requestHeaderAllowlist: ['Authorization'] },
      environmentVariables: {
        SUBSCRIPTION_PROVIDER: subscriptionProvider,
        MAX_TURNS: '6',
        // 考える量。既定（未指定）ではモデルがほとんど考えず、画面に思考が出ない（ノートの26節）
        CLAUDE_EFFORT: 'xhigh',
        // つなぎ先（AWS MCP、GitHub の MCP）へは、ツール用 Gateway（MCP）を通してだけ出る
        TOOLS_GATEWAY_URL: toolsGateway.attrGatewayUrl,
        ...otelEnv('gekko-agent'),
      },
      lifecycleConfiguration: { idleRuntimeSessionTimeout: 300, maxLifetime: 3600 },
    };
    // AGUI プロトコルの Runtime（文書はコンテナを前提とするが、.zip でも作れた）。HTTP プロトコルとの比較はノートの19節。
    const agentRuntime = new agentcore.CfnRuntime(this, 'AguiRuntime', { ...agentRuntimeProps, agentRuntimeName: 'gekko_agent_agui', protocolConfiguration: 'AGUI' });
    agentRuntime.node.addDependency(agentRole);
    // Runtime 自身のスパン（呼び出しの受け付け）。Gateway の CLIENT スパンの呼び先が、これで分かるようになる。
    deliverTraces('AguiRuntime', agentRuntime.attrAgentRuntimeArn, 'gekko-agent-runtime');

    agentGatewayRole.addToPolicy(new iam.PolicyStatement({
      actions: ['bedrock-agentcore:InvokeAgentRuntime'],
      resources: [agentRuntime.attrAgentRuntimeArn, `${agentRuntime.attrAgentRuntimeArn}/*`],
    }));

    // エージェントは HTTP ターゲット（Runtime）。Gateway はプロトコルを変換せず、AG-UI の SSE をそのまま通す。
    const agentTarget = new agentcore.CfnGatewayTarget(this, 'AgentTarget', {
      gatewayIdentifier: agentGateway.attrGatewayIdentifier,
      name: 'agent',
      targetConfiguration: { http: { agentcoreRuntime: { arn: agentRuntime.attrAgentRuntimeArn, qualifier: 'DEFAULT' } } },
      credentialProviderConfigurations: [{ credentialProviderType: 'JWT_PASSTHROUGH' }],
    });
    agentTarget.node.addDependency(agentGatewayRole);
    new cdk.CfnOutput(this, 'AgentRuntimeArn', { value: agentRuntime.attrAgentRuntimeArn });

    // ---------- 段階3: つなぎ先への中継（connector）。ツール用 Gateway の MCP ターゲットにし、エージェントの出口を Gateway に一本化する ----------
    // 同じ .zip から、入口だけを変えて Runtime（MCP プロトコル）を2つ作る。ロールはそれぞれ自分の分の権限だけを持つ。
    const connectorCode = new s3assets.Asset(this, 'ConnectorCode', { path: path.join(__dirname, '../../packages/connectors/.build') });
    for (const role of [connectorAwsRole, connectorGithubRole, connectorStatusRole, connectorActivityRole]) {
      connectorCode.grantRead(role);
      role.addToPolicy(new iam.PolicyStatement({
        actions: ['logs:CreateLogGroup', 'logs:CreateLogStream', 'logs:PutLogEvents', 'logs:DescribeLogStreams', 'logs:DescribeLogGroups'],
        resources: [`arn:aws:logs:${this.region}:${this.account}:log-group:/aws/bedrock-agentcore/runtimes/*`],
      }));
      role.addToPolicy(xrayWrite);
    }
    // connector-aws: Gateway が交換したトークンで、そのまま AssumeRoleWithWebIdentity する（署名しない呼び出しなので、権限は要らない）。
    // connector-github: GitHub の 3LO（github の provider だけ）と、Identity が代わりに読む client secret
    connectorGithubRole.addToPolicy(new iam.PolicyStatement({
      actions: ['bedrock-agentcore:GetWorkloadAccessToken', 'bedrock-agentcore:GetWorkloadAccessTokenForJWT', 'bedrock-agentcore:GetResourceOauth2Token'],
      resources: vault('github'),
    }));
    connectorGithubRole.addToPolicy(new iam.PolicyStatement({
      actions: ['secretsmanager:GetSecretValue'],
      resources: [`arn:aws:secretsmanager:${this.region}:${this.account}:secret:bedrock-agentcore-identity!default/oauth2/github-*`],
    }));
    // connector-activity: 本人のアクティビティを読む。ロールは全員の分を読めるので、本人の分に絞るのはコード（sub）の役目。
    connectorActivityRole.addToPolicy(new iam.PolicyStatement({
      actions: ['logs:DescribeLogGroups'],
      resources: [`arn:aws:logs:${this.region}:${this.account}:log-group:*`],
    }));
    connectorActivityRole.addToPolicy(new iam.PolicyStatement({
      actions: ['logs:StartQuery'],
      resources: [`arn:aws:logs:${this.region}:${this.account}:log-group:/aws/bedrock-agentcore/runtimes/*`],
    }));
    connectorActivityRole.addToPolicy(new iam.PolicyStatement({
      actions: ['logs:GetQueryResults', 'logs:StopQuery', 'cloudtrail:LookupEvents'], // リソースでは絞れない
      resources: ['*'],
    }));
    // connector-status: サイトの稼働状況を、CloudWatch のメトリクスから読む（リソースでは絞れない）
    connectorStatusRole.addToPolicy(new iam.PolicyStatement({
      actions: ['cloudwatch:ListMetrics', 'cloudwatch:GetMetricData'],
      resources: ['*'],
    }));
    // ツール用 Gateway: 稼働状況のターゲットのために、Identity の M2M のフローでトークンを取る（2LO、secret は Identity が読む）
    const statusProvider = 'cognito-status-m2m';
    toolsGatewayRole.addToPolicy(new iam.PolicyStatement({
      actions: ['bedrock-agentcore:GetWorkloadAccessToken', 'bedrock-agentcore:GetResourceOauth2Token'],
      resources: vault(statusProvider),
    }));
    toolsGatewayRole.addToPolicy(new iam.PolicyStatement({
      actions: ['secretsmanager:GetSecretValue'],
      resources: [`arn:aws:secretsmanager:${this.region}:${this.account}:secret:bedrock-agentcore-identity!default/oauth2/${statusProvider}-*`],
    }));
    // 受け付けるトークン: OBO の中継は、自分宛て（aud）に交換されたトークンだけ。2LO の中継は、決めたクライアントとスコープのトークンだけ。
    type Inbound = { allowedAudience: string[] } | { allowedClients: string[]; allowedScopes: string[] };
    const connectorRuntime = (id: string, name: string, role: iam.Role, entry: string, inbound: string | Inbound, env: Record<string, string>) => {
      const rt = new agentcore.CfnRuntime(this, id, {
        agentRuntimeName: name,
        roleArn: role.roleArn,
        protocolConfiguration: 'MCP',
        networkConfiguration: { networkMode: 'PUBLIC' },
        agentRuntimeArtifact: { codeConfiguration: { code: { s3: { bucket: connectorCode.s3BucketName, prefix: connectorCode.s3ObjectKey } }, runtime: 'NODE_22', entryPoint: [entry] } },
        authorizerConfiguration: { customJwtAuthorizer: { discoveryUrl, ...(typeof inbound === 'string' ? { allowedAudience: [inbound] } : inbound) } },
        requestHeaderConfiguration: { requestHeaderAllowlist: ['Authorization'] },
        environmentVariables: { ...env, ...otelEnv(name.replace(/_/g, '-')) },
        lifecycleConfiguration: { idleRuntimeSessionTimeout: 300, maxLifetime: 3600 },
      });
      rt.node.addDependency(role);
      return rt;
    };
    const connectorAws = connectorRuntime('ConnectorAwsRuntime', 'gekko_connector_aws', connectorAwsRole, 'aws-main.js', awsRoleAudience, {
      B5_ROLE_ARN: b5Role.roleArn,
    });
    const connectorGithub = connectorRuntime('ConnectorGithubRuntime', 'gekko_connector_github', connectorGithubRole, 'github-main.js', githubConnectorAudience, {
      GITHUB_PROVIDER: 'github', GITHUB_ORG: this.node.tryGetContext('githubOrg') ?? '',
    });
    deliverTraces('ConnectorAwsRuntime', connectorAws.attrAgentRuntimeArn, 'gekko-connector-aws');
    const connectorActivity = connectorRuntime('ConnectorActivityRuntime', 'gekko_connector_activity', connectorActivityRole, 'activity-main.js', activityConnectorAudience, {});
    deliverTraces('ConnectorGithubRuntime', connectorGithub.attrAgentRuntimeArn, 'gekko-connector-github');
    deliverTraces('ConnectorActivityRuntime', connectorActivity.attrAgentRuntimeArn, 'gekko-connector-activity');
    // MCP のターゲット。ツールの名前は <ターゲット>___<ツール> になる。
    // - listingMode DEFAULT + mcpToolSchema: ツールの定義を Gateway に直接渡し、tools/list にその場で答えさせる。
    //   DYNAMIC では、Gateway が一覧のたびに全ターゲットに問い合わせ、ターゲットごとに1ページずつ返すので、30秒以上かかった。
    //   同期（サーバーから一覧を取る）はしない。ユーザーのトークンがない同期は M2M で来るが、中継とサービスは受け付けないため。
    //   定義は infra/lib/tool-schemas.ts が作る（写し + このサイト向けの上書き）。
    // - OAUTH + TOKEN_EXCHANGE: MCP サーバーのターゲットはトークンのパススルーに対応しないので、利用者の JWT を交換して渡す
    const runtimeMcpUrl = (rt: agentcore.CfnRuntime) => cdk.Fn.join('', [
      `https://bedrock-agentcore.${this.region}.amazonaws.com/runtimes/arn%3Aaws%3Abedrock-agentcore%3A${this.region}%3A${this.account}%3Aruntime%2F`,
      rt.attrAgentRuntimeId, '/invocations?qualifier=DEFAULT',
    ]);
    const oboTargets = [
      ['AwsMcpTarget', 'aws', connectorAws, awsRoleAudience],
      ['GithubMcpTarget', 'github', connectorGithub, githubConnectorAudience],
      ['ActivityMcpTarget', 'activity', connectorActivity, activityConnectorAudience],
    ] as const;
    for (const [id, name, rt, audience] of oboTargets) {
      new agentcore.CfnGatewayTarget(this, id, {
        gatewayIdentifier: toolsGateway.attrGatewayIdentifier,
        name,
        targetConfiguration: { mcp: { mcpServer: { endpoint: runtimeMcpUrl(rt), listingMode: 'DEFAULT', mcpToolSchema: { inlinePayload: toolSchemaPayload(name) } } } },
        credentialProviderConfigurations: [{
          credentialProviderType: 'OAUTH',
          credentialProvider: { oauthCredentialProvider: {
            providerArn: `arn:aws:bedrock-agentcore:${this.region}:${this.account}:token-vault/default/oauth2credentialprovider/${tokenExchangeProvider}`,
            scopes: [], grantType: 'TOKEN_EXCHANGE', customParameters: { resource: audience },
          } },
        }],
      }).node.addDependency(toolsGatewayRole);
    }
    new cdk.CfnOutput(this, 'ConnectorGithubRuntimeArn', { value: connectorGithub.attrAgentRuntimeArn });

    // ---------- Web アプリ（BFF、Lambda Web Functions） ----------
    // ブラウザ → BFF（Cognito のマネージドログイン、セッションは DynamoDB）→ エージェント（Gateway 経由か、Runtime を直接）
    const sessions = new dynamodb.TableV2(this, 'WebSessions', {
      partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
      billing: dynamodb.Billing.onDemand(),
      timeToLiveAttribute: 'ttl',
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    // エージェントの URL（BFF は名前で読む。BFF → Gateway → Cognito のクライアント → BFF の参照の輪を避ける）。
    // Web アプリは Gateway 経由だけを使う（Runtime を直接呼ぶ経路との比較は済んだ。ノートの18節）。
    const webConfigName = '/gekko/web/agent-urls';
    new ssm.StringParameter(this, 'WebAgentUrls', {
      parameterName: webConfigName,
      stringValue: cdk.Fn.join('', [
        '{"gateway":"https://', agentGateway.attrGatewayIdentifier, '.gateway.bedrock-agentcore.', this.region, '.amazonaws.com/agent/invocations"}',
      ]),
    });
    const webClientName = 'web-bff';
    const githubWorkloadName = 'gekko-github-connect';
    const webRole = new iam.Role(this, 'WebRole', { assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com') });
    sessions.grant(webRole, 'dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:DeleteItem', 'dynamodb:UpdateItem');
    webRole.addToPolicy(new iam.PolicyStatement({ actions: ['cognito-idp:ListUserPoolClients', 'cognito-idp:DescribeUserPoolClient'], resources: [userPool.userPoolArn] }));
    webRole.addToPolicy(new iam.PolicyStatement({ actions: ['ssm:GetParameter'], resources: [`arn:aws:ssm:${this.region}:${this.account}:parameter${webConfigName}`] }));
    // 自前のロールを渡すと CDK はログの権限を足さないので、ここで足す。
    // Web Functions は、指定したロググループと、名前の末尾に .local を付けたロググループの両方に書く。
    const webLogs = new logs.LogGroup(this, 'WebLogGroup', { logGroupName: '/aws/lambda/web/gekko-probe-web', retention: logs.RetentionDays.ONE_WEEK, removalPolicy: cdk.RemovalPolicy.DESTROY });
    const webLogsLocal = new logs.LogGroup(this, 'WebLogGroupLocal', { logGroupName: '/aws/lambda/web/gekko-probe-web.local', retention: logs.RetentionDays.ONE_WEEK, removalPolicy: cdk.RemovalPolicy.DESTROY });
    webLogs.grantWrite(webRole);
    webRole.addToPolicy(xrayWrite);
    webLogsLocal.grantWrite(webRole);
    const web = new lambda.WebFunction(this, 'Web', {
      code: lambda.WebFunctionCode.fromAssetToManagedBucket(path.join(__dirname, '../../packages/web/.build')),
      runtime: lambda.WebFunctionRuntime.NODEJS_24_X,
      role: webRole,
      defaultEndpointAuth: lambda.WebFunctionAuthType.APPLICATION_MANAGED,
      timeout: cdk.Duration.seconds(900),
      environment: {
        COGNITO_DOMAIN: domain.baseUrl(),
        USER_POOL_ID: userPool.userPoolId,
        WEB_CLIENT_NAME: webClientName,
        SESSION_TABLE: sessions.tableName,
        // GitHub の接続（左のパネル）: BFF が同意を始めて完了する。保管庫は中継と共有の workload identity
        GITHUB_WORKLOAD: githubWorkloadName,
        GITHUB_PROVIDER: 'github',
        CONFIG_PARAMETER: webConfigName,
        // BFF はエージェントの URL をメモリに持つ。接続先を変えたら、この値を上げて新しい版にする。
        AGENT_URLS_REVISION: '7',
        // トレース: BFF が入口。ブラウザの1回の要求から、エージェント用 Gateway、エージェント、ツールまでを1本にする
        ...otelEnv('gekko-bff', true),
      },
      logGroup: webLogs,
    });
    const webOrigin = `https://${web.endpoint.domainName}`;

    // ---------- 2LO: サイトの稼働状況（connector-status） ----------
    // 見る部品の ID を渡す（Gateway、Runtime、Lambda）。自分自身の Runtime は、参照が輪になるので入れない。
    const connectorStatus = connectorRuntime('ConnectorStatusRuntime', 'gekko_connector_status', connectorStatusRole, 'status-main.js',
      { allowedClients: [statusClient.ref], allowedScopes: [statusScope] }, {
        STATUS_COMPONENTS: cdk.Stack.of(this).toJsonString({
          agentcore: {
            'エージェント用 Gateway': agentGateway.attrGatewayIdentifier,
            'ツール用 Gateway': toolsGateway.attrGatewayIdentifier,
            'エージェント（Runtime）': agentRuntime.attrAgentRuntimeId,
            'AWS の中継': connectorAws.attrAgentRuntimeId,
            'GitHub の中継': connectorGithub.attrAgentRuntimeId,
            'アクティビティの中継': connectorActivity.attrAgentRuntimeId,
          },
          lambdaWeb: { 'Web アプリ（BFF）': web.webFunctionName },
          lambda: { 'B5 の変換役': b5Relay.functionName },
        }),
      });
    deliverTraces('ConnectorStatusRuntime', connectorStatus.attrAgentRuntimeArn, 'gekko-connector-status');
    // provider（cognito-status-m2m）は、クライアントを作ったあとに scripts/create-status-provider.mjs で作る。
    // そのため、ターゲットは -c statusProvider=true のときだけ作る（デプロイを2回に分ける）。
    if (this.node.tryGetContext('statusProvider') === 'true' || this.node.tryGetContext('statusProvider') === true) {
      new agentcore.CfnGatewayTarget(this, 'StatusMcpTarget', {
        gatewayIdentifier: toolsGateway.attrGatewayIdentifier,
        name: 'status',
        targetConfiguration: { mcp: { mcpServer: { endpoint: runtimeMcpUrl(connectorStatus), listingMode: 'DEFAULT', mcpToolSchema: { inlinePayload: toolSchemaPayload('status') } } } },
        credentialProviderConfigurations: [{
          credentialProviderType: 'OAUTH',
          credentialProvider: { oauthCredentialProvider: {
            providerArn: `arn:aws:bedrock-agentcore:${this.region}:${this.account}:token-vault/default/oauth2credentialprovider/${statusProvider}`,
            scopes: [statusScope], grantType: 'CLIENT_CREDENTIALS',
          } },
        }],
      }).node.addDependency(toolsGatewayRole);
    }
    // 段階3: GitHub の接続。同意の完了には、同意を始めたトークンそのものが要る（ノートの26節）。
    // そのため、同意は BFF が自分のトークンで始めて完了し、中継は保管庫から読むだけにする。保管庫は workload identity ごとに分かれるので、
    // サービスにひも付かない workload identity を1つ作り、BFF と中継で共有する（Runtime が作るものは、ほかから使えない。20節）。
    new agentcore.CfnWorkloadIdentity(this, 'GithubConnectWorkload', {
      name: githubWorkloadName,
      allowedResourceOauth2ReturnUrls: [`${webOrigin}/connect/github/callback`],
    });
    // 許可する Organization は、デプロイのときに -c githubOrg=<名前> で渡す。戻り先は、照合に通らず保管庫のトークンを消すときに使う。
    connectorGithub.environmentVariables = {
      ...(connectorGithub.environmentVariables as Record<string, string>),
      CONNECT_RETURN_URL: `${webOrigin}/connect/github/callback`,
      GITHUB_WORKLOAD: githubWorkloadName,
    };
    // BFF が、共有の workload identity で、保管庫のトークンを引く・同意を始める・消す
    webRole.addToPolicy(new iam.PolicyStatement({
      actions: ['bedrock-agentcore:GetWorkloadAccessTokenForJWT', 'bedrock-agentcore:GetResourceOauth2Token'],
      resources: vault('github'),
    }));
    // BFF が、3LO の同意を完了させる（セッションの結びつけ）。
    // 完了の処理で、Identity は呼び出し元（BFF）の権限で、GitHub の provider の client secret を読み、認可コードをトークンに交換する。
    webRole.addToPolicy(new iam.PolicyStatement({
      actions: ['secretsmanager:GetSecretValue'],
      resources: [`arn:aws:secretsmanager:${this.region}:${this.account}:secret:bedrock-agentcore-identity!default/oauth2/github-*`],
    }));
    webRole.addToPolicy(new iam.PolicyStatement({
      actions: ['bedrock-agentcore:CompleteResourceTokenAuth'],
      resources: [
        `arn:aws:bedrock-agentcore:${this.region}:${this.account}:workload-identity-directory/default`,
        `arn:aws:bedrock-agentcore:${this.region}:${this.account}:workload-identity-directory/default/workload-identity/*`,
        `arn:aws:bedrock-agentcore:${this.region}:${this.account}:token-vault/default`,
        `arn:aws:bedrock-agentcore:${this.region}:${this.account}:token-vault/default/*`,
      ],
    }));

    // BFF 用の機密クライアント（認可コード + PKCE）
    const webClient = userPool.addClient('WebClient', {
      userPoolClientName: webClientName,
      generateSecret: true,
      writeAttributes: writeOnlyNickname,
      authFlows: {},
      oAuth: {
        flows: { authorizationCodeGrant: true },
        scopes: [cognito.OAuthScope.OPENID, cognito.OAuthScope.PROFILE],
        callbackUrls: [`${webOrigin}/callback`],
        logoutUrls: [`${webOrigin}/`],
      },
      supportedIdentityProviders: [cognito.UserPoolClientIdentityProvider.COGNITO],
      accessTokenValidity: cdk.Duration.minutes(60),
      idTokenValidity: cdk.Duration.minutes(60),
      refreshTokenValidity: cdk.Duration.hours(8),
    });
    // マネージドログイン（バージョン2）は、クライアントごとにブランディングが要る
    // 画面（packages/web/client）と同じ、霧のかかった計器盤の見た目にする。設定は既定値との差分だけを書く（infra/assets/login）。
    // マネージドログインはフォントを選べないので、色、角、背景の画像、ロゴで寄せる。
    const loginAsset = (file: string) => fs.readFileSync(path.join(__dirname, '../assets/login', file)).toString('base64');
    new cognito.CfnManagedLoginBranding(this, 'WebClientBranding', {
      userPoolId: userPool.userPoolId,
      clientId: webClient.userPoolClientId,
      useCognitoProvidedValues: false,
      settings: JSON.parse(fs.readFileSync(path.join(__dirname, '../assets/login/branding.json'), 'utf8')),
      assets: [
        { category: 'PAGE_BACKGROUND', colorMode: 'DARK', extension: 'SVG', bytes: loginAsset('background.svg') },
        { category: 'FORM_LOGO', colorMode: 'DARK', extension: 'SVG', bytes: loginAsset('logo.svg') },
        { category: 'FAVICON_SVG', colorMode: 'DARK', extension: 'SVG', bytes: loginAsset('favicon.svg') },
      ],
    }).node.addDependency(domain);
    // 両方の Gateway とエージェントの Runtime で、BFF のクライアントのトークンも受け付ける（中継の Runtime は、交換後のトークンの aud で受け付ける）
    const allowed = [userClient.userPoolClientId, webClient.userPoolClientId];
    for (const gw of [agentGateway, toolsGateway]) gw.authorizerConfiguration = { customJwtAuthorizer: { discoveryUrl, allowedClients: allowed } };
    agentRuntime.authorizerConfiguration = { customJwtAuthorizer: { discoveryUrl, allowedClients: allowed } };
    // アクティビティのレポートで、クライアント ID を名前に直して見せる（ID=名前 をカンマでつなぐ）。Cognito の権限は足さない
    connectorActivity.addPropertyOverride('EnvironmentVariables.CLIENT_NAMES', [
      `${webClient.userPoolClientId}=${webClientName}`, `${userClient.userPoolClientId}=user-cli`,
      `${agentClient.ref}=agent-actor`, `${statusClient.ref}=status-reader`,
    ].join(','));
    new cdk.CfnOutput(this, 'WebUrl', { value: webOrigin });

    // ---------- 出力 ----------
    new cdk.CfnOutput(this, 'UserPoolId', { value: userPool.userPoolId });
    new cdk.CfnOutput(this, 'UserClientId', { value: userClient.userPoolClientId });
    new cdk.CfnOutput(this, 'AgentClientId', { value: agentClient.ref });
    new cdk.CfnOutput(this, 'StatusClientId', { value: statusClient.ref });
    new cdk.CfnOutput(this, 'StatusScope', { value: statusScope });
    new cdk.CfnOutput(this, 'CognitoDomain', { value: domain.baseUrl() });
    new cdk.CfnOutput(this, 'AgentGatewayId', { value: agentGateway.attrGatewayIdentifier });
    new cdk.CfnOutput(this, 'ToolsGatewayUrl', { value: toolsGateway.attrGatewayUrl });
  }
}

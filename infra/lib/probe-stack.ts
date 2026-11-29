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

/**
 * 段階1の手順 1-0 で、文書だけでは分からない点を実機で確かめるための最小構成。
 *
 * - Cognito（Essentials）: 利用者用のクライアントと、エージェント（actor）用の M2M クライアント
 * - AgentCore Gateway: Cognito JWT で受け付け、エージェントの Runtime へ JWT_PASSTHROUGH で渡す（区間①）
 * - AgentCore Gateway（AWS_IAM）: AWS MCP Server へのパススルー（区間②）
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

    // ---------- Gateway ----------
    const gatewayRole = new iam.Role(this, 'GatewayRole', {
      assumedBy: new iam.ServicePrincipal('bedrock-agentcore.amazonaws.com', {
        conditions: {
          StringEquals: { 'aws:SourceAccount': this.account },
          ArnLike: { 'aws:SourceArn': `arn:aws:bedrock-agentcore:${this.region}:${this.account}:*` },
        },
      }),
    });
    gatewayRole.addToPolicy(new iam.PolicyStatement({
      actions: [
        'bedrock-agentcore:GetWorkloadAccessToken',
        'bedrock-agentcore:GetWorkloadAccessTokenForJWT',
        'bedrock-agentcore:GetResourceOauth2Token',
        'bedrock-agentcore:GetResourceApiKey',
      ],
      resources: ['*'],
    }));

    const gateway = new agentcore.CfnGateway(this, 'Gateway', {
      name: 'gekko-probe',
      roleArn: gatewayRole.roleArn,
      authorizerType: 'CUSTOM_JWT',
      authorizerConfiguration: {
        customJwtAuthorizer: { discoveryUrl, allowedClients: [userClient.userPoolClientId] },
      },
      exceptionLevel: 'DEBUG',
    });


    // ---------- Cognito ユーザー → AWS ロールセッション（採用した方式 B5） ----------
    // 流れ: Runtime のエージェント → AgentCore Identity の OBO（GetResourceOauth2Token）→ 中継（送り元の識別と
    //       subject_token_type の付け直し）→ Cognito のトークン交換 → AssumeRoleWithWebIdentity
    // 比較した B1〜B4 のリソースは削除した（結果は docs/research/notes/01-preliminary-findings.md の10〜14節、
    // B4 の交換サーバーのソースは再現用に probes/rfc8693-sts に残している）。
    const issuer = `cognito-idp.${this.region}.amazonaws.com/${userPool.userPoolId}`;
    // 交換後のアクセストークンに aud を入れるためのリソースサーバー（スコープなし）。
    // Cognito のアクセストークンには通常 aud がなく、IAM の OIDC フェデレーションは aud を必須とする。
    const awsRoleAudience = 'https://aws-role.gekko.internal';
    userPool.addResourceServer('AwsRoleResourceServer', { identifier: awsRoleAudience, userPoolResourceServerName: 'aws-role' });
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

    // つなぎ先への中継（connector）の Runtime のロール。B5 の中継の許可リストに入れるため先に作る。
    const runtimeRole = (id: string) => new iam.Role(this, id, {
      assumedBy: new iam.ServicePrincipal('bedrock-agentcore.amazonaws.com', {
        conditions: {
          StringEquals: { 'aws:SourceAccount': this.account },
          ArnLike: { 'aws:SourceArn': `arn:aws:bedrock-agentcore:${this.region}:${this.account}:*` },
        },
      }),
    });
    const connectorAwsRole = runtimeRole('ConnectorAwsRole');
    const connectorGithubRole = runtimeRole('ConnectorGithubRole');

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
        // 受け付ける呼び出し元: AWS のつなぎ先の中継（connector-aws）の Runtime のロール（Identity がこのロールのために STS の JWT を取得する）
        ALLOWED_PRINCIPALS: connectorAwsRole.roleArn,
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
    agentRole.addToPolicy(new iam.PolicyStatement({
      actions: ['xray:PutTraceSegments', 'xray:PutTelemetryRecords', 'cloudwatch:PutMetricData'],
      resources: ['*'],
    }));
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
    // エージェントは、つなぎ先へ Gateway を通してだけ出る。B5、GitHub の provider、secret の権限は、つなぎ先の中継のロールに置く。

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
        // つなぎ先（AWS MCP、GitHub の MCP）へは、この Gateway のターゲット（aws-mcp、github-mcp）を通してだけ出る
        CONNECTOR_GATEWAY_URL: gateway.attrGatewayUrl,
      },
      lifecycleConfiguration: { idleRuntimeSessionTimeout: 300, maxLifetime: 3600 },
    };
    // AGUI プロトコルの Runtime（文書はコンテナを前提とするが、.zip でも作れた）。HTTP プロトコルとの比較はノートの19節。
    const agentRuntime = new agentcore.CfnRuntime(this, 'AguiRuntime', { ...agentRuntimeProps, agentRuntimeName: 'gekko_agent_agui', protocolConfiguration: 'AGUI' });
    agentRuntime.node.addDependency(agentRole);

    gatewayRole.addToPolicy(new iam.PolicyStatement({
      actions: ['bedrock-agentcore:InvokeAgentRuntime'],
      resources: [agentRuntime.attrAgentRuntimeArn, `${agentRuntime.attrAgentRuntimeArn}/*`],
    }));
    // 統制: Cognito のユーザー（sub）ごとのレート制限（1分3回で効くことを確かめたあと、つなぎ先の呼び出しも数に入るので1分120回にした）
    new agentcore.CfnGatewayRateLimit(this, 'GatewayPerUserLimit', {
      gatewayIdentifier: gateway.attrGatewayIdentifier,
      description: 'per Cognito user',
      dimensionKeys: ['$.context.jwt.sub'],
      entries: [{ dimensions: { '$.context.jwt.sub': '*' }, requests: [{ rate: 120, period: 'minute' }] }],
    });
    // 可観測性: Gateway のログを CloudWatch Logs へ（リクエストとレスポンスの本文も残るので、保存期間は1日）
    const gatewayLogs = new logs.LogGroup(this, 'GatewayLogs', {
      logGroupName: `/aws/vendedlogs/bedrock-agentcore/gateway/APPLICATION_LOGS/gekko-probe`,
      retention: logs.RetentionDays.ONE_DAY,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    const gatewayLogSource = new logs.CfnDeliverySource(this, 'GatewayLogSource', {
      name: 'gekko-probe-gateway-logs',
      logType: 'APPLICATION_LOGS',
      resourceArn: gateway.attrGatewayArn,
    });
    const gatewayLogDestination = new logs.CfnDeliveryDestination(this, 'GatewayLogDestination', {
      name: 'gekko-probe-gateway-logs',
      destinationResourceArn: gatewayLogs.logGroupArn,
    });
    new logs.CfnDelivery(this, 'GatewayLogDelivery', {
      deliverySourceName: gatewayLogSource.name,
      deliveryDestinationArn: gatewayLogDestination.attrArn,
    }).addDependency(gatewayLogSource);
    // トレース（X-Ray、Transaction Search で aws/spans に入る）。レート制限の判定に使った値（sub）などが、スパンの属性に入る。
    const gatewayTraceSource = new logs.CfnDeliverySource(this, 'GatewayTraceSource', {
      name: 'gekko-probe-gateway-traces',
      logType: 'TRACES',
      resourceArn: gateway.attrGatewayArn,
    });
    const gatewayTraceDestination = new logs.CfnDeliveryDestination(this, 'GatewayTraceDestination', {
      name: 'gekko-probe-gateway-traces',
      deliveryDestinationType: 'XRAY',
    });
    new logs.CfnDelivery(this, 'GatewayTraceDelivery', {
      deliverySourceName: gatewayTraceSource.name,
      deliveryDestinationArn: gatewayTraceDestination.attrArn,
    }).addDependency(gatewayTraceSource);

    const agentTarget = new agentcore.CfnGatewayTarget(this, 'AgentTarget', {
      gatewayIdentifier: gateway.attrGatewayIdentifier,
      name: 'agent',
      targetConfiguration: { http: { agentcoreRuntime: { arn: agentRuntime.attrAgentRuntimeArn, qualifier: 'DEFAULT' } } },
      credentialProviderConfigurations: [{ credentialProviderType: 'JWT_PASSTHROUGH' }],
    });
    agentTarget.node.addDependency(gatewayRole);
    new cdk.CfnOutput(this, 'AgentRuntimeArn', { value: agentRuntime.attrAgentRuntimeArn });

    // ---------- 段階3: つなぎ先への中継（connector）。Gateway の背後に置き、エージェントの出口を Gateway に一本化する ----------
    // 同じ .zip から、入口だけを変えて Runtime を2つ作る。ロールはそれぞれ自分の分の権限だけを持つ。
    const connectorCode = new s3assets.Asset(this, 'ConnectorCode', { path: path.join(__dirname, '../../packages/connectors/.build') });
    const vault = (provider: string) => [
      `arn:aws:bedrock-agentcore:${this.region}:${this.account}:workload-identity-directory/default`,
      `arn:aws:bedrock-agentcore:${this.region}:${this.account}:workload-identity-directory/default/workload-identity/*`,
      `arn:aws:bedrock-agentcore:${this.region}:${this.account}:token-vault/default`,
      `arn:aws:bedrock-agentcore:${this.region}:${this.account}:token-vault/default/oauth2credentialprovider/${provider}`,
    ];
    for (const role of [connectorAwsRole, connectorGithubRole]) {
      connectorCode.grantRead(role);
      role.addToPolicy(new iam.PolicyStatement({
        actions: ['logs:CreateLogGroup', 'logs:CreateLogStream', 'logs:PutLogEvents', 'logs:DescribeLogStreams', 'logs:DescribeLogGroups'],
        resources: [`arn:aws:logs:${this.region}:${this.account}:log-group:/aws/bedrock-agentcore/runtimes/*`],
      }));
      role.addToPolicy(new iam.PolicyStatement({ actions: ['xray:PutTraceSegments', 'xray:PutTelemetryRecords', 'cloudwatch:PutMetricData'], resources: ['*'] }));
    }
    // connector-aws: B5（Identity の OBO は b5-obo の provider だけ。Identity が中継に送る STS の JWT の取得）
    connectorAwsRole.addToPolicy(new iam.PolicyStatement({
      actions: ['bedrock-agentcore:GetWorkloadAccessToken', 'bedrock-agentcore:GetWorkloadAccessTokenForJWT', 'bedrock-agentcore:GetResourceOauth2Token'],
      resources: vault('b5-obo'),
    }));
    connectorAwsRole.addToPolicy(new iam.PolicyStatement({ actions: ['sts:GetWebIdentityToken'], resources: ['*'] }));
    // connector-github: GitHub の 3LO（github の provider だけ）と、Identity が代わりに読む client secret
    connectorGithubRole.addToPolicy(new iam.PolicyStatement({
      actions: ['bedrock-agentcore:GetWorkloadAccessToken', 'bedrock-agentcore:GetWorkloadAccessTokenForJWT', 'bedrock-agentcore:GetResourceOauth2Token'],
      resources: vault('github'),
    }));
    connectorGithubRole.addToPolicy(new iam.PolicyStatement({
      actions: ['secretsmanager:GetSecretValue'],
      resources: [`arn:aws:secretsmanager:${this.region}:${this.account}:secret:bedrock-agentcore-identity!default/oauth2/github-*`],
    }));
    const connectorRuntime = (id: string, name: string, role: iam.Role, entry: string, env: Record<string, string>) => {
      const rt = new agentcore.CfnRuntime(this, id, {
        agentRuntimeName: name,
        roleArn: role.roleArn,
        protocolConfiguration: 'HTTP',
        networkConfiguration: { networkMode: 'PUBLIC' },
        agentRuntimeArtifact: { codeConfiguration: { code: { s3: { bucket: connectorCode.s3BucketName, prefix: connectorCode.s3ObjectKey } }, runtime: 'NODE_22', entryPoint: [entry] } },
        authorizerConfiguration: { customJwtAuthorizer: { discoveryUrl, allowedClients: [userClient.userPoolClientId] } },
        requestHeaderConfiguration: { requestHeaderAllowlist: ['Authorization'] },
        environmentVariables: env,
        lifecycleConfiguration: { idleRuntimeSessionTimeout: 300, maxLifetime: 3600 },
      });
      rt.node.addDependency(role);
      return rt;
    };
    const connectorAws = connectorRuntime('ConnectorAwsRuntime', 'gekko_connector_aws', connectorAwsRole, 'aws-main.js', {
      B5_PROVIDER: 'b5-obo', B5_AUDIENCE: awsRoleAudience, B5_ROLE_ARN: b5Role.roleArn,
    });
    const connectorGithub = connectorRuntime('ConnectorGithubRuntime', 'gekko_connector_github', connectorGithubRole, 'github-main.js', {
      GITHUB_PROVIDER: 'github', GITHUB_ORG: this.node.tryGetContext('githubOrg') ?? '',
    });
    gatewayRole.addToPolicy(new iam.PolicyStatement({
      actions: ['bedrock-agentcore:InvokeAgentRuntime'],
      resources: [connectorAws, connectorGithub].flatMap((rt) => [rt.attrAgentRuntimeArn, `${rt.attrAgentRuntimeArn}/*`]),
    }));
    for (const [id, name, rt] of [['AwsMcpTarget', 'aws-mcp', connectorAws], ['GithubMcpTarget', 'github-mcp', connectorGithub]] as const) {
      new agentcore.CfnGatewayTarget(this, id, {
        gatewayIdentifier: gateway.attrGatewayIdentifier,
        name,
        targetConfiguration: { http: { agentcoreRuntime: { arn: rt.attrAgentRuntimeArn, qualifier: 'DEFAULT' } } },
        credentialProviderConfigurations: [{ credentialProviderType: 'JWT_PASSTHROUGH' }],
      }).node.addDependency(gatewayRole);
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
        '{"gateway":"https://', gateway.attrGatewayIdentifier, '.gateway.bedrock-agentcore.', this.region, '.amazonaws.com/agent/invocations"}',
      ]),
    });
    const webClientName = 'web-bff';
    const webRole = new iam.Role(this, 'WebRole', { assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com') });
    sessions.grant(webRole, 'dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:DeleteItem', 'dynamodb:UpdateItem');
    webRole.addToPolicy(new iam.PolicyStatement({ actions: ['cognito-idp:ListUserPoolClients', 'cognito-idp:DescribeUserPoolClient'], resources: [userPool.userPoolArn] }));
    webRole.addToPolicy(new iam.PolicyStatement({ actions: ['ssm:GetParameter'], resources: [`arn:aws:ssm:${this.region}:${this.account}:parameter${webConfigName}`] }));
    // 自前のロールを渡すと CDK はログの権限を足さないので、ここで足す。
    // Web Functions は、指定したロググループと、名前の末尾に .local を付けたロググループの両方に書く。
    const webLogs = new logs.LogGroup(this, 'WebLogGroup', { logGroupName: '/aws/lambda/web/gekko-probe-web', retention: logs.RetentionDays.ONE_WEEK, removalPolicy: cdk.RemovalPolicy.DESTROY });
    const webLogsLocal = new logs.LogGroup(this, 'WebLogGroupLocal', { logGroupName: '/aws/lambda/web/gekko-probe-web.local', retention: logs.RetentionDays.ONE_WEEK, removalPolicy: cdk.RemovalPolicy.DESTROY });
    webLogs.grantWrite(webRole);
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
        CONFIG_PARAMETER: webConfigName,
        // BFF はエージェントの URL をメモリに持つ。接続先を変えたら、この値を上げて新しい版にする。
        AGENT_URLS_REVISION: '6',
      },
      logGroup: webLogs,
    });
    const webOrigin = `https://${web.endpoint.domainName}`;
    // 段階3: GitHub の中継の戻り先（BFF）。許可する Organization は、デプロイのときに -c githubOrg=<名前> で渡す。
    connectorGithub.environmentVariables = {
      ...(connectorGithub.environmentVariables as Record<string, string>),
      CONNECT_RETURN_URL: `${webOrigin}/connect/github/callback`,
    };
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
    new cognito.CfnManagedLoginBranding(this, 'WebClientBranding', {
      userPoolId: userPool.userPoolId,
      clientId: webClient.userPoolClientId,
      useCognitoProvidedValues: true,
    }).node.addDependency(domain);
    // Gateway とエージェントの Runtime で、BFF のクライアントのトークンも受け付ける
    const allowed = [userClient.userPoolClientId, webClient.userPoolClientId];
    gateway.authorizerConfiguration = { customJwtAuthorizer: { discoveryUrl, allowedClients: allowed } };
    for (const rt of [agentRuntime, connectorAws, connectorGithub]) rt.authorizerConfiguration = { customJwtAuthorizer: { discoveryUrl, allowedClients: allowed } };
    new cdk.CfnOutput(this, 'WebUrl', { value: webOrigin });

    // ---------- 出力 ----------
    new cdk.CfnOutput(this, 'UserPoolId', { value: userPool.userPoolId });
    new cdk.CfnOutput(this, 'UserClientId', { value: userClient.userPoolClientId });
    new cdk.CfnOutput(this, 'AgentClientId', { value: agentClient.ref });
    new cdk.CfnOutput(this, 'CognitoDomain', { value: domain.baseUrl() });
    new cdk.CfnOutput(this, 'GatewayUrl', { value: gateway.attrGatewayUrl });
    new cdk.CfnOutput(this, 'GatewayId', { value: gateway.attrGatewayIdentifier });
  }
}

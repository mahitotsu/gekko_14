import * as path from 'node:path';
import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as s3assets from 'aws-cdk-lib/aws-s3-assets';
import * as agentcore from 'aws-cdk-lib/aws-bedrockagentcore';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';

/**
 * 段階1の手順 1-0 で、文書だけでは分からない点を実機で確かめるための最小構成。
 *
 * - Cognito（Essentials）: 利用者用のクライアントと、エージェント（actor）用の M2M クライアント
 * - AgentCore Runtime（Node 22 の .zip）: 受け取ったヘッダーと実行環境の性質を返すだけのプローブ
 * - AgentCore Gateway: Cognito JWT で受け付け、Runtime ターゲットへ JWT_PASSTHROUGH で渡す（区間①）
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
    const userClient = userPool.addClient('UserClient', {
      userPoolClientName: 'user-cli',
      generateSecret: false,
      authFlows: { userPassword: true },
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
    });
    agentClient.node.addDependency(resourceServer);

    const discoveryUrl = `https://cognito-idp.${this.region}.amazonaws.com/${userPool.userPoolId}/.well-known/openid-configuration`;

    // ---------- Runtime（プローブ） ----------
    const probeCode = new s3assets.Asset(this, 'RuntimeProbeCode', {
      path: path.join(__dirname, '../../probes/runtime-probe'),
    });

    const runtimeRole = new iam.Role(this, 'RuntimeRole', {
      assumedBy: new iam.ServicePrincipal('bedrock-agentcore.amazonaws.com', {
        conditions: {
          StringEquals: { 'aws:SourceAccount': this.account },
          ArnLike: { 'aws:SourceArn': `arn:aws:bedrock-agentcore:${this.region}:${this.account}:*` },
        },
      }),
    });
    probeCode.grantRead(runtimeRole);
    runtimeRole.addToPolicy(new iam.PolicyStatement({
      actions: ['logs:CreateLogGroup', 'logs:CreateLogStream', 'logs:PutLogEvents', 'logs:DescribeLogStreams', 'logs:DescribeLogGroups'],
      resources: [`arn:aws:logs:${this.region}:${this.account}:log-group:/aws/bedrock-agentcore/runtimes/*`],
    }));
    runtimeRole.addToPolicy(new iam.PolicyStatement({
      actions: ['xray:PutTraceSegments', 'xray:PutTelemetryRecords', 'cloudwatch:PutMetricData'],
      resources: ['*'],
    }));
    // AgentCore Identity: workload access token の取得と、保管庫からの資格情報の取り出し
    runtimeRole.addToPolicy(new iam.PolicyStatement({
      actions: [
        'bedrock-agentcore:GetWorkloadAccessToken',
        'bedrock-agentcore:GetWorkloadAccessTokenForJWT',
        'bedrock-agentcore:GetWorkloadAccessTokenForUserId',
        'bedrock-agentcore:GetResourceApiKey',
        'bedrock-agentcore:GetResourceOauth2Token',
      ],
      resources: [
        `arn:aws:bedrock-agentcore:${this.region}:${this.account}:workload-identity-directory/default`,
        `arn:aws:bedrock-agentcore:${this.region}:${this.account}:workload-identity-directory/default/workload-identity/*`,
        `arn:aws:bedrock-agentcore:${this.region}:${this.account}:token-vault/default`,
        `arn:aws:bedrock-agentcore:${this.region}:${this.account}:token-vault/default/*`,
      ],
    }));
    runtimeRole.addToPolicy(new iam.PolicyStatement({
      actions: ['secretsmanager:GetSecretValue'],
      resources: [`arn:aws:secretsmanager:${this.region}:${this.account}:secret:bedrock-agentcore-identity!*`],
    }));

    const runtime = new agentcore.CfnRuntime(this, 'ProbeRuntime', {
      agentRuntimeName: 'gekko_probe',
      roleArn: runtimeRole.roleArn,
      protocolConfiguration: 'HTTP',
      networkConfiguration: { networkMode: 'PUBLIC' },
      agentRuntimeArtifact: {
        codeConfiguration: {
          code: { s3: { bucket: probeCode.s3BucketName, prefix: probeCode.s3ObjectKey } },
          runtime: 'NODE_22',
          entryPoint: ['index.js'],
        },
      },
      authorizerConfiguration: {
        customJwtAuthorizer: { discoveryUrl, allowedClients: [userClient.userPoolClientId] },
      },
      requestHeaderConfiguration: {
        requestHeaderAllowlist: ['Authorization', 'X-Amzn-Bedrock-AgentCore-Runtime-Custom-Probe'],
      },
      lifecycleConfiguration: { idleRuntimeSessionTimeout: 300, maxLifetime: 3600 },
    });
    runtime.node.addDependency(runtimeRole);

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
      actions: ['bedrock-agentcore:InvokeAgentRuntime'],
      resources: [runtime.attrAgentRuntimeArn, `${runtime.attrAgentRuntimeArn}/*`],
    }));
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

    const runtimeTarget = new agentcore.CfnGatewayTarget(this, 'RuntimeTarget', {
      gatewayIdentifier: gateway.attrGatewayIdentifier,
      name: 'probe-runtime',
      targetConfiguration: {
        http: { agentcoreRuntime: { arn: runtime.attrAgentRuntimeArn, qualifier: 'DEFAULT' } },
      },
      credentialProviderConfigurations: [{ credentialProviderType: 'JWT_PASSTHROUGH' }],
    });
    runtimeTarget.node.addDependency(gatewayRole);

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

    // 交換後のトークンで引き受けるロール（今は権限なし。区間②で AWS MCP 用の権限を付ける）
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
        // 受け付ける呼び出し元: プローブの Runtime のロール（Identity がこのロールのために STS の JWT を取得する）
        ALLOWED_PRINCIPALS: runtimeRole.roleArn,
        ASSERTION_ISSUER_ACCOUNT: this.account,
        ALLOW_BASIC: 'false',
      },
      // 大量のリクエストで費用と Cognito への負荷が増え続けないよう、同時実行数に上限を設ける
      reservedConcurrentExecutions: 5,
      logGroup: new logs.LogGroup(this, 'B5RelayLogs', { retention: logs.RetentionDays.ONE_WEEK, removalPolicy: cdk.RemovalPolicy.DESTROY }),
    });
    // 中継が自分で Cognito のクライアントの secret を読む（Identity は secret を持たない）
    b5Relay.addToRolePolicy(new iam.PolicyStatement({ actions: ['cognito-idp:DescribeUserPoolClient'], resources: [userPool.userPoolArn] }));
    // Identity が AWS_IAM_ID_TOKEN_JWT のために、このロールの資格情報で STS の JWT を取得する
    runtimeRole.addToPolicy(new iam.PolicyStatement({ actions: ['sts:GetWebIdentityToken'], resources: ['*'] }));
    const b5RelayUrl = b5Relay.addFunctionUrl({ authType: lambda.FunctionUrlAuthType.NONE });
    new cdk.CfnOutput(this, 'B5RelayUrl', { value: b5RelayUrl.url });

    // Runtime に渡す設定（秘密は含めない）
    runtime.environmentVariables = {
      B5_PROVIDER: 'b5-obo',
      B5_AUDIENCE: awsRoleAudience,
      B5_ROLE_ARN: b5Role.roleArn,
    };
    runtime.node.addDependency(b5Role);

    // ---------- 段階1: 本物の Claude Agent SDK を動かすエージェント ----------
    const agentCode = new s3assets.Asset(this, 'AgentCode', {
      path: path.join(__dirname, '../../packages/agent/.build'),
    });
    const agentRole = new iam.Role(this, 'AgentRuntimeRole', {
      assumedBy: new iam.ServicePrincipal('bedrock-agentcore.amazonaws.com', {
        conditions: {
          StringEquals: { 'aws:SourceAccount': this.account },
          ArnLike: { 'aws:SourceArn': `arn:aws:bedrock-agentcore:${this.region}:${this.account}:*` },
        },
      }),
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

    const agentRuntime = new agentcore.CfnRuntime(this, 'AgentRuntime', {
      agentRuntimeName: 'gekko_agent',
      roleArn: agentRole.roleArn,
      protocolConfiguration: 'HTTP',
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
      environmentVariables: { SUBSCRIPTION_PROVIDER: subscriptionProvider, MAX_TURNS: '4' },
      lifecycleConfiguration: { idleRuntimeSessionTimeout: 300, maxLifetime: 3600 },
    });
    agentRuntime.node.addDependency(agentRole);

    gatewayRole.addToPolicy(new iam.PolicyStatement({
      actions: ['bedrock-agentcore:InvokeAgentRuntime'],
      resources: [agentRuntime.attrAgentRuntimeArn, `${agentRuntime.attrAgentRuntimeArn}/*`],
    }));
    const agentTarget = new agentcore.CfnGatewayTarget(this, 'AgentTarget', {
      gatewayIdentifier: gateway.attrGatewayIdentifier,
      name: 'agent',
      targetConfiguration: { http: { agentcoreRuntime: { arn: agentRuntime.attrAgentRuntimeArn, qualifier: 'DEFAULT' } } },
      credentialProviderConfigurations: [{ credentialProviderType: 'JWT_PASSTHROUGH' }],
    });
    agentTarget.node.addDependency(gatewayRole);
    new cdk.CfnOutput(this, 'AgentRuntimeArn', { value: agentRuntime.attrAgentRuntimeArn });

    // ---------- 出力 ----------
    new cdk.CfnOutput(this, 'UserPoolId', { value: userPool.userPoolId });
    new cdk.CfnOutput(this, 'UserClientId', { value: userClient.userPoolClientId });
    new cdk.CfnOutput(this, 'AgentClientId', { value: agentClient.ref });
    new cdk.CfnOutput(this, 'CognitoDomain', { value: domain.baseUrl() });
    new cdk.CfnOutput(this, 'RuntimeArn', { value: runtime.attrAgentRuntimeArn });
    new cdk.CfnOutput(this, 'GatewayUrl', { value: gateway.attrGatewayUrl });
    new cdk.CfnOutput(this, 'GatewayId', { value: gateway.attrGatewayIdentifier });
  }
}

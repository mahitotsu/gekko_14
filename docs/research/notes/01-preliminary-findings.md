# 事前調査の記録（計画の手順 1-0）

調べた日: 2026-11-29。公式文書を読んで分かったことと、実機で確かめる必要があることを分けて書く。レポート本体（`docs/research/gateway-centric-claude-agent.md`）を書くときの根拠にする。

## 1. Cognito のトークン交換（候補 B3 の前提）

- Cognito のユーザープールは、RFC 8693 のトークン交換に対応している（`GetDerivedToken`、またはトークンエンドポイントで `grant_type=urn:ietf:params:oauth:grant-type:token-exchange`）。
  - 条件: Essentials か Plus の機能プラン。アプリクライアントで `ALLOW_TOKEN_EXCHANGE_IMPERSONATION` か `ALLOW_TOKEN_EXCHANGE_DELEGATION` を有効にする。有効でなければ `OperationNotEnabledException` になる。
  - リフレッシュトークンは発行されない。`may_act` claim の発行や評価はしない。
  - 出典: https://docs.aws.amazon.com/cognito/latest/developerguide/cognito-user-pools-token-exchange.html
- **食い違い**: トークンエンドポイントのページ（token-endpoint.html）には、grant が `authorization_code`、`refresh_token`、`client_credentials` の3つしか書かれていない。機能別のページのほうが新しく、具体的なので、そちらを採る。ただし実機で確かめる。
- RFC 7523（jwt-bearer）に対応しているという記述は見つからなかった。

→ B3 の交換サーバーには、自作のものを置かずに **Cognito 自身を使える見込み**がある。AgentCore Identity には Custom OAuth2 credential provider（`grantType: TOKEN_EXCHANGE`）として登録する。

## 2. Web identity で AWS のロールセッションを得る（B2 と B3 の後半）

- `AssumeRoleWithWebIdentity` の `WebIdentityToken` には、ID トークンかアクセストークンを渡せる。IAM の OIDC プロバイダーは `aud` が Audience と一致することを求める。Cognito のアクセストークンには `aud` がなく、代わりに `client_id` が入る。そのため **ID トークンなら合う**と推測できる（文書に明記はない）。交換後のトークンの `aud` も実機で確かめる。
- Cognito のユーザープールを、カスタムの IAM OIDC プロバイダーとして登録できるかどうかは、文書に明記がない。実機で確かめる。
- `SourceIdentity` は claim `https://aws.amazon.com/source_identity` で付く。値は2〜256文字。信頼ポリシーに `sts:SetSourceIdentity` が要る。
- セッションタグは claim `https://aws.amazon.com/tags`（入れ子の形）か、`https://aws.amazon.com/tags/principal_tags/<Key>`（平らな形）で付く。信頼ポリシーに `sts:TagSession` が要る。入れ子の形の例は値が配列になっていて、本文の説明（値は1つの文字列）と食い違う。**平らな形で試す**。
- Cognito では、pre-token-generation（V2 以降。アクセストークンも変更できる）で、これらの claim を入れる。

## 3. IAM の outbound web identity federation（`AWS_IAM_ID_TOKEN_JWT` の前提）

- `iam:EnableOutboundWebIdentityFederation` を有効にすると、アカウント内の IAM プリンシパルが `sts:GetWebIdentityToken` で、AWS が署名した JWT を得られるようになる。アカウントごとの issuer（`https://<id>.tokens.sts.global.api.aws`）も作られる。
- JWT の `sub` は、呼び出し元の ARN。`SubjectMode=OriginIdentity` を指定すると、元の人やワークロードになる。
- アカウント全体で有効になる機能なので、有効にする前にユーザーに確認する。B3 の actor は、まず M2M（Cognito のクライアントクレデンシャル）で試し、この機能は使わずに済ませる。

## 4. Gateway の HTTP ターゲット

- 呼び出しの URL は次の形。
  - パススルー: `https://{gatewayId}.gateway.bedrock-agentcore.{region}.amazonaws.com/{targetName}/{path}`
  - Runtime: 同じホストの `/{targetName}/invocations`（POST）
- SSE は Runtime ターゲットで使えると明記されている。パススルーで使えるかは書かれていない。WebSocket についての記述はない。
- パススルーの `protocolType` は `MCP` / `A2A` / `INFERENCE` / `CUSTOM` のどれか。Gateway はプロトコルの変換をしない。`protocolType` は可観測性とポリシーの評価に使われる。
- 外への認証:
  - `GATEWAY_IAM_ROLE`: `iamCredentialProvider.service` / `region` を指定して署名する。
  - `CALLER_IAM_CREDENTIALS`: 呼び出し元の IAM で SigV4 署名する。受け付け側が `AWS_IAM` か `AUTHENTICATE_ONLY` のときだけ使える。AgentCore CLI では設定できないので、AWS CLI か API で設定する。
  - `JWT_PASSTHROUGH`、`OAUTH`、`API_KEY` もある。
- 書かれていないこと: ヘッダーをどう転送するか（とくに `Authorization`）、リクエストの時間の上限、`CALLER_IAM_CREDENTIALS` で署名するときのサービス名。いずれも実機で確かめる。

## 5. Claude Code を Gateway 経由にする条件（区間③）

- `ANTHROPIC_BASE_URL` を Gateway に向けるだけなら、サブスクリプションのログイン（`CLAUDE_CODE_OAUTH_TOKEN`）がそのまま使われる。その場合、Gateway は **`Authorization` と `anthropic-beta`（OAuth を示す値）をそのまま転送する必要がある**。転送しないと 401 になる（https://code.claude.com/docs/en/llm-gateway ）。
- 必要なエンドポイントは `/v1/messages`（必須）と `/v1/messages/count_tokens`（任意）。レスポンスをバッファすると、Claude Code が止まる。
- **衝突**: Gateway の受け付け側の JWT 認証も `Authorization` ヘッダーを使う。`AWS_IAM` で受け付ける場合も、SigV4 は `Authorization` を使う。サブスクリプションのトークンと Gateway の認証が、同じヘッダーを取り合う。
  - 回避策の候補: Gateway の認証用のトークンを別のヘッダーで受け付けられるか（`ANTHROPIC_CUSTOM_HEADERS` で付ける）を確かめる。できなければ、③の段階1は「Gateway を通せない」と結論する。段階2の Bedrock では、`CLAUDE_CODE_SKIP_BEDROCK_AUTH` と `ANTHROPIC_AUTH_TOKEN`（JWT）で Gateway の推論ターゲットに向けられる見込みがある。
- Bedrock の形式で使うエンドポイントは `/model/{model}/invoke`、`/model/{model}/invoke-with-response-stream`、`/model/{model}/count-tokens`。

## 6. 実行環境

| 観点 | AgentCore Runtime | Lambda Web Functions |
|---|---|---|
| 1回の時間 | セッションは最長8時間。15分操作がないと終了する | 1リクエスト最長900秒（15分）。ストリームも全体でこの上限 |
| 分離 | セッションごとに専用の microVM（CPU、メモリ、ファイルを分離し、終了時に消去） | 1つの環境が同時に複数のリクエストを処理する（既定は64。1〜128で設定でき、1 にすれば実質的に分離できる） |
| 成果物 | ARM64 のコンテナ | .zip のみ（コンテナについての記述はない）。Arm64 のみ |
| 受け付けの認証 | JWT（Cognito）の authorizer が組み込まれている | `IamAuth`（SigV4）か `ApplicationManaged`（自分のコードで認証する） |
| Gateway との接続 | 専用の Runtime ターゲットがある（SSE に対応） | パススルーになる（SSE に対応しているかは不明） |
| 課金 | 動いている CPU 時間とメモリ | リクエスト数、動いている CPU 時間、環境のメモリ |
| 未確認 | — | `/tmp` の容量、子プロセスを起動できるか、東京リージョンで使えるか、CDK のリソース |

暫定の判断: Claude Code CLI は、1ターンが15分を超えることがある。セッションの分離と Gateway の Runtime ターゲットも、計画の軸になる。そのため **AgentCore Runtime を第一候補**にする。Web Functions は、900秒の上限と、Gateway に SSE を通せるかを最小の試作で確かめ、比較表に残す。

## 7. AWS MCP Server

- 確認できたエンドポイントは `https://aws-mcp.us-east-1.api.aws/mcp` と us-west-2 だけ。**東京のエンドポイントは確認できていない**。まず us-east-1 を使う（下流の API の呼び出しは、リージョンを指定して東京のリソースにも向けられる見込み）。
- つなぎ方は2つ。
  - (1) OAuth 2.1。IAM の `signin:AuthorizeOAuth2Access` と `signin:CreateOAuth2Token` を使う。M2M は `aws signin create-oauth2-token-with-iam --grant-type client_credentials`。
  - (2) SigV4（`mcp-proxy-for-aws`）。
- AWS MCP Server は、独自の IAM アクションを持たない。下流のサービスの IAM で認可される。条件キーは2つある。
  - `aws:ViaAWSMCPService`（bool）
  - `aws:CalledViaAWSMCP`（例: `aws-mcp.amazonaws.com`）
- 確認できたツールは `run_script`、`get_presigned_url`、`get_tasks`。
- Gateway の背後に置けるかについての記述はない。区間②の方式 (a)（パススルーと `CALLER_IAM_CREDENTIALS`）で確かめる。OAuth 2.1 でつなげるので、Gateway の MCP ターゲットに OAuth の provider（M2M）を付ける方式も候補に加える。

## 8. 実機で分かったこと（デプロイの試行から）

- AgentCore Runtime は、コンテナを作らなくても **Node 22 の .zip（S3）で載せられる**（`codeConfiguration.runtime: NODE_22`）。エントリーポイントの拡張子は `.js` でなければならない（`.mjs` は 400 エラー）。ESM で書く場合は、`package.json` に `"type": "module"` を指定する。
- Gateway の `protocolType: MCP` を指定すると、HTTP ターゲット（Runtime やパススルー）を作れない（「HTTP target configuration is not supported for gateways with MCP protocol type」）。`protocolType` に指定できる値は `MCP` だけなので、指定を外した Gateway で試す。
- Cognito のアプリクライアントの `ALLOW_TOKEN_EXCHANGE_DELEGATION` は、CloudFormation の検査ツール（cfn-lint）では警告になるが、作成そのものは通った（JS SDK v3.1179 には `GetDerivedToken` と `ALLOW_TOKEN_EXCHANGE_*` がある。AWS CLI v2.38.1 にはまだない）。
- CDK の L1（`aws-cdk-lib` 2.278 の `aws_bedrockagentcore`）を使うには、CDK CLI 2.1149 以上が要る（クラウドアセンブリのスキーマ 55）。

## 9. 実機で確かめた結果（区間①、Identity、トークン交換、Web identity）

確かめた日: 2026-11-29。リソースは `GekkoProbeStack`（ap-northeast-1）。

### 区間①と Runtime の環境
- 区間①（Gateway → Runtime ターゲット、`JWT_PASSTHROUGH`）は動いた。JWT、セッション ID、`X-Amzn-Bedrock-AgentCore-Runtime-Custom-*` が Runtime まで届く。JWT がないとき、または不正なときは 401 になる。
- Runtime は、受け取った Cognito の JWT から **workload access token を自動で作り**、ヘッダー `WorkloadAccessToken`（と `x-amzn-bedrock-agentcore-runtime-workload-accesstoken`）でコンテナに渡す。
- Runtime の実行環境: arm64、Node v22.23.2、2 vCPU、メモリ 8GB、ディスク 9.8GB（overlay）。ホストは `*.lambda-microvm.*`（Lambda MicroVMs の上で動いている）。HOME（`/home/agentcore-runtime-user`）と `/tmp` に書き込める。`/var/task` は読み取り専用。子プロセスを起動できる。→ Claude Code CLI を動かす条件はそろっている。

### Cognito のトークン交換（RFC 8693）
- 成功した。発行されたアクセストークンは、`sub` がユーザー、`act.sub` / `act.client_id` がエージェントの M2M クライアントになる（「このエージェントが、このユーザーに代わって」がトークンに入る）。
- 前提の条件（文書に明記がなかったもの）:
  1. ドメインがマネージドログイン（バージョン2）であること。
  2. **アプリクライアントにマネージドログインのブランディングが割り当てられていること**。割り当てがないと、トークンエンドポイントが `token_exchange_requires_managed_login` で 400 を返す（SDK の `GetDerivedToken` は、割り当てがなくても通る）。
- `scope` に、subject のトークンにないスコープを要求すると拒否される（「Requested scopes are not permitted for this subject token」）。
- `subject_token_type` / `actor_token_type` は `access_token` と `id_token` だけを受け付ける。**`urn:ietf:params:oauth:token-type:jwt` は「Unsupported token type」で拒否される**。

### AgentCore Identity の OBO（`GetResourceOauth2Token` + `ON_BEHALF_OF_TOKEN_EXCHANGE`）と Cognito
- **今の時点では、そのままではつながらない**。診断用のトークンエンドポイント（`probes/token-spy`）で記録したところ、Identity は `subject_token_type=urn:ietf:params:oauth:token-type:jwt` を送っていた。Cognito はこの種類を拒否する。Identity の設定にはトークンの種類を指定する項目がない。
- Identity は、Cognito の discovery 文書の `grant_types_supported` にトークン交換が載っていなくても、交換を試みる。

### Web identity（`AssumeRoleWithWebIdentity`、Cognito を IAM の OIDC プロバイダーとして登録）
- ユーザーの **ID トークン → 成功**（B2 が成立する）。
- アクセストークン → 失敗（「Missing a required claim: aud」）。Cognito のアクセストークンには `aud` がない。
- **OBO で交換したアクセストークン → `Resources`（または `Audiences`）にリソースサーバーの識別子を指定すると `aud` が入り、成功した**。`SubjectFromWebIdentityToken` はユーザーの `sub` になる。リソースサーバーの識別子は URI 形式でなければならない（「must contain a scheme」）。登録されていない値は「Invalid resource requested」になる。
- IAM の OIDC の条件キーで `act`（エージェントの身元）を直接条件にすることはできない。エージェントごとに Audience（リソースサーバー）を分けて代わりにする案を検討する。
- `SourceIdentity` とセッションタグ: まだ確かめていない（pre-token-generation で claim を入れる必要がある。トークン交換で発行されるトークンにも trigger が効くかは未確認）。

## 10. Cognito ユーザー → AWS ロールセッションの結びつけ方の比較（B1〜B4、実機）

確かめた日: 2026-11-29。経路はすべて「クライアント → Gateway（Cognito JWT）→ Runtime（`JWT_PASSTHROUGH`）→ 各方式 → STS」。なりすましの試験では、別のユーザー（other）の `sub` を付けようとした（B1 はアプリが値を指定する。B2〜B4 は、署名を変えずに claim だけを書き換えたトークンを使う）。

| 方式 | 流れ | 通常 | なりすまし | `SourceIdentity` | エージェントの身元 | Identity の使い方 |
|---|---|---|---|---|---|---|
| B1 | 検証済み JWT の `sub` を使い、Runtime のロールが `AssumeRole` | 成功 | **通ってしまう**（アプリが任意の値を付けられる） | アプリが付ける | ロールの信頼関係（Runtime のロール）だけ | workload token のみ |
| B2 | クライアントが ID トークンをカスタムヘッダーで渡す → `AssumeRoleWithWebIdentity` | 成功 | 拒否（`InvalidIdentityToken`） | pre-token-generation の claim から付く | 残らない | 使わない |
| B3' | Runtime が Cognito の `GetDerivedToken`（RFC 8693、delegation）を呼び、`Resources` で aud を付ける → STS | 成功 | 拒否 | 付く（pre-token-generation の claim が交換後のトークンにも入る） | トークンの `act` に入る（STS の条件には使えない） | workload token と、エージェントのクライアントの secret の保管（API キーの provider） |
| **B4** | **Identity の OBO（`GetResourceOauth2Token` + `ON_BEHALF_OF_TOKEN_EXCHANGE`）→ 自前の RFC 8693 サーバー → STS** | 成功 | 拒否 | 付く（交換サーバーが claim を入れる） | トークンの `act` とタグ `agent` に入る | **OBO を含め、本来の使い方で通る** |

補足:
- B4 の交換サーバー（`probes/rfc8693-sts`）は、Lambda の関数 URL と KMS（RSA_2048、RS256）で作った。依存パッケージはない。
  - Identity が送る `subject_token_type=jwt` と、`access_token` の両方を受け付ける。
  - subject は、Cognito の JWKS で署名・iss・exp・client_id を検証する。
  - クライアントの認証は `client_secret_basic`。
  - 発行するトークンの `aud` は、許可した値だけ。
- B4 のトークンのタグを平らな形（`https://aws.amazon.com/tags/principal_tags/<Key>`）にしても、STS は受け付けた。CloudTrail に記録されるかは別途確かめる。
- 応答の時間（Gateway 経由、Runtime の処理を含む）: B1 4.2秒、B2 2.9秒、B3' 4.2秒、B4 6.3秒。B4 は交換サーバーのコールドスタートを含む。
- secret の扱い: 交換サーバーのクライアントの secret は Secrets Manager に置き、Identity に登録するときは `asm-exec` の `{{resolve:secretsmanager:...}}` で渡した（会話や記録に値を出さない）。

暫定の評価: なりすましへの強さと、Identity と Gateway の本来の使い方に沿っているかで見ると、**B4 が最もよい**。B3' は自前のサーバーが要らない点で運用が軽いが、Identity の OBO は使えず、エージェントが Cognito の secret を扱う。B2 はいちばん単純だが、エージェントの身元が残らない。B1 は比較の基準としてだけ残す。

## 11. setup-token の保管場所と料金

- Identity の API キーの provider に登録した値は、**このアカウントの Secrets Manager に、Identity が自動で作ったシークレット**として保管される。名前は `bedrock-agentcore-identity!default/apikey/<provider 名>-<乱数>`、`OwningService` は `bedrock-agentcore-identity`。OAuth2 の provider のクライアントの secret も、同じく `.../oauth2/<名前>-<乱数>` に置かれる。
- 料金（2026-11-29 に読んだ料金表による）:
  - AgentCore Identity: Runtime か Gateway を通して使う場合は追加料金なし。直接 API で呼ぶ場合は、トークンか API キーの取り出し1,000回あたり $0.010。
  - Secrets Manager: 1シークレットあたり月 $0.40、API の呼び出し1万回あたり $0.05。Identity が作ったシークレットを別扱いにするという記述は、料金表にも FAQ にもない。**課金されるものとして見積もる**（Cost Explorer で実際の請求を確かめる）。
- 複数ユーザーに広げる場合の注意: API キーの provider はユーザーごとに分かれないので、ユーザーごとにキーを持つには provider をユーザーの数だけ作ることになる。そうすると、シークレットの数に比例して月額がかかる。
- 出典: https://aws.amazon.com/bedrock/agentcore/pricing/ 、https://aws.amazon.com/secrets-manager/pricing/ 、https://aws.amazon.com/secrets-manager/faqs/

## 12. CloudTrail の記録（B2〜B4）

`AssumeRoleWithWebIdentity` のイベント（2026-11-29 に確認）:

| 方式 | principal（IdP） | `sourceIdentity` | `principalTags` | 引き継ぐタグ |
|---|---|---|---|---|
| B2 | Cognito のユーザープール | ユーザーの `sub` | `user` | なし |
| B3' | Cognito のユーザープール | ユーザーの `sub` | `user` | なし |
| B4 | 自前の交換サーバー（関数 URL のホスト） | ユーザーの `sub` | `user`、`agent` | `user`、`agent` |

- 平らな形のタグの claim（`https://aws.amazon.com/tags/principal_tags/<Key>`）は、Cognito の pre-token-generation で入れたもの（B2、B3'）も、自前のサーバーで入れたもの（B4）も、CloudTrail に `principalTags` として記録された。
- B4 だけが、エージェントの身元をセッションタグ（`agent`）として残せる。これを ABAC の条件（`aws:PrincipalTag/agent`）に使える。

## 13. 本物の Claude Agent SDK を Runtime で動かした結果

- 経路: クライアント → Gateway（Cognito JWT、ターゲット `agent`、`JWT_PASSTHROUGH`）→ Runtime（`gekko_agent`、Node 22 の .zip）→ Identity から setup-token を取り出す → Agent SDK（TypeScript、0.3.332）→ Claude Code 2.1.332 → Anthropic。
- 結果: 成功（モデル `claude-sonnet-5-5`、1ターン）。`apiKeySource` は `none`（サブスクリプションの OAuth は API キーに数えられない）。
- 時間（初回）: 全体18.6秒、エージェントの中で14.9秒、モデルの処理1.6秒。起動（コールドスタートと Claude Code の立ち上げ）が大半を占める。
- 容量: linux-arm64 の実行ファイルだけを同梱して、展開時 453MB（上限は展開 750MB、圧縮 250MB）。
- エージェントのロールに許したのは、`claude-subscription` の provider からの取り出しだけ（`GetResourceApiKey` と、そのシークレットの `GetSecretValue`）。Claude Code の子プロセスには AWS の認証情報を渡していない（`env` で環境を丸ごと置き換える）。

## 14. B5: Identity の OBO → 付け直しの中継 → Cognito（実機）

- 構成: 中継（`probes/b5-relay`、Lambda の関数 URL、試作）が2つのことをする。
  - discovery の文書は、Cognito のものを返す。issuer と JWKS は Cognito のままで、`token_endpoint` だけを中継に向ける。
  - `/token` では、`subject_token_type` / `actor_token_type` が `jwt` のとき、トークンの `token_use` を見て `access_token` / `id_token` に付け直し、Cognito の `/oauth2/token` にそのまま渡す。
- Identity の provider（`b5-obo`）の設定: Custom OAuth2。クライアントはエージェントの Cognito クライアント、`TOKEN_EXCHANGE`、`actorTokenContent: M2M`。
- 結果: **成功**。
  - 交換後のトークンは Cognito が発行したもので、`sub` がユーザー、`act` がエージェントのクライアント、`aud` がリソースサーバー。
  - `AssumeRoleWithWebIdentity`（B3' と同じロール）で、`sourceIdentity` にユーザーの `sub` が付いた。
  - claim を書き換えたトークンは拒否された。
- 中継のログで分かった、Identity が送るもの:
  1. actor 用の `client_credentials`（スコープなし）
  2. トークン交換。`subject_token_type=jwt`（**中継が `access_token` に付け直した**）、`actor_token_type=access_token`（そのまま）、`resource`（`GetResourceOauth2Token` の `resources` の値）
  - **Identity は、actor のトークンには `access_token` を付けるのに、subject のトークンにだけ `jwt` を付ける**。AWS への報告の材料になる。
- Identity の `GetResourceOauth2Token` の `resources` は、トークン交換の `resource` 引数として送られる。Cognito の交換で `aud` を付けるには、これを使う。
- 時間（Gateway 経由、Runtime の処理を含む）: 7.4秒（中継のコールドスタートを含む）。

### B4 との比較
| | B4 | B5 |
|---|---|---|
| トークンの発行と署名 | 自前（KMS の鍵を管理する） | Cognito |
| 自前で運用するもの | 発行サーバー、署名鍵、JWKS | 付け直しの中継だけ（鍵も状態も持たない） |
| 中継が破られたときの影響 | どのユーザーにもなりすませる | Cognito の検証（クライアントの secret、subject の署名）を飛ばせない。ただし、通るリクエストの中身を見られる |
| エージェントの身元 | `act` とタグ `agent` | `act`（タグにするには pre-token-generation で `agent` を足す。未検証） |
| AWS 側が直ったとき | 交換サーバーをやめて Cognito に移る | 中継を外して discovery を Cognito に向け直すだけ |

### B5 の中継の前段の絞り込み（実機）
中継に、Cognito に届く前に弾く確認を入れた。署名を Cognito の JWKS で検証し、そのうえで `iss`、期限、`token_use` を確かめる。加えて、パスと `grant_type` の制限、Basic 認証のクライアント ID の許可リスト、予約同時実行数 5 を設けた。

| リクエスト | 結果 | Cognito に届いたか |
|---|---|---|
| Identity からの正常な交換（Gateway → Runtime → Identity → 中継） | 200、STS まで成功 | 届いた |
| 許可していないパス（GET /other） | 404 | 届かない |
| `grant_type=password` | 400 `unsupported_grant_type` | 届かない |
| 許可していないクライアント ID | 401 `invalid_client` | 届かない |
| `sub` を書き換えた subject（署名はそのまま） | 400 `invalid_grant`（bad signature） | 届かない |
| JWT でない文字列 | 400 `invalid_grant` | 届かない |
| 正しい subject で、secret だけ違う | 400 `invalid_client_secret`（Cognito が判定） | 届いた（secret の照合は Cognito に任せる） |

- Identity の Custom OAuth2 provider のクライアントの認証方式は、`CLIENT_SECRET_BASIC` / `CLIENT_SECRET_POST` / `PRIVATE_KEY_JWT` / `AWS_IAM_ID_TOKEN_JWT` の4つで、SigV4 はない。そのため、関数 URL の IAM 認証（`AWS_IAM`）では Identity から呼べない。
- `AWS_IAM_ID_TOKEN_JWT`（STS が発行する JWT でクライアントを認証する）を使えば、中継が STS の JWKS でそれを検証し、共有の secret なしで「このアカウントからの呼び出しだけ」に絞れる見込みがある。ただし、アカウント全体に効く `iam:EnableOutboundWebIdentityFederation` が必要（未検証）。

### B5 の中継で送り元（AgentCore Identity）を識別する（実機）
- Identity の provider（`b5-obo`）のクライアントの認証を **`AWS_IAM_ID_TOKEN_JWT`** にすると、Identity は STS が署名した JWT を `client_assertion`（`client_assertion_type=urn:ietf:params:oauth:client-assertion-type:jwt-bearer`、RFC 7523）として送る。Cognito の secret は送らない（provider にも登録しない）。
- 前提: アカウントで outbound web identity federation が有効であること（このアカウントは有効だった。issuer は `https://<id>.tokens.sts.global.api.aws`、署名は RS256 か ES384）。
- 実際に届いた `client_assertion` の claim:
  - `sub`: **Runtime の実行ロールの ARN**（`GetResourceOauth2Token` を呼んだ workload のロール）
  - `aud`: 中継のトークンエンドポイント（`https://<関数 URL>/token`）
  - `https://sts.amazonaws.com/`: `invoked_by=bedrock-agentcore.amazonaws.com`、`aws_account`、`org_id`、`ou_path`、`source_region`、`principal_id`、`original_session_exp`
- 中継が確かめること:
  - STS の JWKS で署名を検証する。
  - `iss` がこのアカウントの issuer であること。
  - `aud` が中継のトークンエンドポイントであること。
  - 期限が切れていないこと。
  - `sub` が許可したロール（CDK でプローブの Runtime のロールを直接参照）であること。
  - `invoked_by` が `bedrock-agentcore.amazonaws.com` であること。
  - `aws_account` がこのアカウントであること。
  - 通ったものだけ、中継自身が Cognito の secret（`cognito-idp:DescribeUserPoolClient` で読み、メモリにだけ置く）で認証し直して、Cognito に渡す。
- 結果:

| 試験 | 結果 |
|---|---|
| Identity からの正常な交換（Runtime のロール、AgentCore 経由） | 成功（STS まで） |
| 本物の STS の JWT だが、別のプリンシパル（SSO のロール）で `invoked_by` なし | 401「caller principal not allowed」 |
| `sub` と `invoked_by` を書き換えた JWT | 401「bad signature」 |

- コールドスタートの注意: 最初の構成（メモリ 128MB、secret を初回のリクエストで読む）では、`client_credentials` の応答に 4.6秒かかり、Identity が「HTTP request failed against Token endpoint」で失敗した（Identity の待ち時間の上限は数秒と見られる）。メモリを 512MB にし、起動時に secret と JWKS を先に読み込むようにすると、冷えた状態でも全体で 2.3秒で成功した。
- これで中継は、「このアカウントの、このロールの Runtime のために、AgentCore Identity が呼んだリクエスト」だけを受け付ける。共有の secret はどこにも置かずに済む（Identity の保管庫からも、エージェントからも消えた）。

## 15. 採用した方式と片付け（2026-11-29）

- 採用: **B5**（Identity の OBO → 送り元を識別する中継 → Cognito のトークン交換 → `AssumeRoleWithWebIdentity`）。ロールは `gekko-binding-b5` に改名した。
- 削除したもの:
  - IAM のロール `gekko-binding-b1`〜`b4`
  - B4 の交換サーバー（Lambda、関数 URL、ロググループ、実行ロール）
  - B4 の IAM の OIDC プロバイダー
  - B4 のシークレット（`StsClientSecret`）
  - B4 の KMS の鍵（CloudFormation が削除を予約した。待機期間 7日）
  - Identity の provider `b4-obo` と `cognito-agent-client-secret`（それぞれのシークレットも消えた）
  - B3' と B4 にしか使わないスクリプト（`setup-binding-providers.mjs`）
- 残したソース（再現用）: `probes/rfc8693-sts`（B4）、`probes/token-spy`（診断）、`probes/runtime-probe/bind.js` の b1〜b4、`scripts/try-cognito-exchange.mjs`、`scripts/create-obo-provider.mjs`（Identity の OBO と Cognito を直接つなぐと失敗することの再現）。
- 削除後に B5 を再試験し、成功した。Identity が持つシークレットは `claude-subscription` の1つだけになった（B5 の provider は `AWS_IAM_ID_TOKEN_JWT` なので secret を持たない）。

## 16. 固定費（2026-11-29 時点、使っていない間）

| リソース | 月の固定費 | 備考 |
|---|---|---|
| Secrets Manager（Identity の `claude-subscription`） | $0.40 | Identity が持つシークレットはこれだけ |
| S3 の CDK の成果物（エージェントの .zip、190MB） | $0.01 未満 | 古い版は手で消した（CDK の成果物のバケットはほかのプロジェクトと共有なので、`cdk gc` は使わない） |
| KMS の鍵（B4、削除の待機中） | 7日分のみ | CloudFormation が削除を予約した |
| CloudWatch Logs | ほぼ $0 | Runtime のロググループはサービスが作り、保存期間が無期限になる。手で 7日に設定した（CDK の管理外） |
| Cognito（Essentials、2人） | $0 | 無料枠の範囲 |
| Secrets Manager（Identity の `cognito-status-m2m`、24節で追加） | $0.40 | 2LO の provider に預けた Cognito の secret |
| Cognito の M2M（`status-reader`、24節で追加） | 確かめていない | M2M のクライアントとトークンの発行は、料金の対象。料金表で確かめる |
| Gateway、Runtime、Lambda | $0 | 使った分だけ。Runtime はセッションの間メモリに課金されるので、待機時間を 900秒から 300秒に短くする |

固定費を抑える工夫:
- コンテナではなく .zip で載せる（ECR とイメージのビルド環境が要らない）。
- 常時動く資源（NAT、ALB、VPC Lattice、プロビジョンド同時実行）を置かない。
- 共有の secret をなくす（B5 の STS の JWT）。
- 用が済んだリソースはすぐに消す。

## 17. 区間②: エージェント → AWS MCP Server（実機、2026-11-29）

### 構成
- エージェント（`packages/agent`）が、B5 でユーザーのロールセッションを得る（`src/aws-session.ts`）。
  - セッション名は Runtime のセッション ID にする。
  - `SourceIdentity` には、交換後のトークンの claim から、STS がユーザーの `sub` を入れる。
- Claude Code の MCP クライアントは SigV4 で署名できない。そこで、エージェントのプロセスの中に、127.0.0.1 で待ち受ける署名の中継を置いた（`src/mcp-proxy.ts`）。
  - Claude Code には `type: http` の MCP サーバーとして渡す。
  - AWS の認証情報は親のプロセスのメモリにだけあり、Claude Code の子プロセスには渡らない。
- 転送先は、リクエストの `mcp` で切り替える。
  - `direct`: AWS MCP Server を直接呼ぶ。
  - `gateway-caller`: Gateway `gekko-mcp`（受け付けは `AWS_IAM`）→ パススルー（`CALLER_IAM_CREDENTIALS`）→ AWS MCP Server。
  - `gateway-role`: 同じ Gateway → パススルー（`GATEWAY_IAM_ROLE`）→ AWS MCP Server。
- `gekko-binding-b5` の権限:
  - AWS 管理ポリシー `ViewOnlyAccess`（メタデータの読み取りだけ）を付けた。
  - `aws:ViaAWSMCPService` が true でない呼び出しは、明示的に Deny する（`BoolIfExists`、`InvokeGateway` だけを除く）。
- Agent SDK では、`tools: []`（組み込みツールなし）、`strictMcpConfig`、`allowedTools` で、AWS MCP の読み取り系のツールだけを使わせる。`get_presigned_url` は `disallowedTools` に入れた。

### パススルーのターゲットの設定（CLI と CloudFormation で受け付けられた形）
```json
{"http":{"passthrough":{"endpoint":"https://aws-mcp.us-east-1.api.aws","protocolType":"MCP"}}}
[{"credentialProviderType":"CALLER_IAM_CREDENTIALS","credentialProvider":{"iamCredentialProvider":{"service":"aws-mcp","region":"us-east-1"}}}]
```
- `CALLER_IAM_CREDENTIALS` でも `iamCredentialProvider`（`service`、`region`）を受け付けた（文書には例がない）。
- 呼び出す URL は `https://{gatewayId}.gateway.bedrock-agentcore.{region}.amazonaws.com/{targetName}/mcp`。Gateway への署名は `service = bedrock-agentcore` で行う。

### 結果

| 経路 | `initialize`、`tools/list` | `tools/call`（AWS の API を呼ばないツール） | `tools/call`（`run_script` から AWS の API） | CloudTrail の身元 |
|---|---|---|---|---|
| `direct` | 成功 | 成功 | 成功 | `gekko-binding-b5/<セッション ID>`、`sourceIdentity` = ユーザーの `sub`、`invokedBy` = `aws-mcp.amazonaws.com` |
| `gateway-caller` | 成功 | 成功（`list_regions`） | **401**（「Your AWS credentials are invalid or have expired」） | — |
| `gateway-role` | 成功 | 成功 | 成功 | `McpGatewayRole/gateway-session-invocation`、`sourceIdentity` なし、`invokedBy` = `bedrock-agentcore.amazonaws.com` |

- `gateway-caller` の 401 は、管理者の SSO のセッションでも、B5 のロールセッションでも同じだった。
  - Gateway は FAS で呼び出し元の身元を AWS MCP Server に渡す。しかし、AWS MCP Server がその身元で下流の API を呼ぶ段階で失敗していると見られる。
  - 401 を受けた Claude Code は、MCP の OAuth（動的クライアント登録）を試み、404 になった。
- `direct` の書き込み（`CreateBucket`）は `AccessDenied` になった。CloudTrail にも、ユーザーの `sourceIdentity` 付きで拒否が残った。
- ポリシーシミュレーターでの確認:
  - 文脈キーがない呼び出し（AWS MCP Server を経由しない直接の呼び出し）では、`ListFunctions` も `CreateBucket` も `explicitDeny` になった。
  - `aws:ViaAWSMCPService = true` を付けると、`ListFunctions` は許可され、`CreateBucket` は `implicitDeny` になった。
- 速さ（`run_script` の1回）: 直接でも Gateway 経由（`gateway-role`）でも、9秒台だった。`initialize` と `tools/list` は、どちらも1秒前後だった。

### 区間②の結論（段階1）
- **ユーザーの身元を CloudTrail に残すには、AWS MCP Server を直接呼ぶしかない**（Gateway を通さない）。
  - `CALLER_IAM_CREDENTIALS` は、AWS MCP Server が下流の API を呼ぶところで動かない。
  - `GATEWAY_IAM_ROLE` では、下流の API を呼ぶ身元が Gateway の共有のロールになる。ユーザーごとに権限を絞れず、CloudTrail からユーザーをたどれない。
- Gateway を通す場合、統制と可観測性で得られるもの（Gateway のログ、ポリシー、レート制限）と、失うもの（ユーザーごとの IAM の権限、CloudTrail の身元）の比較は、レポートで扱う。
- 区間②の統制の代わり: ロールの権限（`ViewOnlyAccess` と、AWS MCP Server を経由しない呼び出しの Deny）、Agent SDK のツールの絞り込み、CloudTrail（`sourceIdentity` = `sub`、`invokedBy` = `aws-mcp.amazonaws.com`）で補う。

### 片付け
- 試験用の Gateway（`gekko-mcp-try`、CLI で作成）とそのターゲットは削除した。
- プローブの Runtime（`gekko_probe`）、Gateway のターゲット `probe-runtime`、プローブの実行ロール、ロググループを削除した。中継が受け付ける呼び出し元は、エージェントのロールだけにした。
- 残した Gateway `gekko-mcp` は、Gateway のあり・なしの比較（bench）に使う。使い終わったら削除する。

## 18. 区間①（Web アプリ → AG-UI のエージェント）: Gateway あり・なしの比較（実機、2026-11-29）

### 構成
- ブラウザ → Web アプリ（BFF、Lambda Web Functions、`packages/web`）→ エージェント（AgentCore Runtime、HTTP プロトコル、.zip）。
  - Web アプリへのログインは、Cognito のマネージドログイン（認可コード + PKCE、機密クライアント `web-bff`）。
  - トークンは DynamoDB にだけ置く。ブラウザに渡すのは、HttpOnly の Cookie に入れたセッション ID だけ。
- 経路は2つ。A は Gateway（`CUSTOM_JWT`）→ Runtime ターゲット（`JWT_PASSTHROUGH`）。B は Runtime を直接呼ぶ（`CUSTOM_JWT`）。
- エージェントは AG-UI の SSE を返す。変換には、公式の `@ag-ui/claude-agent-sdk`（0.0.9）の `ClaudeAgentAdapter` を使った。
  - この統合が求める版に合わせ、Agent SDK は 0.3.306 に固定した。
- 比較のスクリプト: `bench/agui-bench.mjs`。BFF と同じ呼び方（`@ag-ui/client` の `HttpAgent`）で、A と B を交互に呼ぶ。

### 統合で分かったこと
- `forwardedProps` で、クライアントが実行の設定を書き換えられる。対象は `resume`、`model`、`maxTurns`、`maxBudgetUsd`、`strictMcpConfig`、`betas` など。
  - エージェントと BFF の両方で、`forwardedProps` を空にして防いだ。
- 会話を続けるとき、統合は親のプロセスで会話の記録の有無を確かめる（`getSessionInfo`）。
  - 子（Claude Code）に別の HOME を渡すと、記録が見つからずに失敗する（「Original SDK session is unavailable」）。
  - 親と子に同じ `CLAUDE_CONFIG_DIR` を渡して直した。直したあとは、A でも B でも、2回目の発言で前の会話を覚えていた。
- AG-UI のプロトコルの Runtime は、文書ではコンテナが前提。HTTP プロトコルと .zip のままでも、AG-UI の SSE は Gateway を通って流れた。

### 結果（各3回の中央値、ミリ秒）

| シナリオ | 経路 | 最初のイベント | 最初のテキスト | 全体 | イベントの最大の間隔 | 成功 |
|---|---|---|---|---|---|---|
| 短い応答 | A Gateway | 2,386 | 12,474 | 13,814 | 9,421 | 3/3 |
| 短い応答 | B 直接 | 2,425 | 16,485 | 17,542 | 10,306 | 3/3 |
| ツール1回 | A Gateway | 2,720 | 16,931 | 17,468 | 8,826 | 3/3 |
| ツール1回 | B 直接 | 2,554 | 17,527 | 18,090 | 9,393 | 3/3 |
| ツール3回 | A Gateway | 2,192 | 22,214 | 23,160 | 7,593 | 3/3 |
| ツール3回 | B 直接 | 2,213 | 23,168 | 23,494 | 7,611 | 3/3 |

- 毎回、新しいスレッド（Runtime の新しいセッション）で測った。
- Gateway による遅れは見られなかった。差は、Claude の応答時間のばらつきの範囲に収まる。
- イベントが7〜10秒途切れる区間があっても、SSE は最後まで切れなかった。
- ブラウザからの通し（Web Functions を含む、1回目の発言）: A は全体 9.4秒、B は 8.2秒。
- CSV: `bench/results/agui-2026-11-29T11-24-49-956Z.csv`

### 統制: ユーザーごとのレート制限（`GatewayRateLimit`、`$.context.jwt.sub` ごとに1分3回）
- Runtime ターゲット（HTTP）にも効いた。超えると 429（`{"error":"Rate limit exceeded","metric":"requests","retryAfter":20}`）が約30ミリ秒で返り、Runtime には届かない。
- 効き方はおおよそだった。15回を続けて送ると、11回が通り、4回が 429 になった。
  - 文書にも、制限を超えると決まったあとも結果が行き渡るまで時間がかかる、立ち上がりは多めに通す、1秒1回より低い制限はおおよそ、と書かれている。
  - 回数の上限を厳密に守らせるのは、台帳（段階2）で行う。
- 別のユーザー（other）は、me が止められているあいだも通った。
- エージェントが返した 400 は、424（「Received error (400) from runtime」）になって返った。Runtime を直接呼んでも 424 になったので、変えているのは Gateway ではなく Runtime（HTTP プロトコル）。AG-UI のクライアントのエラーの扱いで、気をつける点になる（19節）。

### 可観測性: Gateway のログ（`APPLICATION_LOGS` を CloudWatch Logs へ）
- Runtime ターゲット（HTTP）では、1件のリクエストにつき3行が残る（開始、ターゲットの実行、完了）。項目は、リクエスト ID、トレース ID、ターゲット ID。
- **ユーザー（`sub`）、本文、状態コードは残らない**。429 で止めたリクエストも記録されない。
  - トークンの形をした文字列も見つからなかった。
  - ユーザーをたどるには、トレース（レート制限の属性に、判定に使った値が入る）が要る。トレースを使うには、アカウント全体の CloudWatch Transaction Search を有効にする必要があるので、まだ試していない。
- 当面は、BFF とエージェントのログ（`sub`、スレッド、時間）と、Gateway のリクエスト ID で突き合わせる。
- メトリクス（`AWS/Bedrock-AgentCore`）には `Invocations`、`Throttles`、`Latency`、`Duration`、`UserErrors`、`SystemErrors` がある。

### 可観測性: Gateway のトレース（`TRACES` を X-Ray へ、Transaction Search で `aws/spans` に入る）
- このアカウントでは、Transaction Search がすでに有効だった（索引の対象は 100%。以前からの設定で、変えていない）。
- Gateway のトレースの配信（`CfnDeliverySource` の `logType: TRACES` → `CfnDeliveryDestination` の `XRAY`）を CDK に足した。
- 1件のリクエストに数個のスパンができる。同じトレース ID で結びつけると、次のものが取れた。
  - **ユーザー**: `jwt.sub`、`jwt.iss`、`jwt.scope`、`jwt.token_use`、`auth.inbound.authorizer_type`。JWT そのものは入っていなかった。
  - **レート制限の判定**: `aws.agentcore.gateway.throttle.customer.decision`（`allowed` / `throttled`）、`resolved_values`（判定に使った `sub`）、`limit_key`、`matched_entry`。
  - **時間**: `overhead_latency_ms`（Gateway 自身の処理）、`latency_ms`、`target.network_latency_ms`、ターゲットの状態コード。
- 10件を送った結果、トレースでは me が6件許可・2件 throttled、other が2件許可だった（クライアント側の結果と一致）。
- Gateway 自身の処理時間は 6〜17ミリ秒（8件）。区間①の比較で遅れが見えなかったことと合う。
- **ログには残らないユーザーと 429 が、トレースには残る**。ユーザーごとの監査や利用状況の把握は、トレース（`aws/spans`）を使う。

### 区間①の結論（段階1の時点）
- **Gateway を通す**。遅れは測れないほど小さく、ストリーミングも会話の続きも壊れない。ユーザーごとのレート制限が、Runtime の手前で効く。
- 足りないところ:
  - Gateway のログにユーザーが残らない。トレースで補える（`jwt.sub` とレート制限の判定が残る）。
  - レート制限がおおよそである。台帳（段階2）で補う。

## 19. Runtime のプロトコル: HTTP と AGUI の比較（実機、2026-11-29）

### 作れるか
- 文書（runtime-agui-protocol-contract）は「AGUI のエージェントは ARM64 のコンテナで載せる」としている。しかし、**.zip（Node 22 のコードのデプロイ）のまま `serverProtocol: AGUI` で作れた**（READY になった）。
- 同じコードと設定で、プロトコルだけを変えた Runtime `gekko_agent_agui` を作った。Gateway の Runtime ターゲット（`agent-agui`、`JWT_PASSTHROUGH`）にも登録できた。
- エージェントの中身は同じでよい。`POST /invocations` で SSE を返し、`GET /ping` に答える。

### 異常系の返り方（`bench/protocol-probe.mjs`）

| 経路 | 正しくない入力（エージェントが 400） | JWT なし | JWT が不正 |
|---|---|---|---|
| HTTP、Gateway 経由 | 424、JSON | 401、JSON（Gateway） | 401、JSON（Gateway） |
| HTTP、直接 | 424、JSON | 401、JSON-RPC 風の JSON | 403、JSON |
| AGUI、Gateway 経由 | **200、SSE の `RUN_ERROR`**（`code: AGENT_ERROR`） | 401、JSON（Gateway） | 401、JSON（Gateway） |
| AGUI、直接 | **200、SSE の `RUN_ERROR`**（`AGENT_ERROR`） | **401、SSE の `RUN_ERROR`**（`UNAUTHORIZED`） | **403、SSE の `RUN_ERROR`**（`ACCESS_DENIED`） |

- AGUI プロトコルでは、Runtime がエラーを AG-UI のイベント（`RUN_ERROR`）に変えて返す。AG-UI のクライアントは、エラーをいつもと同じ形で受け取れる。
- Gateway の受け付けで弾いたもの（JWT なし、JWT が不正）は、どちらのプロトコルでも Gateway の JSON になる。BFF では、この場合を別に扱う必要がある。

### 速さと機能（各2回の中央値、ミリ秒）

| シナリオ | HTTP・Gateway | HTTP・直接 | AGUI・Gateway | AGUI・直接 |
|---|---|---|---|---|
| 短い応答（全体） | 43,614 | 30,717 | 38,808 | 38,682 |
| ツール1回（全体） | 33,033 | 36,833 | 27,540 | 19,877 |

- 8通りすべてが最後まで成功した。
- この回は、全体に Claude の応答が遅かった（18節の短い応答は 13〜17秒）。回数も少ないので、プロトコルや経路による差は、ばらつきに埋もれて読み取れない。
  - Gateway 自身の処理時間は、トレースで 6〜17ミリ秒（18節）。
- AGUI でも、Gateway を通した会話の続き（2回目の発言）が動いた。
- CSV: `bench/results/agui-2026-11-29T11-58-26-257Z.csv`（短い応答）、`agui-2026-11-29T12-01-50-316Z.csv`（ツール1回）

### 結論
- **AGUI プロトコルを使う**。理由は3つ。
  - AWS が想定している形である。
  - エラーが AG-UI のイベントで返る。
  - .zip のままでよい（コンテナと ECR が要らない）。
- HTTP プロトコルとの違いは、エラーの返し方だけだった。速さとストリーミングに違いは見られなかった。

### 片付け（2026-11-29）
- エージェントを AGUI の Runtime（`gekko_agent_agui`）1つにした。Gateway のターゲット `agent` と、Web アプリの接続先（SSM の `/gekko/web/agent-urls`）を AGUI の Runtime に向けた。
- 削除したもの:
  - HTTP プロトコルの Runtime（`gekko_agent`）
  - Gateway のターゲット `agent-agui`
  - MCP 用の Gateway（`gekko-mcp`）、そのターゲット2つ、そのロール
  - 試作の Runtime（`gekko_agui_zip_try`、CLI で作成）
  - 削除した Runtime のロググループ2つ
- エージェントの MCP の中継は、直接の経路だけにした。`gekko-binding-b5` の Deny は、Gateway の除外をやめて、AWS MCP Server を経由しないすべての呼び出しを拒否する形にした。
- AGUI の Runtime のロググループの保存期間を7日にした（サービスが作るので CDK の管理外）。
- 古い JSON の呼び方のスクリプト（`scripts/invoke-agent.mjs`）を削除した。
- 片付けたあとに、Gateway 経由と直接の両方で、AWS MCP のツールを使う実行と異常系を確かめ直した。

## 20. 段階3: 外部のサービス（GitHub）を、照合してからつなぐ（実機、2026-11-29）

### 構成
- 照合に使うメールアドレス:
  - Cognito のユーザーに、デモデータとして、管理者の操作で `email` と `email_verified: true` を付けた。プールは作り直していない。
  - pre-token のトリガーで、アクセストークンに `email` と `email_verified` を入れた。
  - クライアントの `writeAttributes` から `email` を外し、`keepOriginal: { email: true }` にした。CLI のクライアントから書き換えると `NotAuthorizedException` になった。
- GitHub:
  - 無料の Organization `gekko-14` と、そこにインストールした GitHub App。インストール先は、選んだリポジトリだけ。権限は、Contents（読み取り）、Issues（読み書き）、Metadata、Members（読み取り）、Email addresses（読み取り）。
  - Identity の provider は `github`（`GithubOauth2`）。コールバックの URL は provider を作ったときに決まるので、仮の値で作ってから、本物の値に更新した。
- 同意（3LO、`USER_FEDERATION`）は、エージェントの workload identity で行う。
  - 同意がまだのときは、`authorizationUrl` を AG-UI の `CUSTOM` イベント（`gekko.connection`）で画面に送る。
  - 戻り先は BFF の `/connect/github/callback`。BFF は、ログイン中の本人のトークンで `CompleteResourceTokenAuth` を呼ぶ。
- 照合は、エージェントでトークンを使う前に毎回行う。条件は2つ。
  - GitHub の確認済みのメールアドレスに、Cognito のメールアドレス（確認済み）がある。
  - Organization `gekko-14` に所属している（`state: active`）。
- GitHub の公式のリモートの MCP サーバー（`https://api.githubcopilot.com/mcp/`）を、エージェントの中継（`startBearerMcpProxy`）から直接呼ぶ。
  - 付けるヘッダーは `X-MCP-Readonly: true` と `X-MCP-Toolsets: context,repos,issues`。
  - 照合に通っていない間は、中継が「ツールのない MCP サーバー」として答える。
- 画面は、メッセージを送らなくても、つなぎ先の状態を出す。
  - ページを開いたとき、タブに戻ったとき、「更新」を押したときに取り直す。
  - 取り直すときは、エージェントに「メッセージが空の実行」を送る。エージェントは Claude を呼ばずに、状態だけを返す。
  - AWS（運営者が許可、同意は不要）も、同じイベントで状態を出す。

### 結果
- 同意のあと、GitHub App のユーザーのトークンで、GitHub の MCP サーバーを使えた（`get_file_contents` で README を読んだ）。
  - 文書では確かめられなかったが、GitHub App のトークンは受け付けられた。
- 照合: me（メールアドレスが一致し、所属もしている）は `connected` になった。許可する Organization を所属していない名前にすると、`rejected`（「許可した Organization に所属していない」）になった。
- ユーザーの分離: other は、me が接続済みでも `not_connected` になり、同意の URL が返った。
- 公開のリポジトリは、インストールしていなくても読める（GitHub の仕様）。インストールで絞られるのは、非公開のデータと書き込み。
- ログ（エージェント、BFF）に、GitHub のトークン（`ghu_` など）、Claude のトークン、JWT の文字列は出ていなかった。

### 文書からは読み取れなかったこと
- **`CompleteResourceTokenAuth` の呼び出し元には、provider の client secret を読む権限が要る**。完了の処理で、Identity は呼び出し元（BFF）の権限で secret を読み、認可コードをトークンに交換する。権限がないと、`AccessDeniedException`（secret の読み取り）になる。
- **同意を完了するトークンは、同意を始めたトークンそのものでなければならない**（26節で確かめ直した。当初は「同じクライアントなら通る」と見ていたが、誤りだった）。同じユーザーでも、CLI のクライアントで始めて Web のクライアントで完了すると、`AccessDeniedException: Invalid or expired session` になった。ここで通ったのは、BFF のトークンがそのままエージェントに届き、始めたトークンと完了のトークンが同じ値だったから。保管庫のトークン自体は、ユーザー（`sub`）ごとに置かれる（同意のあとは、どちらのクライアントのトークンでも使えた）。
- **Runtime と Gateway が自動で作る workload identity は、ほかから使えない**。`GetWorkloadAccessTokenForJWT` が「WorkloadIdentity is linked to a service」で拒否される。そのため、接続の状態の確認も、エージェントの中で行う必要がある。
- **`forceAuthentication: true` で呼ぶと、保管庫のトークンが消える**。照合に通らなかったときに、つなぎ直し用の URL を作る目的でこれを呼んだところ、トークンが消えた。保管庫から特定のユーザーのトークンを消す API はないので、照合に通らないトークンを捨てる手段として使える。
- 同意の URL は1回だけ使え、10分で切れる。2回目に開くと「Invalid request」になる。
- **Web Functions のログ**: 指定したロググループのほかに、名前の末尾に `.local` を付けたロググループにも書く。自前の実行ロールでは、両方への書き込みの権限が要る。権限がないと、ログは何も残らない。

### GitHub の MCP を Gateway の背後に置く場合（比較、試作は削除した）
- Gateway のパススルー（`protocolType: MCP`）に、`OAUTH`（`AUTHORIZATION_CODE`）で GitHub の provider を付けた。

| 確かめること | 結果 |
|---|---|
| 同意の求め方 | 401 と、`WWW-Authenticate: Bearer authorization_uri="…"`（MCP の OAuth のやり方） |
| ユーザーごとか | ユーザーごと。保管は Gateway の workload identity にひも付き、エージェントとは別に同意が要る |
| 読み取りだけの制限 | 付けたヘッダー（`X-MCP-Readonly`）が届く。46個のツールが23個になり、書き込みは0個 |
| トレース | `jwt.sub` ごとに、状態コード（200 / 401）が残る |
| 照合 | **はさめない**。トークンは Gateway の中で使われる。インターセプターの入力にも、外向きのトークンは含まれない（文書による） |

- 結論: **直接つなぐ**。Gateway には、ユーザーごとのトークン、トレース、レート制限がある。しかし、「同じ人だと確かめてから使わせる」を守れない。
  - エージェントの保管庫のトークンで照合する組み合わせも採れない。Gateway とエージェントで保管庫が別なので、別々の GitHub アカウントで同意できてしまう。

## 21. つなぎ先への中継を Gateway の背後に移し、エージェントの出口を Gateway に一本化する（実機、2026-11-30）

### 理由
- 17節と20節では、エージェントの中の中継から、AWS MCP Server と GitHub の MCP へ、Gateway を通らずに直接出ていた。これでは統制に一貫性がなく、野良の MCP と同じ形になる。
- 一方、Gateway の外向きの認証だけでは、AWS ではユーザーの身元が消える（17節）。GitHub では照合をはさめない（20節）。
- そこで、認証を付ける中継（connector）を、エージェントの中から Gateway の背後の Runtime に移した。

### 構成
```
エージェント ─ユーザーの JWT─▶ Gateway ─JWT_PASSTHROUGH─▶ gekko_connector_aws（Runtime）── B5 + SigV4 ──▶ AWS MCP Server
                                      └─JWT_PASSTHROUGH─▶ gekko_connector_github（Runtime）─ 3LO + 照合 + Bearer ─▶ GitHub の MCP
```
- コードは `packages/connectors`。共通の土台は `core.ts` で、つなぎ先ごとの部分が `aws.ts` と `github.ts`。
  - 同じ .zip（約2.6MB）から、入口だけを変えて Runtime を2つ作った。ロールは、それぞれ自分の分の権限だけを持つ。
  - B5 の中継の許可リストは、connector-aws のロールにした。
- 中継の Runtime は HTTP プロトコルで、`/invocations` で MCP の JSON-RPC を受ける。Gateway の Runtime のターゲット（`aws-mcp`、`github-mcp`）として登録した。
- 上流とのセッション（`Mcp-Session-Id`）は、中継のメモリで持つ。エージェントの側には、セッションのない MCP サーバーとして見せる。
- 接続の状態は、中継が独自のメソッド `gekko/status` で返す。エージェントは、Gateway 経由で問い合わせる。
- エージェントには、Gateway を呼ぶ薄いローカルの中継だけが残った。付けるのは、ユーザーの JWT と、つなぎ先ごとの Runtime のセッション ID だけ。エージェントのロールから、B5、GitHub の provider、secret の権限を外した。

### 結果
- 両方のつなぎ先が、Gateway を通して動いた。AWS MCP の `run_script` も、GitHub の `get_file_contents` も成功した。
- CloudTrail には、ロールセッション名 `aws-mcp-<会話>`、`sourceIdentity` = ユーザーの `sub`、`invokedBy` = `aws-mcp.amazonaws.com` が残った。17節の区間②と同じ身元の残り方を、Gateway を通したまま保てた。
- Gateway のトレースで、ターゲット（`aws-mcp`、`github-mcp`）ごとに、`jwt.sub` と状態コードが分かる。中継のログには、ユーザー、ツールの名前、上流の状態コードが残る。
- GitHub は、中継の身元（workload identity）でつなぎ直す必要があった。保管庫が、身元ごとに分かれるため。
- 速さ（ツールを1回呼ぶ実行、各3回の中央値、毎回新しい会話）:

| 形 | 最初のイベント | 全体 |
|---|---|---|
| 前（エージェントから直接） | 2.7秒 | 34.6秒 |
| 後（Gateway の背後の中継） | 5.6秒 | 32.4秒 |

  - 全体の差は、Claude の応答のばらつきの範囲。
  - 最初のイベントが遅れたのは、実行の初めに、2つのつなぎ先の状態を確かめるため（毎回、中継の Runtime を冷えた状態から起動する）。
  - CSV: `bench/results/` の `connector-before.log`、`connector-after.log` に対応するもの。
- ログ（エージェント、中継）に、トークン（`ghu_`、`sk-ant`、JWT）と認証情報の文字列は出ていなかった。

### 気づいたこと
- **Runtime のセッションは一度に1件ずつしか処理しない**。Claude Code は MCP のリクエストを並行して送ることがあり、同じ中継のセッションに同時に届くと、409 になった。
  - エージェントの中継で、同じつなぎ先へは1件ずつ順に送る形にした（応答の本文を受け取り終わるまで次を待つ）。409 のときは、少し待ってやり直す。直したあとは、409 は出なかった。
- Claude Code が最初に送る `server/discover` に、GitHub の MCP サーバーはエラーを返す。Runtime はそれを 424 に変える。Claude Code は無視して進むので、害はない。
- エージェントの身元に許可していた戻り先の URL は外した。エージェントの保管庫には、古い GitHub のトークンが残っている。これを消す API はないが、使う処理はもうない。

### 照合の失敗とセッションの結びつけ（ブラウザで確かめた、2026-11-30）
- 方法: 通常のウィンドウで me、シークレットウィンドウで other にログインした（other ではメッセージを送らず、状態の表示だけを使った）。
- **セッションの結びつけ**: other の画面に出た同意の URL を、me のブラウザで開いて同意した。BFF が me のトークンで完了を呼ぶと、`AccessDeniedException: Invalid or expired session` で拒否された。同意の URL を他人に踏ませてトークンを横取りすることは、成り立たない。
- **メールアドレスが合わない場合**: other が GitHub（`mahitotsu`）で同意すると、同意自体は完了した。そのあと照合で、`rejected`（「GitHub の確認済みのメールアドレスに、ログインしたユーザーのメールアドレスがない」）になり、GitHub のツールは渡らなかった。
  - 拒否した時点で、`forceAuthentication: true` の呼び出しによって、other の保管庫のトークンが消えた。次の確認では `not_connected` になった（中継の記録で確かめた）。

## 22. Gateway をエージェント用とツール用に分け、つなぎ先を MCP ターゲットにする（実機、2026-11-30）

### 理由
- 21節の形では、1つの Gateway（`gekko-probe`）に、エージェントと、つなぎ先ごとの中継2つの計3つを、どれも Runtime の HTTP ターゲット（`http.agentcoreRuntime`、`JWT_PASSTHROUGH`）として置いていた。
- AWS のドキュメント（2026-11-30 に読んだ）の記述は次のとおり。
  - HTTP ターゲットは、集約、プロトコルの変換、能力の同期、セマンティック検索をしない。パスで1つずつ呼ぶ（gateway-core-concepts）。
  - MCP サーバーは MCP ターゲット（`mcp.mcpServer`）にすると、Gateway が1つの MCP サーバーとしてツールをまとめる。ツールの名前は `<ターゲット>___<ツール>` になる。
  - Runtime のターゲットは、`protocolType: MCP` の Gateway には置けない（gateway-target-http-runtime）。
  - 信頼の境界や用途が違うターゲットは、別の Gateway と別の実行ロールに分ける（gateway-outbound-auth）。
- エージェントは HTTP ターゲットのままでよい。つなぎ先ごとの中継を MCP ターゲットにし、Gateway を2つに分けた。

### 構成
```
BFF ─利用者の JWT─▶ gekko-agent（プロトコルの指定なし）─JWT_PASSTHROUGH─▶ エージェント（Runtime、AGUI）
エージェント ─利用者の JWT─▶ gekko-tools（MCP）─トークン交換（aud = aws-role）─────────▶ gekko_connector_aws（Runtime、MCP）
                                        └─トークン交換（aud = github-connector）─▶ gekko_connector_github（Runtime、MCP）
```
- `gekko-tools` の設定: `protocolType: MCP`、対応する版は `2025-11-25` と `2025-06-18`、セッションあり（3600秒）、応答のストリーミングあり。
- ターゲット `aws` と `github`: `mcp.mcpServer`。エンドポイントは Runtime の呼び出しの URL（ARN を URL エンコードしたもの）。`listingMode: DYNAMIC`。
- 外向きの認証: `OAUTH`、`grantType: TOKEN_EXCHANGE`。宛先は `customParameters.resource` で、ターゲットごとに変えた。
  - provider は、はじめ B5 の `b5-obo` を使った。役割（ツール用 Gateway のトークン交換）に合わせて `cognito-token-exchange` を作り直し、`b5-obo` は削除した。設定の中身は同じ。
  - AWS と GitHub で provider を分けなかった。2つのターゲットは同じ Gateway のロールで交換を頼むので、provider を分けても守れる範囲は広がらない。トークンは `aud` で分かれ、それぞれの受け取り手（IAM のロール、GitHub の中継）は自分の `aud` しか受け付けない。
- B5 の変換役（`probes/b5-relay`、トークンの種類のラベルを付け直す Lambda）の許可リスト（`ALLOWED_PRINCIPALS`）は、ツール用 Gateway のロールだけにした。
- 中継の Runtime は MCP プロトコル（`0.0.0.0:8000/mcp`）にした。受け付けは `allowedAudience` で、自分宛てのトークンだけにした。利用者の元のトークンでは、中継を直接呼べない。
- connector-aws は、届いたトークン（aud = aws-role）で、そのまま `AssumeRoleWithWebIdentity` する。中継の中での OBO はやめた。
- 使わせる AWS のツールの許可リストは、エージェントの `allowedTools` から、connector-aws に移した。一覧から外し、呼び出しも断る。
- 古い Gateway（`gekko-probe`）は置き換えで消えた。名前は用途に合わせて `gekko-agent` と `gekko-tools` にした。

### 確かめた結果
確かめ用の MCP の Gateway と、最小の MCP サーバー（Runtime）を一時的に作った。結論が出たあと削除し、API で消えたことを見た。
- **MCP サーバーのターゲットは、トークンのパススルーに対応しない**（文書の対応表）。利用者の身元を渡す手段は、トークン交換だけだった。
- **Gateway のトークン交換は、B5 の変換役を通って成功した。**
  - つなぎ先の中継（MCP サーバー）に届いたトークン: `sub` = 利用者、`act` = エージェントの M2M クライアント、`aud` = `customParameters.resource` の値。
  - `email`、`email_verified`、SourceIdentity 用の claim も入っていた。
  - Runtime は、このトークンから workload access token を作った。
- **セッション**: 中継には `Mcp-Session-Id` が届いた。Gateway のセッションの中では同じ値で、Gateway のセッションごと・利用者ごとに別の値だった。Runtime のセッション ID のヘッダーは届かない。
- **URL モードのエリシテーション**: 中継が `tools/call` に返した `URLElicitationRequiredError`（-32042）は、Gateway を通ってそのままクライアントに届いた。
- **ロールセッション**: connector-aws のロールセッションの `sourceIdentity` は、利用者の `sub` だった（中継の記録）。
- 許可していないツール（`aws___get_presigned_url`）の呼び出しは、中継が断った。Gateway はこれを `isError` の結果に変えて返した。

### つなぎ先の状態の伝え方を変えた
- 独自のメソッド `gekko/status` は、MCP ターゲットを通らない。接続の状態をツールとして出すのも、MCP の使い方に合わない（Claude Code でも、認証の要否は接続の層で示す）。実行の前の状態の確認は、やめた。
- GitHub に未接続のとき、または照合に通らないとき、中継は `tools/call` に -32042 を返す。同意の URL と、利用者向けの文（照合に失敗した理由を含む）を載せる。
- Claude Code は、-32042 を受け取ると `onElicitation` を呼ぶ。エージェントは、URL を AG-UI の `CUSTOM` イベント（`gekko.connect_required`）で画面に渡す。Claude Code には `cancel` を返す。
- 未接続でも GitHub のツールが一覧に出るように、上流の一覧の写し（23個）を中継に同梱した。写しは `packages/connectors/scripts/snapshot-github-tools.mjs` で作る。

### エージェント全体での結果（me は GitHub に接続済み、other は未接続）
| 利用者 | 使ったツール | 最初のイベント | 全体 | 結果 |
|---|---|---|---|---|
| me | AWS の `list_regions`、GitHub の `get_me` | 2.3秒 | 25.5秒 | 両方成功 |
| other | GitHub の `get_me` | 3.2秒 | 40.5秒 | 画面に同意のリンクが届いた |

- 各1回。応答の時間は、Claude の応答のばらつきに左右される。21節の後の形は、最初のイベントが 5.6 秒、全体が 32.4 秒だった。最初のイベントが早くなったのは、実行の前の状態の確認をやめたため。
- other の応答の文に、URL は入っていなかった。モデルには、「URL を開く手順がキャンセルされた」とだけ伝わった。
- エージェントと中継のログに、JWT、GitHub のトークン、Claude のトークン、同意の URL の文字列は出ていなかった。

### 気づいたこと
- **MCP プロトコルの Runtime のヘルスチェックは、認証なしの MCP の `ping` を `POST /mcp` に送る。** 2xx を返さないと Runtime が起動しない。最初のデプロイは、中継が 401 を返したため失敗し、スタックがロールバックした。`ping` だけは、利用者を確かめる前に答える形に直した。
- **Gateway の `tools/list` は、ターゲットごとにページを分けて返す**（`nextCursor`）。次のページを読まないと、2つ目のターゲットのツールが見えない。Claude Code は次のページまで読む。
- **DYNAMIC の一覧は遅い。** Claude Code は接続の直後に、`resources/list`・`prompts/list`・`tools/list` を、合わせて10回ほど呼ぶ。Gateway はそのたびに、両方の中継に問い合わせる（新しいセッションごとに Runtime が冷えた状態から起動し、トークンも交換する）。1回あたり 2.5〜8 秒かかり、実行の全体が約60秒になった。
  - エージェントの中で Gateway を呼ぶプロキシ（`packages/agent/src/mcp-proxy.ts`）が、`resources/list`・`resources/templates/list`・`prompts/list` には空の一覧を自分で返す形にした。このエージェントはツールしか使わない。
- Gateway は、ターゲットごとに `initialize` を2回送る（一覧のときと、呼び出しのとき）。
- Claude Code が最初に送る `server/discover` に、Gateway は 400 を返す。Claude Code は無視して進む。

## 23. エージェントから AWS と GitHub までを、1本のトレースにつなぐ（実機、2026-11-30）

### 始めの状態
- `aws/spans` のスパンを出していたのは、2つの Gateway だけだった。エージェントと中継の Runtime は0件。
- ツール用 Gateway のトレースは、MCP の要求ごとに別だった（1本が4〜8スパン）。エージェントが Gateway を呼ぶときに、トレースの文脈を渡していなかった。
- Gateway がターゲットを呼ぶ CLIENT スパンは、すべて `aws.remote.service = UnknownRemoteService` だった。トレースマップでは、呼び先がこの1点に集まって見えた。AWS MCP Server と GitHub は、図に出なかった。

### 入れたもの
- **Runtime 自身のスパン**: 3つの Runtime に、`TRACES` → X-Ray の配信（`CfnDeliverySource`）を付けた。`aws logs describe-configuration-templates --service bedrock-agentcore` に `runtime TRACES XRAY` がある。Runtime ごとに `AgentCore.Runtime.Invoke`（SERVER）が出るようになった。
- **コードのスパン**: ADOT の Node.js 版（`@aws/aws-distro-opentelemetry-node-autoinstrumentation` 0.15.0）を `NODE_OPTIONS=--require .../register` で読み込み、自動の計装（http、undici、AWS SDK）を使う。X-Ray の OTLP エンドポイント（`https://xray.<region>.amazonaws.com/v1/traces`）へ直接送る。
  - `OTEL_EXPORTER_OTLP_TRACES_PROTOCOL=http/protobuf` で送り先が X-Ray のとき、ADOT は SigV4 で署名する送信器（`OTLPAwsSpanExporter`）に切り替わる（ADOT のコードで確かめた）。
  - ロールに `xray:GetSamplingRules`・`GetSamplingTargets`・`GetSamplingStatisticSummaries` を足した（`AWSXrayWriteOnlyAccess` と同じ）。
  - ESM のコード（`"type": "module"`）でも、http と undici の自動の計装は効いた。
  - 中継は、依存パッケージを束ねずに `node_modules` に入れる形にした。束ねた AWS SDK には、自動の計装が効かない。
- **コードで足したのは2つだけ**（`packages/*/src/tracing.ts`）。
  - 文脈の受け渡し: エージェントの中のプロキシは、Claude Code からの要求を受けて Gateway を呼ぶ。この fetch を、実行（`invoke_agent`）の文脈を有効にして呼ぶ。fetch の自動の計装が、その子の CLIENT スパンを作り、文脈をヘッダーに入れる。Claude Code は MCP の要求に文脈を付けないが、ここで結べる。
  - 意味を載せる内側のスパン: エージェントの `invoke_agent`、MCP のメソッド名とツール名（`mcp tools/call`、`mcp.tool.name`）。
- **伏せる属性**（`AWS_REDACT_SPAN_ATTRIBUTES`、値を `REDACTED` に置き換える）: AWS SDK の計装が記録する `aws.auth.account.access_key`（一時認証情報のアクセスキー ID）と、`url.query`・`url.full`・`http.url`。
- **サンプリング**: 入口の BFF は `always_on`（すべて記録する）。その先（エージェント、中継）は `parentbased_traceidratio`（比率0）で、呼び出し元から続くトレースだけを記録する。
  - 入れる前は、Runtime のヘルスチェック（`ping`）と、プロキシへのローカルの要求が、親のない1スパンのトレースとして数分で約200本できた。入れた後は、実行2回に対してトレースが2本になった。
  - BFF を「親に従う」（`parentbased_always_on`）にすると、1件も記録されなかった。Lambda（Web Functions）は、関数のトレースが無効でも、`X-Amzn-Trace-Id`（`Sampled=0`）を付けて要求を渡すと見られる（推定）。
- **X-Ray のグループは作らない**: 入口を通るトレースだけで描くグループ（gekko_13 の `service("entry")` と同じ形）を一度作った。サンプリングを入れた後は、入口を通らないトレースがほとんど記録されないので、グループで絞っても図が変わらなかった。そのため消した。
- **BFF（Lambda Web Functions）**: BFF にも ADOT を入れ、入口にした。WebFunction にはレイヤーの設定がないので、依存パッケージを束ねずに `node_modules` に入れ、`NODE_OPTIONS` で読み込む。
  - **ESM の `import` だけで読み込んだ `http` には、自動の計装が当たらない**。ADOT は CommonJS の `require` に割り込んで計装する。BFF では `http` を `require` で読むパッケージがなく、受け取った要求のスパンができなかった（ADOT の詳しいログで、`https` だけに当たっていた）。BFF のコードで `http` を `createRequire` で読み込む形にした。エージェントで効いたのは、依存パッケージが `http` を `require` していたためと見られる。
  - esbuild のバナー（`createRequire` を宣言する行）と重なって、一度 BFF が起動しなくなった（`Identifier 'createRequire' has already been declared`、502）。依存パッケージを束ねないので、バナーを外した。

### 結果
- ブラウザからの1回の実行（AWS と GitHub のツールを各1回）が、BFF を入口にした1本のトレース（127スパン）になった。同意が要る実行（other、-32042）も1本になった（ベンチから）。
- サービスグラフ（`aws xray get-service-graph`）でつながった経路:
  - `gekko-bff` → エージェント用 Gateway、`gekko-agent`、DynamoDB、SSM、Cognito
  - `gekko-agent` → ツール用 Gateway
  - ツール用 Gateway → `gekko-connector-aws`、`gekko-connector-github`
  - `gekko-connector-aws` → `STS`、`aws-mcp.us-east-1.api.aws:443`
  - `gekko-connector-github` → `BedrockAgentCore`、`api.githubcopilot.com:443`、`api.github.com:443`
- 呼び先の名前は、自動の計装が付けるホスト名になる。
- スパンに、トークン、JWT、Cookie、同意の URL、アクセスキー ID の文字列はなかった（`aws/spans` を検索）。

### 途中で試して、やめた形
- はじめは自動の計装を切り、境界と外への呼び出しのスパンをすべてコードで作った。呼び先に読みやすい名前（`AWS MCP Server` など）を付けられる。ただし、呼び出しを足すたびに包む必要がある。
- 自動の計装を切った理由は、次の3つだった。上のサンプリングと、伏せる属性と、グループで、それぞれ解決できた。
  - プロキシへのローカルの要求ごとに、親のないトレースができる。
  - fetch の自動の CLIENT スパンが、手のスパンと重なる。
  - AWS SDK の計装が、アクセスキー ID を記録する。

### エージェント用 Gateway は、トレースのヘッダーをそのまま通す
- 親のスパン ID を自分で決めたヘッダー（`X-Amzn-Trace-Id`、`traceparent`）を付けて、エージェントを、直接と、エージェント用 Gateway 経由で呼んだ（本文は空。エージェントは 400 を返す）。

| 呼び方 | エージェントの Runtime のスパン（`AgentCore.Runtime.Invoke`）の親 |
|---|---|
| 直接 | 送った親 |
| エージェント用 Gateway 経由 | 送った親。Gateway の `InvokeHttp` も、送った親の子になる |

- エージェント用 Gateway（HTTP ターゲット）は、受け取ったトレースのヘッダーを書き換えずに Runtime へ渡す。自分の `TargetInvocation` を親に差し替えない。そのため、Gateway と Runtime は、呼び出し元の下で兄弟になり、Gateway → Runtime の線はできない。
- これまで Runtime のスパンに親がなかったのは、BFF とベンチがトレースのヘッダーを送っていなかったため。Gateway が付けたトレース ID だけが、親なしで届いていた。
- BFF を入口にした後は、Gateway の `InvokeHttp` と Runtime の `AgentCore.Runtime.Invoke` が、どちらも BFF の CLIENT スパンの子になった。トレースマップでは、BFF から両方へ線が出る。
- ツール用 Gateway（MCP ターゲット）は、自分のスパンを親にして中継の Runtime を呼ぶ。中継の Runtime のスパンの親は、Gateway の SERVER スパン（`InvokeTool`、`ListTools`）になる。

### 残ったこと
- Gateway がターゲットを呼ぶ CLIENT スパンの `UnknownRemoteService` は、Gateway が付ける属性なので変わらない。サービスグラフには、正しい呼び先への線と並んで残る。
- ツール用 Gateway は、トレースマップで2つの点になる。Gateway 自身の点と、fetch の自動の計装がホスト名で付けた呼び先の点。
- エージェントが接続のたびに送る `server/discover`（400）と `GET`（405）が、エラーの印として図に出る。Claude Code は無視して進むので、実害はない。

### `UnknownRemoteService` を図から消す方法は、なかった（2026-12-01）
- 結論: `UnknownRemoteService` の点は、正しい呼び先への線と並んで残るものとして受け入れる。直すには、Gateway がターゲットを呼ぶスパンに呼び先を正しく付けるよう、AWS に要望を出すことになる。
- **フィルタ式で除く**: X-Ray のフィルタ式（グループの条件と同じもの）は、点ではなく、トレースを丸ごと選ぶ。直近50分のトレースで比べた（`aws xray get-trace-summaries`）。

| 条件 | トレースの本数 |
|---|---|
| 条件なし | 647 |
| `service("gekko-bff")` | 16 |
| `service("gekko-bff") AND !service("UnknownRemoteService")` | 15 |

  - 減った1本は、エージェントを実行したトレースだった。エージェントを実行するトレースには、Gateway のスパンの `UnknownRemoteService` が必ず含まれるので、除くと見たいトレースが消える。
- **Gateway のトレースの配信を止める**: 点は消えるが、Gateway の点と、ユーザー（`jwt.sub`）やレート制限の判定の記録も消える。中継の Runtime のスパンは Gateway のスパンを親にしているので、親がなくなって図が崩れる。
- **属性を書き換える**: Gateway のスパンは AWS が X-Ray へ直接送る。ADOT の伏せる設定も、こちらのコードも、途中に入れない。
- **コレクターに向ける**: 向けられるのは、自分たちのコード（BFF、エージェント、中継）のスパンだけ。AgentCore 自身のスパン（Gateway、Runtime）の配信先は X-Ray だけで（`aws logs describe-configuration-templates --service bedrock-agentcore` の `gateway TRACES XRAY`、`runtime TRACES XRAY`）、コレクターを通らない。
  - コレクターで得られるのは、自分たちのスパンの見た目の調整（ツール用 Gateway のホスト名の点の名前を変えるなど）だけ。
  - Runtime と Web Functions には、横に並べて動かす入れ物（サイドカー）がない。そのため、コレクターを別に常時動かす（ECS か EC2）費用と経路が増える。採らない。
- CloudWatch の画面に、特定の点を隠す表示の機能があるかは確かめていない。

## 24. OAuth の連携パターンをそろえる: 2LO の稼働状況と、OBO をそのまま使うアクティビティ（実機、2026-12-01）

### 理由
- AgentCore Identity の OAuth の取り方のうち、3LO（GitHub、20節）と、OBO を IAM に変える形（AWS MCP、22節）は確かめていた。2LO（`client_credentials`）と、OBO のトークンを上流がそのまま使う形は、まだなかった。
- 題材を「このサイト」にそろえ、ツール用 Gateway の先に疑似のサービスを2つ足した。
- 疑似のサービスは、上流の MCP サーバーそのもので、要求をどこにも転送しない。Gateway が、取ったトークンを付けて直接呼ぶ。中継（AWS、GitHub）が要るのは、Gateway にない処理（IAM の認証情報への変換、アカウントの照合）があるつなぎ先だけ。
- 疑似のサービスは、中継と同じ仕組み（`packages/connectors` の共通部分、Runtime の MCP サーバー）で作った。Runtime の名前（`gekko_connector_status`、`gekko_connector_activity`）は、その名残。

| 題材 | トークンの取り方 | 上流に届く身元 | 権限の持ち主 |
|---|---|---|---|
| サイトの稼働状況（新規） | `client_credentials`（2LO） | アプリ（`status-reader`）だけ | アプリ（サービスのロール） |
| 本人のアクティビティ（新規） | トークン交換（OBO） | ユーザー + エージェント | サービスのロール。本人の分に絞るのはコード |
| ソースコード（GitHub、変更なし） | 認可コード（3LO） | GitHub での本人 | ユーザー（GitHub の権限） |
| リソース情報（AWS MCP、変更なし） | トークン交換 → `AssumeRoleWithWebIdentity` | ユーザー + エージェント | アプリ（共有のロール） |

- 題材の候補として、ヘルプも考えた。画面や仕様を変えるたびに本文を直す必要があるので、やめた。稼働状況は CloudWatch のメトリクスからその場で作るので、保守するデータがない。

### 構成
```
エージェント ─利用者の JWT─▶ gekko-tools（MCP）─M2M（client_credentials、Identity が取る）─▶ gekko_connector_status（Runtime、MCP）
                                        └─トークン交換（aud = activity）────────────▶ gekko_connector_activity（Runtime、MCP）
```
- **稼働状況（2LO）:**
  - Cognito に、リソースサーバー `https://status.gekko.internal`（スコープ `read`）と、M2M のクライアント `status-reader` を足した。OBO の actor の `agent-actor` とは分けた。
  - Identity の provider `cognito-status-m2m` は、Custom OAuth2、discovery は Cognito を直接指定、`CLIENT_SECRET_BASIC`（`scripts/create-status-provider.mjs`）。secret は Identity に預けた。B5 の方針（Identity は Cognito の secret を持たない）とは違う。素の2LO を確かめるためで、Identity が Secrets Manager にシークレットを1つ持つ。
  - Gateway のターゲット `status`: `OAUTH`、`grantType: CLIENT_CREDENTIALS`、スコープ `https://status.gekko.internal/read`。
  - サービスの Runtime の受け付け: `allowedClients: [status-reader]`、`allowedScopes: [https://status.gekko.internal/read]`。
  - ツール `site_status`: Gateway・Runtime（`AWS/Bedrock-AgentCore`）、Web Functions（`AWS/Lambda/Web`）、B5 の変換役（`AWS/Lambda`）の呼び出し数・エラー・絞り込みを集計する。サービスのロールは `cloudwatch:ListMetrics` と `GetMetricData` だけ。
- **アクティビティ（OBO）:**
  - Cognito に、宛先のリソースサーバー `https://activity.gekko.internal` を足した。Gateway のターゲット `activity` は、AWS・GitHub と同じトークン交換。サービスの受け付けは `allowedAudience`。
  - ツール `my_activity({ hours })`: 誰の分かは、検証済みのトークンの `sub` だけで決める。ユーザーを指定する引数はない。`sub` は UUID の形を確かめてからクエリに入れる。
  - データの元は2つ。どちらも、サービスのロールでは全員の分を読める。
    - Runtime のログ（Logs Insights、`sub` で絞る。MCP の手続きの行は除く）
    - CloudTrail のイベントの履歴（`LookupEvents`、証跡は作らない）。読み方は「気づいたこと」に書く。
- 中継の共通部分（`packages/connectors/src/core.ts`）に、上流を持たずに自分でツールに答える形（`local`）を足し、疑似のサービスに使った。workload access token は、Identity から外のトークンを取る中継（GitHub）だけで必須にした。
- 2LO のターゲットは、provider がないと作れない。そのため、デプロイを2回に分けた（1回目でクライアント、スクリプトで provider、2回目で `-c statusProvider=true` を付けてターゲット）。

### 確かめた結果
- **2LO:**
  - me と other のどちらから呼んでも、同じ稼働状況が返った（1回 4〜6 秒）。
  - サービスに届いたトークンは、`sub` = `client_id` = `status-reader`、`scope` = `https://status.gekko.internal/read`、`token_use` = `access`。`aud` はなかった。ユーザーの情報は入っていない。
  - ユーザーとの結びつきは、Gateway の受け付け（`jwt.sub`）までで切れる。そのため、アクティビティのレポートに、稼働状況を使った記録は出ない。
- **OBO（そのまま使う）:**
  - me のレポートには me の記録だけ、other のレポートには other の記録だけが返った（1回 7〜11 秒）。
  - me が AWS MCP で Lambda の関数を一覧したあと、me のレポートの CloudTrail の欄に、その呼び出しが出た。
    - ap-northeast-1: `ListFunctions20150331`、`Decrypt`
    - us-east-1: `CallReadWriteTool`（`aws-mcp.amazonaws.com`）
    - other のレポートの欄には出なかった。
  - エージェントに「other の操作の記録を見せて」と頼むと、エージェントは「このツールでは他のユーザーの記録は取れない（引数がない）」と答え、ツールを呼ばなかった。
- **Runtime を直接呼ぶ否定の試験:**

| 試したこと | 結果 |
|---|---|
| ユーザーのトークンで、稼働状況のサービスを呼ぶ | 401（`client_id` が合わない） |
| `status-reader` の M2M のトークンで、アクティビティのサービスを呼ぶ | 401（`aud` が合わない） |
| 交換前のユーザーのトークンで、アクティビティのサービスを呼ぶ | 401（`aud` が合わない） |
| `status-reader` の M2M のトークンで、稼働状況のサービスを呼ぶ | 200 |

- **1本のトレース:** 稼働状況・アクティビティ・GitHub を1回の頼みで使った実行を、`aws/spans` で見た。エージェント用 Gateway、エージェント、ツール用 Gateway、2つの中継、2つの疑似のサービスのスパンが、同じトレース ID に入った。
- **漏れ:** Runtime と BFF のログ（直近6時間）に、JWT、`ghu_`、`sk-ant-` の文字列はなかった。

### 気づいたこと
- **Identity は、2LO のトークンをユーザーをまたいで使い回す。** me の呼び出し（13:01）と other の呼び出し（13:02）に、同じトークン（同じ `jti`）が届いた。15分後も同じトークンだった。途中で一度だけ別のトークンが届き、その後また元のトークンに戻った。キャッシュが複数あると見られる（推定）。2LO はユーザーを区別しないので、使い回しは性質と合う。
- **Cognito の M2M のトークンには `aud` がない。** 2LO のサービスの Runtime は `allowedAudience` では受け付けられないので、`allowedClients` と `allowedScopes` で絞った。
- **AWS MCP Server が API を呼ぶときのアクセスキーは、ロールセッションのものと違う。** CloudTrail のイベントの `userIdentity` は、ロール（`gekko-binding-b5`）とセッション名と `sourceIdentity` が同じで、`invokedBy` が `aws-mcp.amazonaws.com`、アクセスキーは別のものだった。アクセスキーでは本人の呼び出しを引けない。
- **CloudTrail の本人の分は、ロールセッションの名前で引く。** `LookupEvents` は `sourceIdentity` で絞り込めない。期間で読んでコードで絞る形では、500件を読んだところで上限に達し、本人の分が見つからなかった。次の2段に変えた。
  1. 期間内の `AssumeRoleWithWebIdentity` のうち、`responseElements.sourceIdentity` = `sub` のものから、ロールセッションの名前（`aws-mcp-<セッション ID>`）を集める。
  2. その名前を `Username` にして、リージョンごとに引く。念のため、`sessionContext.sourceIdentity` = `sub` も確かめる。
- **Web Functions のメトリクスは、別の名前空間にある。** `AWS/Lambda/Web` に、`ExecutedRequests` と `HTTPResponseStatusClass5XX`・`4XX` が出る（次元は `FunctionName` と `EndpointName`）。`AWS/Lambda` の `Invocations` には出ない。
- **AWS MCP Server のツールの名前は、接頭辞が重なる。** 上流のツール名がすでに `aws___` で始まるので、Gateway では `aws___aws___run_script` になる。
- **新しい Runtime のセッションでは、最初の頼みでツールの読み込みが間に合わないことがある。** 1回、エージェントが「MCP サーバーが接続中で、ツールが読み込まれていない」と答えた。同じ頼みを送り直すと動いた。
- 疑似のサービスの Runtime のロググループは、保存期間が無期限で作られた。手で7日にした。

## 25. ツールの定義を Gateway に持たせ、一覧を速くする（実機、2026-12-01〜02）

### 理由
- ブラウザで「このサイトの直近1時間の稼働状況を教えて」と頼むと、エージェントはツールを使わずに「対象のサイトの URL を教えて」と答えた。最初の応答まで約40秒、画面には何も出なかった。
- 原因は2つあった。
  - ツール用 Gateway の `tools/list` が、合わせて約33秒かかった。ページはターゲットごとに4つで、1ページ5〜13秒。`listingMode: DYNAMIC` では、Gateway が一覧のたびに、すべてのターゲットに問い合わせる（ターゲットごとに Runtime の起動とトークンの取得が入る）。24節でつなぎ先を2つから4つに増やしたので、遅くなった。Claude Code は一覧を待たずに答え始めるので、ツールが空のまま（`tools: []`）答えた。
  - エージェントに、システムプロンプトを渡していなかった。「このサイト」が何かを知らなかった。

### 変えたこと
- **システムプロンプト**（`packages/agent/src/server.ts` の `SYSTEM_PROMPT`）に、次のことを書いた。
  - このサイトのアシスタントで、「このサイト」は gekko agent 自身を指す。
  - つなぎ先ごとの性質（誰の権限で読むか）。
  - どのつなぎ先も、読み取りだけ。
- **ツールの定義を Gateway に直接渡す**（`listingMode: DEFAULT` と `mcpToolSchema` のインライン）。Gateway は持っている定義で `tools/list` に答え、つなぎ先に問い合わせない。
  - サーバーから一覧を取る同期は、使わなかった。ユーザーのトークンがない同期では、Gateway は M2M のトークンで一覧を取りに行く（AWS のドキュメント）。中継とサービスの Runtime は、交換後のトークン（`aud` 付き）しか受け付けない。M2M を通すには受け付けを広げる必要があり、AWS の中継は M2M ではロールを引き受けられないので、どちらにしても写しが要る。
  - 定義の作り方（`infra/lib/tool-schemas.ts`）:
    - 自分たちのサービス（status、activity）: 定義を JSON（`packages/connectors/src/tools/*.json`）に移し、サービスのコードと CDK の両方が読む。
    - 外のサーバー（aws、github）: 上流の一覧の写し（`packages/connectors/src/<名前>-tools.json`、`scripts/snapshot-tools.mjs` で作る）に、このサイト向けの上書き（`overrides.json`）を当てる。上書きは、説明の前置き（`prepend`）、差し替え（`description`）、任意の引数を見せないこと（`hideProperties`）だけ。上書きの対象が写しにないときは、`cdk synth` を止める。
    - AWS の中継の許可リストも、写しの名前から読むようにした。見せるツールと許可するツールの元が1つになった。
  - `inlinePayload` の形は、ドキュメントに書かれていなかった。一時のターゲットを API で作って確かめた（確かめたあと消した）。ツールの配列だけでは「`tools` の配列を持つオブジェクトでなければならない」で失敗し、`{"tools":[...]}` で通った。
- **セマンティック検索**（ツール用 Gateway の `searchType: SEMANTIC`）を有効にした。Gateway が `x_amz_bedrock_agentcore_search` のツールを足す。`DYNAMIC` のターゲットとは両立しない。
- **思考を要約で受け取る設定**（`thinking: { type: 'adaptive', display: 'summarized' }`）を足した。
- **画面**（`packages/web/client/app.js`）: 実行中は、経過の秒数と段階（準備している、考えている、ツールを使っている、書いている）を出す。思考は薄い字の欄に、ツールは引数の先頭80文字とあわせて、届いた順に並べる。

### セマンティック検索は、ターゲットがある Gateway には有効にできなかった
- 既存のツール用 Gateway（`gekko-tools`）に `searchType: SEMANTIC` を足してデプロイすると、「1つ以上のターゲットがある Gateway の検索の種類は、SEMANTIC に変えられない」で失敗した。
- CloudFormation の巻き戻しも失敗した（`UPDATE_ROLLBACK_FAILED`）。中継の Runtime が更新の途中で、元に戻す更新が 409（更新中）で衝突したため。Runtime が `READY` になるのを待って、`continue-update-rollback` で巻き戻しを終えた。
- 検索を有効にした Gateway を、新しい名前（`gekko-tools-v2`）で作り直した。CloudFormation が新しいものを作ってから古いものを消した。ターゲット、レート制限、ログとトレースの配信も作り直しになった。エージェントは、Gateway の URL を CDK から環境変数で受け取るので、そのまま追従した。

### 結果
- **一覧の速さ:** ツール用 Gateway の `tools/list` は、約33秒（4ページ）から 0.29秒（2ページ）になった。33件（検索のツール1、activity 1、aws 7、github 23、status 1）が出て、説明は上書きのものだった。
- **Gateway の守り:** ツール用 Gateway を直接呼んで確かめた。

| 試したこと | 結果 | 中継・サービスに届いたか |
|---|---|---|
| 定義にないツール（`aws___aws___get_presigned_url`） | `-32602 Unknown tool`（106ミリ秒） | 届かない |
| 定義にない引数（`site_status` に `extra`） | `ValidationException`（`additionalProperties`） | 届かない |
| 型の違う引数（`minutes` に文字列） | `ValidationException`（型の違い） | 届かない |
| 正しい呼び出し | 稼働状況が返った | 届いた |

  - 届いたかは、中継とサービスの記録（直近15分の `tools/call`）で見分けた。届いたのは、正しい呼び出しの1件だけだった。
  - 定義を Gateway に持たせると、Gateway が「見せたツールだけを呼ばせる許可リスト」と「引数のスキーマの検査」になる。`DYNAMIC` では、一覧にない名前もそのまま中継に転送していた（24節の確かめで、中継が許可リストで断った）。
- **セマンティック検索:** 「サイトの稼働状況や障害を調べたい」で、`status___site_status` が当たった（0.45秒）。
- **エージェント全体:** 新しい会話の最初の頼みで、稼働状況のツールが使われた。ブラウザでも同じ結果で、全体は18.5秒だった。

### 本文がまとめて届く件（調べた結果）
- ツールを使った頼みでは、ツールの結果のあと数秒は本文が出ず、その後に一度に出た。ツールを使わない頼みでは、本文が少しずつ流れた。
- エージェントに、一時的に記録の処理を足した。Claude Code（Agent SDK の子プロセス）の標準出力に届くメッセージの、種類と時刻だけを記録した。中身は記録しておらず、調べたあと外した。

| 頼み | 最後の応答の始まり（`message_start`） | 本文の差分 |
|---|---|---|
| ツールあり（稼働状況） | ツールの結果を渡してから 3.7秒後 | 74個が 22ミリ秒の間に出た |
| ツールなし（説明を書く） | 頼みを送ってから 1.7秒後 | 112個が 3.7秒かけて流れた |

- 結論: 本文をまとめているのは、Claude Code が Anthropic の API から応答を受け取る段階だった。エージェント、アダプター、Runtime、Gateway、BFF、画面は、どれも差分をためていない（ツールなしの頼みで、経路全体のストリーミングが動いた）。
- まとまるのは、ツールの結果のあとの応答だけだった。思考のブロックは、どちらの頼みでも来なかった。思考の設定を変える前（12-01 の実行）にも、同じまとまり方が起きていた。なぜ API がこの応答だけを一度に返すのかは、分からない。
- こちらでできる対策は、待つ間の表示だけ。画面は、その間「考えています… N秒」を出す。

### 気づいたこと
- 写しは、つなぎ先のツールが変わったら作り直す必要がある。写しを作るときは、ターゲットを一時的に `DYNAMIC` に戻すか、上流を直接呼ぶ必要がある（`DEFAULT` では、Gateway が写しそのものを返すため）。
- 思考の要約のイベントは、2回の確かめのどちらでも届かなかった。簡単な頼みなので、モデルが思考しなかった可能性がある（推定）。

## 26. デモの画面で、裏側の動きと思考を見せる（実機、2026-12-02）

### 理由
- デモの画面は、本文、ツール名、引数の先頭80文字、結果の文字数しか出していなかった。頼みがどの Gateway を通り、つなぎ先がどの認証のしかたで呼ばれ、どこで何秒かかったかが、見る人に分からなかった。
- 25節で思考の要約を受け取る設定を入れたが、画面に思考が出なかった。

### 思考が出なかったのは、モデルが考えていなかったから
- 設定の経路は正しかった。アダプター（`@ag-ui/claude-agent-sdk` 0.0.9）は `thinking` を Agent SDK にそのまま渡し、Agent SDK は Claude Code に `--thinking=adaptive --thinking-display summarized` を付ける。
- Runtime のログ（`event: run` の `counts`）を、11-30 から 12-02 までの25回分見た。
  - 設定を入れる前: 思考のブロック（`REASONING_START`）は6回届いた。中身の差分（`REASONING_MESSAGE_CONTENT`）は0件だった。既定では要約の文が付かず、暗号化された値（署名）だけが届く。
  - 設定を入れた後の6回: 思考のブロック自体が届かなかった。
- 手元で Agent SDK を直接動かし、考える量（`effort`）ごとに比べた。モデルは手元の既定（`claude-opus-5-5`）で、頼みは同じ1つ。

| effort | 思考の文が届いた回数 | 文の長さ |
|---|---|---|
| 指定なし | 0 / 2 | – |
| `high` | 3 / 4 | 107〜318 文字 |
| `xhigh` | 3 / 3 | 218〜402 文字 |
| `max` | 3 / 3 | 795〜1,675 文字 |

- 結論: `adaptive` では、既定の考える量だとモデルがほとんど考えない。`display: 'summarized'` は効いている。エージェントに `effort: 'xhigh'` を足した（環境変数 `CLAUDE_EFFORT` で変えられる）。`max` は文が長いぶん応答が遅れるので、デモには `xhigh` を採った。
- Runtime（モデルは `claude-sonnet-5-5`）でも、`xhigh` で思考の文が届いた（2回の頼みで 245 文字、207 文字）。
- 思考の要約は英語で届いた。システムプロンプトに「考えるときも日本語で」と足しても、2回とも英語のままだった。要約は本文とは別に作られていて、言語を指示では変えられないと見ている（推定）。

### 画面に出す情報と、その出どころ
出すものは、すべて AG-UI のイベントから作る。画面は、左に会話、右に「舞台裏」を置く。

| 出すもの | 出どころ |
|---|---|
| 本文（Markdown）、思考の要約、ツールの引数と結果の全文 | アダプターの標準のイベント |
| モデル、Claude Code の版、MCP サーバーの接続状態 | アダプターの CUSTOM `system:init`（エージェントで項目を絞る） |
| Claude への要求の始まり、思考のトークン数の見込み | アダプターの CUSTOM `system:status`、`system:thinking_tokens` |
| ターン数、トークンの使用量、API の時間、参考の費用 | アダプターの `RUN_FINISHED` の `result` |
| セッションが新しいか、準備の時間、トレース ID | エージェントが足した CUSTOM `gekko.run_info` |
| ツール用 Gateway への要求1件ごとの状態コードと時間 | エージェントが足した CUSTOM `gekko.mcp` |

- 舞台裏には、構成図、実行の要約、イベントの時系列、つなぎ先ごとの認証のしかた（24節の表）を出す。構成図は、イベントが届くと該当の箱と矢印を光らせる。ツールのカードには、認証のしかたの印（2LO、OBO、OBO→IAM、3LO）を付ける。
- トレース ID は、エージェントの実行のスパンから、X-Ray の形（`1-xxxxxxxx-…`）に直して送る。BFF が入口なので、BFF から Gateway、つなぎ先までが同じトレースに入る（23節）。画面には、CloudWatch のトレースの画面へのリンクを出す。
- AG-UI では `RUN_STARTED` が最初のイベントでなければならない。エージェントが足すイベントは、`RUN_STARTED` を送るまでためておく。
- `system:init` の元の中身には、作業ディレクトリが入りうる。MCP の接続先（ローカルの中継の URL。推測されにくい値を含む）も入りうる。エージェントで、モデル、版、ツールの数、MCP サーバーの名前と状態だけに絞ってから送る。
- 回答の Markdown は `marked` で HTML にし、`DOMPurify` で無害化してから表示する。
- 画面は PC の横長の画面に合わせ、3段（左に操作パネル、中央に対話、右に計器）にした。本文と思考は、タイプライターのように1文字ずつ出す。届いた文字はまとめて届くので、ためた量に応じて打つ速さを変える。前の欄を打ち終えてから、次の欄を打つ。
- 思考とツールのカードは、開いた状態で出す。次のカードか本文が始まり、そのカードを打ち終えて2秒あまり経ってから畳む。利用者が開閉したカードは触らない。
- フォントは、CSP（`default-src 'self'`）のため、BFF から自前で配信する（`/fonts/...`）。
- デモのユーザーを入れ替えた。`me` と `other` を消し、`chikage.sanjo`（三条 千景）と `minato.wakasa`（若狭 湊）を作った。照合用のメールアドレスは、消す前の2人から写した。表示名は Cognito の `name` に入れ、BFF が ID トークン（スコープ `profile`）から読んで画面のヘッダーに出す。スクリプトとベンチの既定のユーザーも `chikage.sanjo` にした。
  - GitHub の接続（3LO）は、Identity がユーザーごとに持つ。新しいユーザーでは、もう一度同意が要る。
  - アクティビティ（OBO）は `sub` で絞るので、新しいユーザーの記録は空から始まる。
- 新しいユーザーで GitHub につなぐと、同意の完了が `AccessDeniedException: Invalid or expired session` で断られた。同意の URL を作ってから12秒後で、期限切れではない。
  - 原因: 22節で、中継が受け取るトークンを、Gateway のトークン交換で作ったもの（クライアントは `agent-actor`）に変えた。BFF は、Web のクライアント（`web-bff`）のトークンで完了を呼んでいた。Identity は、同意を始めたトークンと同じクライアントのトークンでしか完了させない（20節）。22節以降、同意を新しく始めて完了する流れは通していなかった。`me` は、22節より前に接続済みだった。
  - 直し方: BFF が完了の前に、Identity と同じ形でトークンを交換する。`agent-actor` で `client_credentials`（スコープ `agent/act`）のトークンを取り、`actor_token` に付ける。宛先（`resource`）は GitHub の中継。`actor_token` を付けないと、Cognito は `invalid_grant` で断った。BFF は、`agent-actor` の secret を `DescribeUserPoolClient` で読む（権限はもとからあった）。

### 確かめた結果
- エージェント用 Gateway を直接呼んで、イベントを確かめた（3回）。
  - 足したイベントは、どれも `RUN_STARTED` のあとに届いた。
  - 同じスレッドの2回目の頼みでは、`gekko.run_info` の `fresh` が false になった。
  - `gekko.mcp` の `tools/call:<ツール>` は、ツールのカード（`TOOL_CALL_START` のツール名）と対応が取れた。
- 受け取ったイベントの全文に、JWT（`eyJ`）、`sk-ant-`、`ghu_`、ローカルの中継の URL（`127.0.0.1`）は含まれなかった。
- 画面の見た目は、手元にブラウザがないので、デプロイ後にブラウザで確かめる。

### 気づいたこと
- アダプターは、`system:thinking_tokens` を1回の思考で数十件送る。画面の時系列では、続けて届いた同じ名前のイベントを1行にまとめた。
- MCP の接続の始めに、Claude Code は `server/discover`（400）と `GET`（405）を送る。どちらも、Claude Code が対応の有無を探るための要求で、失敗しても接続は続く（推定）。画面にはそのまま出す。
- 思考の要約も、ツールの結果のあとの本文と同じく、まとめて届いた（25節）。思考のトークン数の見込みと要約の文が、同じ時刻（10ミリ秒以内）に届いた。

### トークンの流れは設計から描き、中身は本人のレポートで見せる
画面には「どの種類のトークンが、誰の依頼で発行され、誰が誰へ渡すか」を出す。実際のトークンは画面へ流さない。中身は、アクティビティ（OBO）のレポートで本人の分だけを見せる。

- 応答に付加情報としてトークンの要約を載せる案は、採らなかった。モデルに見えない経路でデータを足すと、利用者から見て何が流れているか分からなくなるからだ。
- 画面は、イベント（実行の始まり、`gekko.run_info` の `fresh`、ツールの呼び出し、`gekko.connect_required`）をきっかけに、24節の構成で決まる流れを描く。パネルに「設計にもとづく表示」と書き、キャッシュで省かれうる手順にはその旨を添える。
  - 構成図に、交換の取り次ぎ（Identity と Cognito の間の Lambda、22節の B5）、STS、AWS MCP Server、GitHub を足した。画面では「B5」の呼び名を使わない。
  - トークンの札（AT、WAT、KEY、M2M、OBO、STS、GH）が、発行元から使う先へ動く。右下のパネルの TOKENS のタブには、種類、発行元、依頼した者、渡す道、持ち主を並べる。
- エージェントと各中継は、受け取ったトークンの要約を記録に残す（エージェントは `event: run`、中継は `tools/call` ごと）。残すのは `token_use`、`client_id`、`aud`、`scope`、`act` のクライアント、`iat`、`exp`、`jti` の先頭8文字で、値と署名は残さない。AWS の中継は、ロールセッションの有効期限も残す。
- レポートに「あなたの身元で届いたトークン」の節を足した。同じトークン（受け取った所と `jti` が同じ）は1行にまとめ、30行までにする。クライアント ID は、CDK が渡す対応表（`CLIENT_NAMES`）で名前に直す。名前を引くための Cognito の権限は足していない。

### トークンの記録を確かめた結果
三条 千景で、稼働状況、AWS、GitHub、アクティビティの順に頼み、レポートを読んだ。

| 受け取った所 | クライアント | 宛先（aud） | エージェントの印（act） |
|---|---|---|---|
| エージェント | `web-bff`（画面から）、`user-cli`（スクリプトから） | – | – |
| aws の中継 | `agent-actor` | `aws-role` | `agent-actor` |
| github の中継 | `agent-actor` | `github-connector` | `agent-actor` |
| activity | `agent-actor` | `activity` | `agent-actor` |

- 交換後のトークンは、つなぎ先ごとに宛先が違い、どれもエージェントの印を持っていた。STS の一時認証情報（有効期限は約15分）は、1時間に3個作られていた。頼みごとに新しい会話（Runtime のセッション）で呼んだため、中継のキャッシュが効かなかったと見ている（推定）。
- 稼働状況（2LO）のトークンは、レポートに出なかった。利用者の身元を持たないためで、レポートにもそう書く。
- 若狭 湊のレポートには、三条 千景の記録は1件も出なかった。
- Runtime のログ（直近3時間、5つのロググループ）に、JWT（`eyJ`）、`ghu_`、`gho_`、`sk-ant-`、AWS の一時認証情報（`ASIA`）は0件だった。
- 変更前の形式の記録（`token_use` を持たない）は、項目が揃わず、残りの有効期限が計算できなかった。この記録は表から外した。

### GitHub の同意は、始めたトークンそのものでないと完了できない
同意の完了は、同意を始めたときのトークンと同じ値のトークンでしか通らない。中継が始めた同意を BFF で完了する作りは成り立たないので、接続を会話の外（左のパネル）に移した。

- 上の直し方（BFF が中継と同じ形で交換してから完了する）でも、同じエラーで断られた。同意を始めたトークンと完了のトークンは、クライアント（`agent-actor`）も宛先も同じだった。
- 試験用の workload identity で確かめた（試験のあと消した）。
  - トークン A で同意を始め、利用者が GitHub で同意した。
  - 中身（`sub`、クライアント、宛先）が同じで値の違うトークン B では、完了は `Invalid or expired session` で断られた。A では完了できた。
  - 完了のあと、保管庫の GitHub のトークンは B でも引けた。保管庫は利用者（`sub`）ごとで、トークンの値には依存しない。
  - 同意を済ませる前の完了は、どのトークンでも同じエラーになる。そのため、利用者の同意なしでは切り分けられなかった。
- エージェントが GitHub のツールを同時に2つ呼ぶと、中継は同意のセッションを2つ作っていた。これも疑ったが、ツールの呼び出しが1回のときも完了は断られたので、原因ではなかった。
- 新しい接続のしかた:
  - 左のパネルの「接続」で、BFF が利用者のアクセストークン（`web-bff`）で同意を始める。使ったトークンと session URI をセッションに控え（10分）、戻り先では session URI の一致を確かめてから、控えたトークンで完了する。
  - 保管庫は workload identity ごとに分かれる。そのため、サービスにひも付かない workload identity（`gekko-github-connect`）を CDK で作り、BFF と中継で共有する。中継は、受け取ったトークン（交換後のもの）でこの workload の workload access token を取り、保管庫を読むだけにした。
  - 中継は同意の URL を返さない。未接続なら、左のパネルから接続するよう、ツールのエラーで案内する。照合に通らないときは、保管庫のトークンを消して、同じように案内する。
  - 「切断」は、`forceAuthentication: true` で呼んで保管庫のトークンを消す（20節）。中継は照合済みのトークンを60秒覚えているので、切断のあと最大60秒は使われうる。

# 入口は AgentCore Gateway を通し、推論と AWS のツールは直接つなぐ

AgentCore の上で、Claude Agent SDK のエージェントを Web アプリから使う構成を、実機で組んで確かめた（段階1）。ユーザーは Cognito でログインし、エージェントは、そのユーザー自身の claude.ai のサブスクリプションで動く。

**この文書の読み手:** AgentCore で複数ユーザー向けの AI エージェントを作るエンジニアとアーキテクト。IAM、Cognito、OAuth 2.0 の基本は知っているが、このリポジトリの検証は見ていない人。用語は [1-1](#1-1-用語) で定義する。

## 要旨
- **調べたこと:** 次の3つの区間で、AgentCore Gateway を通すか、通さないかを、実機で比べた。
  - 入口（Web アプリ → エージェント）
  - ツール（エージェント → AWS MCP Server）
  - 推論（Claude Code → Anthropic）
- **入口は Gateway を通す。** 遅れは見られなかった。ユーザーごとのレート制限が、エージェントの手前で効く。トレースにユーザーの識別子（`sub`）が残る（[2-1](#2-1-入口は-gateway-を通す遅れは見えずユーザーごとの統制が手前で効く)）。
- **AWS のツールと、サブスクリプションの推論は、直接つなぐ。** Gateway を通すと、ユーザーの身元が CloudTrail から消えるか、呼び出しが失敗する。推論は、そもそも通せない（[2-2](#2-2-aws-のツールは直接呼ぶgateway-を通すとユーザーの身元が消える)、[2-3](#2-3-サブスクリプションの推論は-gateway-を通せない)）。
- **Cognito ユーザーと AWS のロールセッションは、AgentCore Identity のトークン交換で結ぶ。** ただし、Identity と Cognito の間に、ラベルを付け直す小さな中継が要る（[2-4](#2-4-cognito-ユーザーと-aws-のロールセッションはidentity-のトークン交換で結ぶ)）。
- **信頼できる範囲:** 利用者が自分1人の構成でだけ確かめた。複数ユーザー、Bedrock での推論、外部の SaaS との接続は、まだ確かめていない（[4-2](#4-2-信頼できる範囲)）。

## 1. すべての通信を Gateway に通すと、統制と可観測性を1か所に集められると考えた
不特定多数にエージェントを公開するときは、誰が、いつ、何を使ったかを1か所で制御し、記録したい。そのため、すべての通信を AgentCore Gateway に通すことを原則にした。通さない方がよい区間があるなら、その根拠を実機で得ることにした。

あわせて、claude.ai のサブスクリプションのトークンを、運営者ではなくユーザー自身の AWS アカウントに保管して使えるかを確かめた。Anthropic の規約は、第三者が他人のサブスクリプションのトークンを預かることを認めていない。そのため、段階1は、利用者を検証者1人に限った。

### 1-1. 用語
| 用語 | 意味 |
|---|---|
| 区間①②③ | ①入口（Web アプリ → エージェント）、②ツール（エージェント → AWS MCP Server）、③推論（Claude Code → Anthropic） |
| setup-token | `claude setup-token` で発行する、claude.ai のサブスクリプションの長期トークン |
| OBO | On-Behalf-Of。RFC 8693 のトークン交換で、ユーザーに代わってエージェントがトークンを得ること |
| B5 | Cognito ユーザーとロールセッションを結ぶ5つの方式のうち、採用した方式（[2-4](#2-4-cognito-ユーザーと-aws-のロールセッションはidentity-のトークン交換で結ぶ)） |
| BFF | Backend for Frontend。ログインとトークンの保管を引き受ける、Web アプリのサーバー側 |
| AG-UI | エージェントと画面の間の、イベントを流すプロトコル。SSE で流す |

## 2. 結論
構成の全体は次の図のとおり。実線は、Gateway を通す経路と、ブラウザから Gateway までの経路を表す。破線は、Gateway を通さない経路を表す。

![Gateway を通すのは入口だけで、推論と AWS のツールは直接つなぐ](figures/architecture.svg)

### 2-1. 入口は Gateway を通す。遅れは見えず、ユーザーごとの統制が手前で効く
Web アプリからエージェントへの呼び出しは、Gateway を通しても遅くならなかった。AG-UI の呼び方で、Gateway 経由と直接を交互に呼んだところ、短い応答の中央値は、Gateway 経由が約14秒、直接が約18秒だった。差は Claude の応答時間のばらつきに収まる。トレースで測った Gateway 自身の処理時間は、20ミリ秒未満だった。

ストリーミングと会話の続きも壊れなかった。イベントが10秒近く途切れても SSE は切れず、2回目の発言では前の会話を覚えていた。

統制と可観測性は、次のとおり。
- **レート制限:** ユーザーの `sub` ごとの制限が、エージェントの手前で効いた。超えたリクエストは 429 で止まり、エージェントには届かない。ただし、制限は厳密ではない。上限を低く設定すると、上限を超えたリクエストも一部通る。
- **ログ:** Gateway のログには、どのユーザーの要求かも、状態コードも残らない。429 で止めたリクエストも残らない。
- **トレース:** スパンに、ユーザー（`jwt.sub`）、レート制限の判定、Gateway の処理時間が残る。ユーザーごとの監査には、トレースを使う。

### 2-2. AWS のツールは直接呼ぶ。Gateway を通すと、ユーザーの身元が消える
エージェントから AWS MCP Server を直接呼ぶと、AWS の API の呼び出しが、ユーザー専用のロールセッションで行われた。CloudTrail には、ロールセッション、`sourceIdentity` = ユーザーの `sub`、`invokedBy` = `aws-mcp.amazonaws.com` が残った。書き込みは AccessDenied になり、その拒否もユーザーの身元付きで残った。

Gateway を通す方式は、2つとも使えなかった。

| Gateway の外向きの認証 | 結果 |
|---|---|
| `CALLER_IAM_CREDENTIALS`（呼び出し元の身元で署名） | ツールの一覧は取れるが、AWS の API を呼ぶツールは 401 になる |
| `GATEWAY_IAM_ROLE`（Gateway のロールで署名） | 動くが、AWS の API を呼ぶ身元は Gateway の共有のロールになる。ユーザーごとに権限を絞れない |

ユーザー専用のロールセッション（B5）で使うロールには、AWS 管理ポリシーの `ViewOnlyAccess` だけを付けた。加えて、`aws:ViaAWSMCPService` が true でない呼び出しは、明示的に拒否した。この拒否は、IAM のポリシーシミュレーターで確かめた。

### 2-3. サブスクリプションの推論は Gateway を通せない
Claude Code は、setup-token を `Authorization` ヘッダーに入れて Anthropic を呼ぶ。Gateway はこのヘッダーを、受け付けの認証（ユーザーの JWT）に使う。転送するヘッダーの許可リストにも、`Authorization` は入れられない。インターセプターで差し替える方法は考えられるが、トークンを Gateway の中で扱う仕組みになるので採らなかった。段階2で推論を Bedrock に切り替えるので、最終の形への影響は小さい。

### 2-4. Cognito ユーザーと AWS のロールセッションは、Identity のトークン交換で結ぶ
採用した B5 の流れは次のとおり。
1. エージェントが、AgentCore Identity の OBO（`GetResourceOauth2Token`）を呼ぶ。
2. Identity が、中継を通して、Cognito のトークン交換に、ユーザーのトークンを渡す。
3. Cognito が、ユーザー（`sub`）とエージェント（`act`）の両方を持つトークンを発行する。
4. エージェントが、そのトークンで `AssumeRoleWithWebIdentity` を呼び、ロールセッションを得る。

5つの方式を、なりすましへの強さで比べた。アプリが自分で `SourceIdentity` を付ける方式（B1）では、別のユーザーの身元を付けて呼び出せた（なりすましが通った）。トークンの署名を STS が確かめる方式（B2〜B5）では、なりすましが拒否された。B2〜B5 のうち、Identity を通り、エージェントの身元も残るのは B4 と B5 だけである。B5 は、トークンの発行と署名を Cognito に任せるので、自前の発行サーバー（B4）と鍵の管理が要らない。

中継の役目は、トークンの種類のラベルを付け直すことだけである。Identity は `subject_token_type` を `jwt` で送るが、Cognito は `access_token` か `id_token` しか受け付けない。中継は、Identity が要求に付ける JWT（STS が署名したもの）で送信元を確かめ、許可したエージェントのロールからの要求だけを Cognito に渡す。共有の secret はどこにも置かない。

### 2-5. setup-token は Identity の API キーの provider に保管する
setup-token は、AgentCore Identity の API キーの credential provider に保存する。エージェントは、workload access token で取り出す。実体は、ユーザー自身の AWS アカウントの Secrets Manager のシークレットで、費用はシークレット1つ分だけである。エージェントは、setup-token を Claude Code の子プロセスの環境変数にだけ渡す。ログとレスポンスに出ないことは、CloudWatch Logs を検索して確かめた。

### 2-6. 使い分けの目安
| 区間・場面 | 選ぶもの | 理由 |
|---|---|---|
| Web アプリ → エージェント | Gateway（`CUSTOM_JWT`、Runtime ターゲット、`JWT_PASSTHROUGH`） | 遅れが見えず、ユーザーごとのレート制限とトレースが得られる |
| エージェント → AWS のツール | 直接、ユーザーのロールセッション（B5）で SigV4 | Gateway を通すと身元が消えるか、失敗する |
| 推論（サブスクリプション） | 直接 | `Authorization` を Gateway で転送できない |
| エージェントの Runtime のプロトコル | AGUI（.zip のままでよい） | エラーが AG-UI のイベント（`RUN_ERROR`）で返る |
| ユーザーごとの監査 | Gateway のトレース（`aws/spans`） | Gateway のログには、どのユーザーの要求かが残らない |
| 回数の上限を厳密に守らせる | 台帳（段階2で確かめる） | Gateway のレート制限は厳密ではない |

## 3. なぜそうなるか
### 3-1. Gateway の外向きの認証は、AWS MCP Server の下流までは身元を運ばない
`CALLER_IAM_CREDENTIALS` は、Gateway が呼び出し元の身元を AWS MCP Server に渡す方式である。AWS のドキュメントは、この受け渡しに Forward Access Sessions を使うと説明している。AWS MCP Server への接続とツールの一覧は、その身元で通った。しかし、AWS MCP Server が、さらにその身元で下流の AWS の API を呼ぶ段階で 401 になった。身元を2段階に引き継ぐことに対応していないと推定する。AWS のドキュメントには書かれていない。

`GATEWAY_IAM_ROLE` は、Gateway の1つのロールで署名する。そのため、AWS の API から見た呼び出し元は、どのユーザーでも同じロールになる。

### 3-2. Identity の OBO と Cognito は、トークンの種類の書き方が合わない
RFC 8693 では、`jwt` は「JWT であること」だけを表す、広い種類である。Cognito は、より具体的な `access_token` か `id_token` を求める。Identity の OBO は、送るトークンの種類を変える設定を持たない。そのため、どちらの設定を変えても直接はつながらず、中継が要った。同じ食い違いは、Keycloak の標準のトークン交換でも起きる（Keycloak のドキュメントで確かめた）。

### 3-3. Gateway のユーザーの情報は、ログではなくトレースに入る
Gateway のログは、Runtime ターゲットについて、開始、実行、完了の3行だけを出す。ユーザーの情報は、受け付けの認証のスパンの属性（`jwt.sub` など）と、レート制限の判定のスパンの属性に入る。2つのスパンは別なので、トレース ID で結びつけて読む。

## 4. 予測と結果、信頼できる範囲
### 4-1. 事前の予測と結果
| 予測 | 結果 | 一致 |
|---|---|---|
| Identity の OBO で、Cognito のトークン交換をそのまま使える | トークンの種類が合わず、中継が要った | いいえ |
| 区間②は、`CALLER_IAM_CREDENTIALS` で身元を保ったまま Gateway を通せる | AWS の API を呼ぶツールが 401 になった | いいえ |
| 区間③は、Gateway の推論の経路で通せるかもしれない | `Authorization` を転送できず、通せない | いいえ |
| 区間①は、Gateway を通しても遅れが小さい | Gateway 自身の処理は20ミリ秒未満だった | はい |
| AGUI プロトコルの Runtime にはコンテナが要る（AWS のドキュメントによる） | .zip のままで作れた | いいえ |

### 4-2. 信頼できる範囲
- **測れたこと:**
  - 利用者が検証者1人の構成での動作（Cognito のテスト用ユーザーは2つ作った）。
  - 東京リージョンの AgentCore（Runtime、Gateway、Identity）での動作。
  - 区間①の速さは、各3回の中央値。
- **測れなかったこと:**
  - 多数のユーザーが同時に使うときの振る舞いと、レート制限の精度。結論は出さない。
  - Lambda Web Functions の1回のリクエストの上限（900秒）を超える、長い実行。
  - 区間①の速さの細かい差。Claude の応答時間のばらつきが大きく、回によって全体が2倍以上遅かった。
- **推定:** `CALLER_IAM_CREDENTIALS` の 401 の原因（[3-1](#3-1-gateway-の外向きの認証はaws-mcp-server-の下流までは身元を運ばない)）。
- **前提:** AWS MCP Server が東京にないので、us-east-1 のエンドポイントを使った。下流の API は東京のリソースに向けた。また、AWS MCP Server は、Gateway の背後では身元を引き継げない。外れたときの影響: 引き継げるようになれば、[2-2](#2-2-aws-のツールは直接呼ぶgateway-を通すとユーザーの身元が消える) の結論は変わる。
- **前提:** 段階1は、利用者が自分1人であること。他人の setup-token を預かる使い方は、規約の上で成り立たない。外れたときの影響: [2-5](#2-5-setup-token-は-identity-の-api-キーの-provider-に保管する) は使えず、推論を Bedrock に切り替える（段階2）。

## 5. 作るときに気をつけること
実機で踏んだ落とし穴は次のとおり。どれも、AWS と各パッケージのドキュメントからは読み取れなかった。
- **AG-UI の統合パッケージでは、クライアントが実行の設定を上書きできてしまう。** `@ag-ui/claude-agent-sdk` は、`forwardedProps` で、`resume`、`model`、`maxTurns` などの上書きを受け付ける。BFF とエージェントの両方で、`forwardedProps` を空にしてから渡す。
- **会話の記録の置き場所を、親と子でそろえる。** 統合パッケージは、親のプロセスで会話の記録を探す。Claude Code に別の HOME を渡すなら、親と子に同じ `CLAUDE_CONFIG_DIR` を渡す。
- **HTTP プロトコルの Runtime は、エージェントの 400 を 424 に変える。** AGUI プロトコルなら `RUN_ERROR` のイベントで返る。ただし、Gateway が受け付けで弾いたもの（JWT なし、不正な JWT）は、どちらでも Gateway の JSON になる。
- **トークンはブラウザに渡さない。** BFF がログイン（認可コード + PKCE）を受け持ち、トークンは DynamoDB に置く。ブラウザには、HttpOnly の Cookie でセッション ID だけを渡す。Gateway と Runtime の CORS も要らなくなる。
- **CloudFormation の参照が輪になりやすい。** BFF のドメイン、Cognito のクライアントのコールバック、Gateway の受け付けのクライアントが、互いに参照し合う。BFF は実行時に、エージェントの URL を SSM のパラメーターから読み、クライアント ID はクライアント名から引く。
- **Identity の中継は、コールドスタートで間に合わないことがある。** Identity がトークンのエンドポイントの応答を待つ時間は、数秒と見られる（推定）。対策として、中継のメモリを増やし、Cognito のクライアントの secret と JWKS を起動時に読み込んでおく。この secret は中継だけが Cognito から読み、Identity とエージェントは持たない。

## A. 詳細
個別の結果、コマンド、数値は、[事前の調査と実機の結果](notes/01-preliminary-findings.md) にある。主な節は次のとおり。
- B1〜B5 の比較となりすましの試験: 10〜14節
- AWS MCP Server と Gateway の外向きの認証: 17節
- 区間①の比較、レート制限、ログとトレース: 18節
- HTTP と AGUI のプロトコルの比較: 19節
- 片付けと固定費: 15、16節、19節の末尾

## B. 条件と採用
- リージョン: ap-northeast-1（AWS MCP Server だけ us-east-1）
- エージェント: Claude Agent SDK（TypeScript）0.3.306 と `@ag-ui/claude-agent-sdk` 0.0.9
- エージェントの実行環境: AgentCore Runtime（Node 22 の .zip、AGUI プロトコル）
- Web アプリ: Lambda Web Functions（Node 24）と DynamoDB（オンデマンド）
- ログイン: Cognito（Essentials、マネージドログインのバージョン2）
- 構築: AWS CDK（`infra/lib/probe-stack.ts`）
- 比較の方法: `bench/agui-bench.mjs`。Gateway 経由と直接を、回ごとに順番を入れ替えて交互に呼んだ。毎回、新しい Runtime のセッションで測った。
- 推論の速さは、claude.ai のサブスクリプションの応答に左右される。差を判定するときは、Gateway 自身の処理時間（トレースの `overhead_latency_ms`）を使った。

## C. 根拠
次の文書を 2026-11-29 に読んだ。
- [AgentCore Gateway: HTTP passthrough targets](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/gateway-target-http-passthrough.html)
- [AgentCore Gateway: Set up outbound authorization](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/gateway-outbound-auth.html)
- [AgentCore Gateway: Rate limits](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/gateway-rate-limits.html)
- [AgentCore: Configure observability](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/observability-configure.html)
- [AgentCore Runtime: Deploy AGUI servers](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-agui.html)
- [AgentCore Runtime: AGUI protocol contract](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-agui-protocol-contract.html)
- [Lambda Web Functions](https://docs.aws.amazon.com/lambda/latest/dg/web-functions.html)
- [Claude Code: Legal and compliance](https://code.claude.com/docs/en/legal-and-compliance)

実機の結果の再現に使ったスクリプトは、`bench/` と `scripts/` にある。CSV は `bench/results/` にある。

## D. 未確認と次の候補
- **段階2:** 推論を Bedrock の専用ロールセッションに切り替え、ユーザーを複数にする。ユーザーごとの利用量の計測、費用の算出、クォータ（台帳と CUR 2.0）を確かめる。
- **段階3:** 外部の SaaS（GitHub）を、Identity の 3LO でつなぐ。組織の SSO と同じユーザーであることを照合し、許可したつなぎ先だけを使わせる統制を確かめる。
- Identity の OBO が `jwt` の種類しか送れない件を、AWS に報告するかを決める。報告して直れば、中継は要らなくなる。
- 本番では、Web アプリの前に CloudFront と WAF を置くことを検討する。
- Transaction Search の索引の対象（このアカウントでは100%）と、トレースの費用を見積もる。

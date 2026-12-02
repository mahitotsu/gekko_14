# 入口とツールは AgentCore Gateway を通し、推論だけを直接つなぐ

AgentCore の上で、Claude Agent SDK のエージェントを Web アプリから使う構成を、実機で組んで確かめた（段階1と、段階3のつなぎ先との接続）。ユーザーは Cognito でログインし、エージェントは、そのユーザー自身の claude.ai のサブスクリプションで動く。

**この文書の読み手:** AgentCore で複数ユーザー向けの AI エージェントを作るエンジニアとアーキテクト。IAM、Cognito、OAuth 2.0 の基本は知っているが、このリポジトリの検証は見ていない人。用語は [1-1](#1-1-用語) で定義する。

## 要旨
- **調べたこと:** 次の3つの区間で、AgentCore Gateway を通すか、通さないかを、実機で比べた。
  - 入口（Web アプリ → エージェント）
  - ツール（エージェント → AWS MCP Server、GitHub の MCP サーバー）
  - 推論（Claude Code → Anthropic）
- **入口は Gateway を通す。** 遅くならなかった。ユーザーごとのレート制限が、エージェントの手前で効く。トレースにユーザーの識別子（`sub`）が残る（[2-1](#2-1-入口は-gateway-を通す遅くならずユーザーごとの統制が手前で効く)）。
- **ツールは、ツール用 Gateway（MCP）を通して呼ぶ。** つなぎ先との認証は、データが誰のものかで、OAuth の3つの取り方（2LO、3LO、OBO）から選ぶ。身元を AWS まで運ぶときと、外部のアカウントを照合するときだけ、Gateway の先に中継を置く。CloudTrail には、ユーザーの身元が残る。エージェント用の Gateway とは分ける（[2-2](#2-2-ツールはツール用-gateway-を通して呼ぶトークンの取り方はデータが誰のものかで選ぶ)、[2-3](#2-3-gateway-はエージェント用とツール用に分ける)）。
- **サブスクリプションの推論は、直接つなぐ。** Gateway を通せない（[2-4](#2-4-サブスクリプションの推論は-gateway-を通せない)）。
- **信頼できる範囲:** 利用者が自分1人の構成でだけ確かめた。複数ユーザーと Bedrock での推論は、まだ確かめていない（[4-2](#4-2-信頼できる範囲)）。

## 1. すべての通信を Gateway に通すと、統制と可観測性を1か所に集められると考えた
不特定多数にエージェントを公開するときは、誰が、いつ、何を使ったかを1か所で制御し、記録したい。そのため、すべての通信を AgentCore Gateway に通すことを原則にした。通さない方がよい区間があるなら、その根拠を実機で得ることにした。

あわせて、claude.ai のサブスクリプションのトークンを、運営者ではなくユーザー自身の AWS アカウントに保管して使えるかを確かめた。Anthropic の規約は、第三者が他人のサブスクリプションのトークンを預かることを認めていない。そのため、段階1は、利用者を検証者1人に限った。

### 1-1. 用語
| 用語 | 意味 |
|---|---|
| 区間①②③ | ①入口（Web アプリ → エージェント）、②ツール（エージェント → つなぎ先の MCP サーバー）、③推論（Claude Code → Anthropic） |
| 中継（connector） | つなぎ先ごとに、ユーザー専用の認証を付けて MCP の要求を送る、AgentCore Runtime 上のサーバー。Gateway にない処理（IAM の認証情報への変換、アカウントの照合）が要るつなぎ先にだけ置く |
| 疑似のサービス | 2LO と OBO を確かめるために作った、上流の MCP サーバー（サイトの稼働状況、本人のアクティビティ）。要求を転送せず、自分で答える |
| B5 の変換役 | Identity と Cognito の間に置いた Lambda。トークンの種類のラベルを付け直す（[2-5](#2-5-cognito-ユーザーと-aws-のロールセッションはidentity-のトークン交換で結ぶ)） |
| HTTP ターゲット、MCP ターゲット | Gateway のターゲットの種類。HTTP は要求をそのまま1つの宛先へ送る。MCP は複数の MCP サーバーのツールを1つにまとめる |
| setup-token | `claude setup-token` で発行する、claude.ai のサブスクリプションの長期トークン |
| 2LO | Two-Legged OAuth。ユーザーが加わらず、アプリが自分の身元でトークンを得ること（`client_credentials`） |
| 3LO | Three-Legged OAuth。ユーザーが同意の画面で加わり、ユーザーのトークンを得ること（認可コード） |
| OBO | On-Behalf-Of。RFC 8693 のトークン交換で、ユーザーに代わってエージェントがトークンを得ること |
| B5 | Cognito ユーザーとロールセッションを結ぶ5つの方式のうち、採用した方式（[2-5](#2-5-cognito-ユーザーと-aws-のロールセッションはidentity-のトークン交換で結ぶ)） |
| BFF | Backend for Frontend。ログインとトークンの保管を引き受ける、Web アプリのサーバー側 |
| AG-UI | エージェントと画面の間の、イベントを流すプロトコル。SSE で流す |

## 2. 結論
構成の全体は次の図のとおり。実線は、Gateway を通す経路と、ブラウザから Gateway までの経路を表す。破線は、Gateway を通さない経路を表す。

![Gateway はエージェント用とツール用の2つで、推論だけを直接つなぐ](figures/architecture.svg)

### 2-1. 入口は Gateway を通す。遅くならず、ユーザーごとの統制が手前で効く
Web アプリからエージェントへの呼び出しは、Gateway を通しても遅くならなかった。AG-UI の呼び方で、Gateway 経由と直接を交互に呼んだところ、短い応答の中央値は、Gateway 経由が約14秒、直接が約18秒だった。差は Claude の応答時間のばらつきに収まる。トレースで測った Gateway 自身の処理時間は、20ミリ秒未満だった。

ストリーミングと会話の続きも壊れなかった。イベントが10秒近く途切れても SSE は切れず、2回目の発言では前の会話を覚えていた。

統制と可観測性は、次のとおり。
- **レート制限:** ユーザーの `sub` ごとの制限が、エージェントの手前で効いた。超えたリクエストは 429 で止まり、エージェントには届かない。ただし、制限は厳密ではない。上限を低く設定すると、上限を超えたリクエストも一部通る。
- **ログ:** Gateway のログには、どのユーザーの要求かも、状態コードも残らない。429 で止めたリクエストも残らない。
- **トレース:** スパンに、ユーザー（`jwt.sub`）、レート制限の判定、Gateway の処理時間が残る。ユーザーごとの監査には、トレースを使う。
- **1本のトレース:** BFF、エージェント、中継が ADOT の自動の計装でスパンを出し、トレースの文脈を次へ渡す。ブラウザからの1回の実行が、BFF → エージェント → ツール用 Gateway → 中継 → AWS MCP Server・GitHub の1本のトレースになる（[3-3](#3-3-gateway-のユーザーの情報はログではなくトレースに入る)）。

### 2-2. ツールは、ツール用 Gateway を通して呼ぶ。トークンの取り方は、データが誰のものかで選ぶ
つなぎ先（AWS MCP Server、GitHub の MCP サーバー）ごとに、認証を付ける中継（connector）を AgentCore Runtime で動かした。中継は、ツール用の Gateway の MCP ターゲットにした。エージェントは、ユーザーの JWT を付けてツール用の Gateway だけを呼ぶ。Gateway は、そのトークンを、`aud` が中継ごとに異なるトークンに交換して、中継に渡す。交換後のトークンは、`sub` がユーザー、`act` がエージェントである。中継は、`aud` が自分のものでないトークンを受け付けない。

AWS の中継は、届いたトークンでそのまま `AssumeRoleWithWebIdentity` を呼び、ユーザー専用のロールセッションで AWS MCP Server を呼ぶ。CloudTrail には、`sourceIdentity` = ユーザーの `sub`、`invokedBy` = `aws-mcp.amazonaws.com` が残った。書き込みは AccessDenied になり、その拒否もユーザーの身元付きで残った。GitHub の中継は、Identity の 3LO でユーザーの GitHub のトークンを得る。GitHub のアカウントが Cognito のユーザーと同じ人だと照合してから、そのトークンを使う。

つなぎ先との認証は、データが誰のものかで、OAuth の3つの取り方から選ぶ。この3つを基本とし、ユーザーの身元を IAM まで運ぶ形を応用と位置づける。2LO と OBO は、検証のために作った疑似のサービスで確かめた。疑似のサービスは上流の MCP サーバーそのもので、Gateway が、取ったトークンを付けて直接呼ぶ。中継は要らない。基本の3つでは、OAuth のトークンがそのまま上流に届き、上流がトークンで判断する。応用では、トークンを AWS の認証情報に変える。

| 区分 | 題材（つなぎ先） | トークンの取り方 | 上流に届く身元 | 本人の分に絞る仕組み |
|---|---|---|---|---|
| 基本 | サイトの稼働状況 | `client_credentials`（2LO） | アプリだけ | 絞らない（誰が聞いても同じ） |
| 基本 | 本人のアクティビティ | トークン交換（OBO） | ユーザーとエージェント | 上流のコードが `sub` で絞る |
| 基本 | GitHub | 認可コード（3LO） | GitHub での本人 | GitHub の権限 |
| 応用 | AWS MCP Server | トークン交換のあと、`AssumeRoleWithWebIdentity` | ユーザーとエージェント（CloudTrail まで） | ロールのポリシー（全員で共有） |

2LO では、ユーザーとの結びつきが Gateway の受け付けで切れる。サービスに届くトークンは、アプリ（Cognito の M2M のクライアント）だけを表す。Identity は、同じトークンをユーザーをまたいで使い回した。そのため、2LO はユーザーを区別しない情報にだけ使う。

OBO のトークンを上流がそのまま使う形では、上流のロールは全員の分を読める。本人の分に絞るのは、上流のコードの役目になる。誰の分かは、検証済みのトークンの `sub` だけで決め、ツールにはユーザーを指定する引数を持たせない。エージェントに他人の記録を頼んでも、引く手段がなかった。

GitHub のような照合が要るのは、3LO だけである。OBO のトークンは、ログインした本人のトークンを元に Cognito が署名したもので、Runtime の authorizer が `aud` まで確かめる。3LO は別の IdP のアカウントを結びつけるので、そのアカウントが本人のものとは限らない。

応用の形は、OIDC プロバイダー、ロールの信頼ポリシー、B5 の変換役という、OAuth の外の部品が要る。代わりに、ユーザーの身元が CloudTrail の `sourceIdentity` まで残る。

ロールには、AWS 管理ポリシーの `ViewOnlyAccess` だけを付けた。加えて、`aws:ViaAWSMCPService` が true でない呼び出しは、明示的に拒否した。この拒否は、IAM のポリシーシミュレーターで確かめた。使わせるツールは、中継が許可リストで絞る。

退けた案は次のとおり。どちらも、Gateway が AWS MCP Server を直接呼ぶ形である。

| Gateway の外向きの認証 | 結果 |
|---|---|
| `CALLER_IAM_CREDENTIALS`（呼び出し元の身元で署名） | ツールの一覧は取れるが、AWS の API を呼ぶツールは 401 になる |
| `GATEWAY_IAM_ROLE`（Gateway のロールで署名） | 動くが、AWS の API を呼ぶ身元は Gateway の共有のロールになる。ユーザーごとに権限を絞れない |

エージェントから AWS MCP Server を直接呼ぶ形でも、ユーザーの身元は残る。ただし、エージェントの出口が Gateway 経由と直接の2系統になり、統制とトレースが分かれる。中継を Gateway の先に置くと、出口が1つになる。代わりに、中継の Runtime の分だけ部品と費用が増える。

### 2-3. Gateway は、エージェント用とツール用に分ける
エージェントの Runtime は、HTTP ターゲットとして登録する。Gateway はプロトコルを変換せず、AG-UI の SSE をそのまま通す。つなぎ先ごとの中継は、MCP サーバーのターゲットとして登録する。Gateway が各中継のツールを1つの MCP サーバーにまとめ、名前を `<ターゲット>___<ツール>` にそろえる。MCP のセッションと、URL モードのエリシテーション（後述）も、MCP ターゲットでだけ使える。

Runtime の HTTP ターゲットは、MCP の Gateway（`protocolType: MCP`）に置けない。そのため、Gateway は2つになる。

| Gateway | プロトコル | ターゲット | 外向きの認証 |
|---|---|---|---|
| エージェント用 | 指定なし | エージェントの Runtime（HTTP） | `JWT_PASSTHROUGH` |
| ツール用 | MCP | 中継と疑似のサービスの Runtime（MCP サーバー） | `OAUTH`（トークン交換か、M2M の `client_credentials`） |

AWS のドキュメントも、信頼の境界や用途が違うターゲットは、別の Gateway と別の実行ロールに分けるとしている。両方の Gateway に、ユーザーごとのレート制限、ログ、トレースを付けた。

ツール用の Gateway には、つなぎ先のツールの定義を直接渡す（`listingMode: DEFAULT` と `mcpToolSchema`）。Gateway は持っている定義で一覧に答えるので、一覧は 0.3 秒ほどで返る。一覧のたびにつなぎ先へ問い合わせる形（`DYNAMIC`）では、つなぎ先が4つで約30秒かかり、エージェントはツールの一覧を待たずに、ツールなしで答えた。

定義を持たせると、Gateway が守りにもなる。定義にないツールの呼び出しと、定義に合わない引数（ない引数、違う型）は、Gateway が断り、中継やサービスには届かない。定義は、上流の一覧の写しに、このサイト向けの説明を上書きして作る。上流のツールが変わったら、写しを作り直す。

MCP サーバーのターゲットは、受け取った JWT をそのまま渡す方式（`JWT_PASSTHROUGH`）に対応していない。ユーザーの身元を渡せる方式は、トークン交換だけだった。交換には、[2-5](#2-5-cognito-ユーザーと-aws-のロールセッションはidentity-のトークン交換で結ぶ) の B5 の変換役を使った。

つなぎ先への同意が要るのは、GitHub に未接続のときと、照合に通らないときである。このとき中継は、ツールの呼び出しに、URL モードのエリシテーションを求めるエラー（MCP の -32042）を返す。Gateway はこれをそのまま転送する。Claude Code は Agent SDK の `onElicitation` を呼び、エージェントは同意の URL を AG-UI のイベントで画面に渡す。URL は、モデルの文脈に入らない。

### 2-4. サブスクリプションの推論は Gateway を通せない
Claude Code は、setup-token を `Authorization` ヘッダーに入れて Anthropic を呼ぶ。Gateway はこのヘッダーを、受け付けの認証（ユーザーの JWT）に使う。転送するヘッダーの許可リストにも、`Authorization` は入れられない。インターセプターで差し替える方法は考えられるが、トークンを Gateway の中で扱う仕組みになるので採らなかった。段階2で推論を Bedrock に切り替えるので、最終の形への影響は小さい。

### 2-5. Cognito ユーザーと AWS のロールセッションは、Identity のトークン交換で結ぶ
5つの方式を、なりすましへの強さで比べた。アプリが自分で `SourceIdentity` を付ける方式（B1）では、別のユーザーの身元を付けて呼び出せた（なりすましが通った）。トークンの署名を STS が確かめる方式（B2〜B5）では、なりすましが拒否された。B2〜B5 のうち、Identity を通り、エージェントの身元も残るのは B4 と B5 だけである。B5 は、トークンの発行と署名を Cognito に任せるので、自前の発行サーバー（B4）と鍵の管理が要らない。

採用した B5 の流れは次のとおり。
1. ツール用の Gateway が、AgentCore Identity の OBO で、ユーザーのトークンの交換を求める。
2. Identity が、B5 の変換役を通して、Cognito のトークン交換に、ユーザーのトークンを渡す。
3. Cognito が、ユーザー（`sub`）とエージェント（`act`）の両方を持つトークンを発行する。
4. AWS の中継（connector）が、そのトークンで `AssumeRoleWithWebIdentity` を呼び、ロールセッションを得る。

B5 の変換役の役目は、トークンの種類のラベルを付け直すことだけである。Identity は `subject_token_type` を `jwt` で送るが、Cognito は `access_token` か `id_token` しか受け付けない。変換役は、Identity が要求に付ける JWT（STS が署名したもの）で送信元を確かめる。許可したロール（ツール用の Gateway のロール）からの要求だけを、Cognito に渡す。共有の secret はどこにも置かない。

### 2-6. setup-token は Identity の API キーの provider に保管する
setup-token は、AgentCore Identity の API キーの credential provider に保存する。エージェントは、workload access token で取り出す。実体は、ユーザー自身の AWS アカウントの Secrets Manager のシークレットで、費用はシークレット1つ分だけである。エージェントは、setup-token を Claude Code の子プロセスの環境変数にだけ渡す。ログとレスポンスに出ないことは、CloudWatch Logs を検索して確かめた。

### 2-7. 使い分けの目安
| 区間・場面 | 選ぶもの | 理由 |
|---|---|---|
| Web アプリ → エージェント | エージェント用の Gateway（`CUSTOM_JWT`、HTTP ターゲット、`JWT_PASSTHROUGH`） | 遅くならず、ユーザーごとのレート制限とトレースが得られる |
| エージェント → ツール | ツール用の Gateway（MCP、MCP ターゲット、トークン交換）と、つなぎ先ごとの中継 | 出口が1つになり、ユーザーの身元も残る |
| ユーザーを区別しないつなぎ先 | 2LO（`client_credentials`） | トークンにユーザーが入らず、Identity が使い回す |
| ユーザーごとのデータを持つ自前のサービス | OBO のトークンをそのまま使い、`sub` で絞る | 上流が、署名済みのトークンで本人を確かめられる |
| 外部のサービスの、ユーザーのアカウント | 3LO と照合 | 同意したアカウントが、本人のものとは限らない |
| AWS の API | OBO のあと `AssumeRoleWithWebIdentity` | CloudTrail に本人が残る |
| つなぎ先への同意 | URL モードのエリシテーション（-32042） | URL がモデルを通らず、画面に届く |
| 推論（サブスクリプション） | 直接 | `Authorization` を Gateway で転送できない |
| エージェントの Runtime のプロトコル | AGUI（.zip のままでよい） | エラーが AG-UI のイベント（`RUN_ERROR`）で返る |
| ユーザーごとの監査 | Gateway のトレース（`aws/spans`） | Gateway のログには、どのユーザーの要求かが残らない |
| つなぎ先のツールの一覧 | ターゲットに定義を直接渡す（`DEFAULT` と `mcpToolSchema`） | 一覧がすぐ返り、Gateway が許可リストと引数の検査になる |
| 回数の上限を厳密に守らせる | 台帳（段階2で確かめる） | Gateway のレート制限は厳密ではない |

## 3. なぜそうなるか
### 3-1. Gateway の外向きの認証は、AWS MCP Server の下流までは身元を運ばない
`CALLER_IAM_CREDENTIALS` は、Gateway が呼び出し元の身元を AWS MCP Server に渡す方式である。AWS のドキュメントは、この受け渡しに Forward Access Sessions を使うと説明している。AWS MCP Server への接続とツールの一覧は、その身元で通った。しかし、AWS MCP Server が、さらにその身元で下流の AWS の API を呼ぶ段階で 401 になった。身元を2段階に引き継ぐことに対応していないと推定する。AWS のドキュメントには書かれていない。

`GATEWAY_IAM_ROLE` は、Gateway の1つのロールで署名する。そのため、AWS の API から見た呼び出し元は、どのユーザーでも同じロールになる。

### 3-2. Identity の OBO と Cognito は、トークンの種類の書き方が合わない
RFC 8693 では、`jwt` は「JWT であること」だけを表す、広い種類である。Cognito は、より具体的な `access_token` か `id_token` を求める。Identity の OBO は、送るトークンの種類を変える設定を持たない。そのため、どちらの設定を変えても直接はつながらず、中継が要った。同じ食い違いは、Keycloak の標準のトークン交換でも起きる（Keycloak のドキュメントで確かめた）。

### 3-3. Gateway のユーザーの情報は、ログではなくトレースに入る
Gateway のログは、Runtime ターゲットについて、開始、実行、完了の3行だけを出す。ユーザーの情報は、受け付けの認証のスパンの属性（`jwt.sub` など）と、レート制限の判定のスパンの属性に入る。2つのスパンは別なので、トレース ID で結びつけて読む。

Gateway のスパンは、Gateway 自身の処理だけを表す。呼び先（Runtime）とのつながりを図で見るには、次の3つがそろう必要がある。
- Runtime 自身のスパン（`TRACES` の配信を有効にする）
- エージェントと中継のコードのスパン（ADOT で X-Ray へ送る）
- エージェントが Gateway を呼ぶときに、トレースの文脈をヘッダーで渡すこと

Claude Code は MCP の要求に文脈を付けないので、エージェントの中のプロキシが、実行の文脈の中で Gateway を呼ぶ。

エージェント用 Gateway（HTTP ターゲット）は、受け取ったトレースのヘッダーを書き換えずに Runtime へ渡す。そのため、Gateway と Runtime は呼び出し元（BFF）の下で兄弟になり、Gateway → Runtime の線はできない。ツール用 Gateway（MCP ターゲット）は、自分のスパンを親にして渡すので、つながる。Gateway がターゲットを呼ぶスパンの呼び先は、`UnknownRemoteService` のまま残る。

## 4. 予測と結果、信頼できる範囲
### 4-1. 事前の予測と結果
| 予測 | 結果 | 一致 |
|---|---|---|
| Identity の OBO で、Cognito のトークン交換をそのまま使える | トークンの種類が合わず、中継が要った | いいえ |
| 区間②は、`CALLER_IAM_CREDENTIALS` で身元を保ったまま Gateway を通せる | AWS の API を呼ぶツールが 401 になった | いいえ |
| 区間③は、Gateway の推論の経路で通せるかもしれない | `Authorization` を転送できず、通せない | いいえ |
| 区間①は、Gateway を通しても遅れが小さい | Gateway 自身の処理は20ミリ秒未満だった | はい |
| AGUI プロトコルの Runtime にはコンテナが要る（AWS のドキュメントによる） | .zip のままで作れた | いいえ |
| Gateway のトークン交換は、B5 の変換役を通して Cognito とつながる | つながり、交換後のトークンに `sub`、`act`、指定した `aud` が入った | はい |
| つなぎ先が返した URL モードのエリシテーションは、Gateway を通ってクライアントに届く | そのまま届き、Claude Code が `onElicitation` を呼んだ | はい |

### 4-2. 信頼できる範囲
- **測れたこと:**
  - 利用者が検証者1人の構成での動作（Cognito のテスト用ユーザーは2つ作った）。
  - 東京リージョンの AgentCore（Runtime、Gateway、Identity）での動作。
  - 区間①の速さは、各3回の中央値。
  - 2LO と、OBO のトークンをそのまま使う形は、me と other から数回ずつ呼んだ動作と、否定の試験（Runtime を直接呼ぶ）。
- **測れなかったこと:**
  - 多数のユーザーが同時に使うときの振る舞いと、レート制限の精度。結論は出さない。
  - Lambda Web Functions の1回のリクエストの上限（900秒）を超える、長い実行。
  - 区間①の速さの細かい差。Claude の応答時間のばらつきが大きく、回によって全体が2倍以上遅かった。
- **検証の範囲:** ユーザーとアプリの身元を、OAuth の標準（トークン交換を含む）で運ぶ連携に絞った。IAM への変換は、その出口の1つとして扱った。次のものは範囲の外にした。

| 範囲の外 | 理由 |
|---|---|
| Gateway の外向きの `API_KEY` | OAuth の標準ではない。API キーの provider の保管と取り出しは、setup-token で確かめた（[2-6](#2-6-setup-token-は-identity-の-api-キーの-provider-に保管する)） |
| `GATEWAY_IAM_ROLE`（AgentCore の Web Search など） | OAuth を通らず、Gateway のロールで署名する |
| 受け付けが IAM のときの、`userId` でユーザーを指定する経路 | ユーザーの身元を、トークンではなく呼び出し元の申告で渡す |

- **推定:** `CALLER_IAM_CREDENTIALS` の 401 の原因（[3-1](#3-1-gateway-の外向きの認証はaws-mcp-server-の下流までは身元を運ばない)）。
- **前提:** AWS MCP Server が東京にないので、us-east-1 のエンドポイントを使った。下流の API は東京のリソースに向けた。また、AWS MCP Server は、Gateway が直接呼ぶ形では身元を引き継げない。外れたときの影響: 引き継げるようになれば、AWS の中継を省ける（[2-2](#2-2-ツールはツール用-gateway-を通して呼ぶトークンの取り方はデータが誰のものかで選ぶ)）。
- **前提:** MCP サーバーのターゲットは、JWT のパススルーに対応しない。外れたときの影響: 対応すれば、トークン交換と B5 の変換役を省ける余地がある（[2-3](#2-3-gateway-はエージェント用とツール用に分ける)）。
- **前提:** 2LO の Cognito の secret は、Identity の provider に預けた。B5 の方針（Identity は Cognito の secret を持たない）とは違う。外れたときの影響: 方針にそろえるなら、トークンのエンドポイントを B5 の変換役に向ける。変換役が、複数のクライアントを扱う形に変わる。
- **前提:** 段階1は、利用者が自分1人であること。他人の setup-token を預かる使い方は、規約の上で成り立たない。外れたときの影響: [2-6](#2-6-setup-token-は-identity-の-api-キーの-provider-に保管する) は使えず、推論を Bedrock に切り替える（段階2）。

## 5. 作るときに気をつけること
実機で踏んだ落とし穴は次のとおり。どれも、AWS と各パッケージのドキュメントからは読み取れなかった。
- **AG-UI の統合パッケージでは、クライアントが実行の設定を上書きできてしまう。** `@ag-ui/claude-agent-sdk` は、`forwardedProps` で、`resume`、`model`、`maxTurns` などの上書きを受け付ける。BFF とエージェントの両方で、`forwardedProps` を空にしてから渡す。
- **会話の記録の置き場所を、親と子でそろえる。** 統合パッケージは、親のプロセスで会話の記録を探す。Claude Code に別の HOME を渡すなら、親と子に同じ `CLAUDE_CONFIG_DIR` を渡す。
- **HTTP プロトコルの Runtime は、エージェントの 400 を 424 に変える。** AGUI プロトコルなら `RUN_ERROR` のイベントで返る。ただし、Gateway が受け付けで弾いたもの（JWT なし、不正な JWT）は、どちらでも Gateway の JSON になる。
- **トークンはブラウザに渡さない。** BFF がログイン（認可コード + PKCE）を受け持ち、トークンは DynamoDB に置く。ブラウザには、HttpOnly の Cookie でセッション ID だけを渡す。Gateway と Runtime の CORS も要らなくなる。
- **CloudFormation の参照が輪になりやすい。** BFF のドメイン、Cognito のクライアントのコールバック、Gateway の受け付けのクライアントが、互いに参照し合う。BFF は実行時に、エージェントの URL を SSM のパラメーターから読み、クライアント ID はクライアント名から引く。
- **MCP プロトコルの Runtime は、認証なしの `ping` でヘルスチェックをする。** MCP サーバーが `ping` に 2xx を返さないと、Runtime が起動しない。利用者を確かめる処理より前に、`ping` に答える。
- **MCP の Gateway のツールの一覧は、ターゲットごとにページを分けて返る。** 次のページ（`nextCursor`）を読まないと、2つ目以降のターゲットのツールが見えない。
- **ツールの一覧を利用者ごとに取ると（`listingMode: DYNAMIC`）、一覧の取得が遅い。** Gateway は一覧のたびに、すべてのつなぎ先に問い合わせる。Claude Code は一覧を待たずに答え始めるので、ツールなしで答えてしまう。ターゲットに定義を直接渡す（[2-3](#2-3-gateway-はエージェント用とツール用に分ける)）。あわせて、ツールしか使わないエージェントでは、リソースとプロンプトの一覧に、エージェントの側で空を返す。
- **`mcpToolSchema` の定義は、`{"tools":[...]}` の形で渡す。** ツールの配列だけでは、ターゲットの作成が失敗する。ドキュメントには、形が書かれていない。
- **セマンティック検索は、ターゲットを足す前に有効にする。** ターゲットがある Gateway には、あとから有効にできない。有効にするには、Gateway を作り直す。
- **3LO の同意は、同意を始めたトークンそのもので完了する。** 中身が同じでも、値の違うトークンでは `Invalid or expired session` で断られる。中継（Gateway の背後）は、Gateway が交換したトークンしか持たない。そのため、同意は会話の外で BFF が自分のトークンで始めて完了する。保管庫は、BFF と中継で共有の workload identity に置く（[A](#a-詳細) の26節）。
- **思考の要約を画面に出すには、考える量（`effort`）を上げる。** `thinking: { type: 'adaptive', display: 'summarized' }` だけでは、モデルがほとんど考えず、思考のイベントが届かない。`effort: 'xhigh'` で、毎回届いた（[A](#a-詳細) の26節）。要約は英語で届き、指示では日本語にならなかった。
- **ツールの結果のあとの応答は、本文がまとめて届く。** Claude Code が Anthropic の API から応答を受け取る段階で、すでにまとまっている。ツールを使わない応答は、少しずつ流れる。画面には、待つ間の経過と段階を出す。
- **ADOT の自動の計装を使うときは、3つの設定を足す。**
  - 呼び出し元から続くトレースだけを記録するサンプリング（`parentbased_traceidratio`、比率0）。足さないと、Runtime のヘルスチェックの `ping` とプロキシへのローカルの要求が、親のないトレースとして大量にできる。
  - 伏せる属性（`AWS_REDACT_SPAN_ATTRIBUTES`）。AWS SDK の計装は、一時認証情報のアクセスキー ID を記録する。
  - 依存パッケージを束ねない。束ねた AWS SDK には、自動の計装が効かない。
  - `http` を `require` で読み込む。ESM の `import` だけで読み込むと、受け取った要求のスパンができない（BFF で起きた）。
  - Lambda（Web Functions）の入口では、サンプリングを `always_on` にする。親に従う設定では、Lambda が付けて渡すヘッダーに従って、すべて捨てられた。
- **CloudTrail で本人の分を引くときは、ロールセッションの名前を使う。** AWS MCP Server が API を呼ぶときは、ロールセッションとは別のアクセスキーが使われる（`invokedBy` が `aws-mcp.amazonaws.com`）。`LookupEvents` は `sourceIdentity` で絞り込めない。本人の `AssumeRoleWithWebIdentity` からセッションの名前を集め、その名前（`Username`）で引く。
- **Cognito の M2M のトークンには `aud` がない。** 2LO のサービスの Runtime は、`allowedAudience` ではなく、`allowedClients` と `allowedScopes` で絞る。
- **2LO のターゲットは、provider がないと作れない。** Cognito のクライアントを作るデプロイと、ターゲットを作るデプロイの間で、provider を作る。
- **未接続のつなぎ先のツールも、一覧には出す。** 一覧に出ないと呼ばれず、同意を求める機会がない。GitHub の中継は、未接続のときに上流の一覧の写しを返す。
- **B5 の変換役は、コールドスタートで間に合わないことがある。** Identity がトークンのエンドポイントの応答を待つ時間は、数秒と見られる（推定）。対策として、変換役（Lambda）のメモリを増やし、Cognito のクライアントの secret と JWKS を起動時に読み込んでおく。この secret は変換役だけが Cognito から読み、Identity とエージェントは持たない。

## A. 詳細
個別の結果、コマンド、数値は、[事前の調査と実機の結果](notes/01-preliminary-findings.md) にある。主な節は次のとおり。
- B1〜B5 の比較となりすましの試験: 10〜14節
- AWS MCP Server と Gateway の外向きの認証: 17節
- GitHub の照合と同意: 20節
- 中継を Gateway の背後に移した結果: 21節
- Gateway の分割、MCP ターゲット、トークン交換、エリシテーション: 22節
- トレースのつなぎ方: 23節
- OAuth の連携パターン（2LO の稼働状況、OBO のトークンをそのまま使うアクティビティ）: 24節
- 区間①の比較、レート制限、ログとトレース: 18節
- HTTP と AGUI のプロトコルの比較: 19節
- ツールの定義を Gateway に持たせる、セマンティック検索、本文がまとめて届く件: 25節
- デモの画面で裏側の動きと思考を見せる、思考が出なかった原因: 26節
- 片付けと固定費: 15、16節、19節の末尾

## B. 条件と採用
- リージョン: ap-northeast-1（AWS MCP Server だけ us-east-1）
- エージェント: Claude Agent SDK（TypeScript）0.3.306 と `@ag-ui/claude-agent-sdk` 0.0.9
- エージェントの実行環境: AgentCore Runtime（Node 22 の .zip、AGUI プロトコル）
- 中継の実行環境: AgentCore Runtime（Node 22 の .zip、MCP プロトコル）。ツール用の Gateway が対応する MCP の版は `2025-11-25` と `2025-06-18`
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

次の文書を 2026-11-30 に読んだ。
- [AgentCore Gateway: Core concepts](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/gateway-core-concepts.html)
- [AgentCore Gateway: AgentCore Runtime targets](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/gateway-target-http-runtime.html)
- [AgentCore Gateway: MCP server targets](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/gateway-target-MCPservers.html)
- [AgentCore Gateway: Elicitation](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/gateway-mcp-elicitation.html)
- [AgentCore Runtime: Deploy MCP servers](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-mcp.html)
- [MCP 2025-11-25: Elicitation](https://modelcontextprotocol.io/specification/2025-11-25/client/elicitation)
- [Claude Code: Legal and compliance](https://code.claude.com/docs/en/legal-and-compliance)

実機の結果の再現に使ったスクリプトは、`bench/` と `scripts/` にある。CSV は `bench/results/` にある。

## D. 未確認と次の候補
- **段階2:** 推論を Bedrock の専用ロールセッションに切り替え、ユーザーを複数にする。ユーザーごとの利用量の計測、費用の算出、クォータ（台帳と CUR 2.0）を確かめる。
- **段階3:** GitHub は、Identity の 3LO と照合でつないだ（[A](#a-詳細) の20〜22節）。本番の組織の SSO（IdP の ID）での照合は、まだ確かめていない。
- OBO のトークンを、Cognito の Identity Pool で IAM の認証情報に変える形は、試していない。Identity Pool も中では STS を使うので、応用の形であることは変わらない。Identity Pool が交換後のアクセストークンを受け付けるか、CloudTrail にユーザーの `sub` を残せるかが、確かめる点になる（推定）。
- Cognito の M2M（2LO のクライアントとトークンの発行）の料金を、料金表で確かめる。
- ツールの定義の元になる写し（GitHub と AWS）は、上流のツールが変わると古くなる。更新の仕組み（定期の作り直しなど）を決める。AWS Agent Registry（AgentCore、プレビュー）は、MCP サーバーのツールのスキーマを登録して管理できる。ただし、Gateway のターゲットが Registry を直接読む仕組みは見当たらなかった。
- ツールの結果のあとの応答だけが、API から一度に返る理由は分かっていない。
- ツール用の Gateway を、エージェント以外からも呼べないようにする（受け付けるクライアントを分ける）かを決める。今は、Web アプリのクライアントのトークンを受け付ける。
- Identity の OBO が `jwt` の種類しか送れない件を、AWS に報告するかを決める。報告して直れば、中継は要らなくなる。
- 本番では、Web アプリの前に CloudFront と WAF を置くことを検討する。
- 本番では、入口（BFF）のサンプリングの比率を下げる。
- Transaction Search の索引の対象（このアカウントでは100%）と、トレースの費用を見積もる。

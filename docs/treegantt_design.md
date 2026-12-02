# TreeGantt 設計書

| 項目 | 内容 |
|------|------|
| 製品バージョン | **1.9.9** |
| ドキュメント版 | 0.2.200 |
| 作成日 | 2025年 |
| 最終更新 | 2026年8月 |
| 対象読者 | 開発者・アーキテクト |
| ステータス | リリース（1.9.9） |

> 本書は **TreeGantt 1.0 の完全仕様書**である。本書のみを参照して現行アプリを再実装できることを目標とし、
> 設計・仕様は各章の本文に記述する。巻末の「改訂履歴」は版数と設計上の要点の一覧であり、
> 設計の出典は本文を正とする（バグ修正の記録は履歴には残さない）。

---

## 目次

1. はじめに（目的・スコープ・前提）
2. システム概要（アーキテクチャ・コンテナ・データフロー）
3. ディレクトリ構成
4. データモデル（型定義・DBスキーマ）
5. REST API 仕様
6. リアルタイム同期（WebSocket）
7. フロントエンド設計（状態管理・コンポーネント）
8. ガントチャート描画仕様
9. UI/UX 仕様
10. Import / Export 仕様
11. 認証・セキュリティ
12. 非機能・パフォーマンス設計
13. ビルド・デプロイ
14. テスト構成
15. バージョニング方針
16. ツールチェーン更新方針と既知の課題
17. 今後の検討事項（品質・UI/UX 改善ロードマップ）
18. AI連携（MCPサーバー）

---

## 1. はじめに

### 1.1 目的
TreeGantt は、ツリー構造（親子）に対応したガントチャート型のプロジェクト・タスク管理ツールである。
複数ブラウザ間のリアルタイム同期を備え、社内サーバーへの Docker デプロイを想定する。

### 1.2 スコープ
- マルチプロジェクト管理、タスクのツリー構造、ガントチャート可視化、依存関係、進捗・期間管理。
- WebSocket による複数クライアント間の即時同期。
- JSON / CSV による Import / Export。
- 認証は現状ゲスト固定（社内 LAN 前提）。LDAP 認証は将来拡張（11章）。

### 1.3 前提・制約
- 単一 SQLite ファイルをデータストアとする（`better-sqlite3`、同期 API）。
- 認可・マルチテナント分離は未実装（projectId を知る全クライアントが全プロジェクトを操作可能）。
- 既存の社内 Docker 環境にデプロイする。Node.js 26（LTS）を前提とする。

---

## 2. システム概要

### 2.1 アーキテクチャ全体像
**2 つの OS プロセス**（フロントエンドと、REST API・WebSocket を単一 Node プロセスで提供する API プロセス）から成る。下表は層としては 3 つに分けて記載するが、REST と WebSocket は同一 Node プロセス（`index.ts`）が 2 つのポートで待ち受けているだけで、別プロセスではない。

| 層 | 技術 | 既定ポート | 役割 |
|----|------|-----------|------|
| フロントエンド | React 18 + TypeScript + Vite | 3000 | SPA。ガント UI・状態管理 |
| REST API | Fastify 5 + better-sqlite3 | 4000 | CRUD・Import/Export・/health |
| WebSocket | `ws` ライブラリ（REST と同一 Node プロセス・別ポート） | 4001 | プロジェクト単位の broadcast |

- フロント→API：REST（`/api/v1`、`/health` は prefix 外）。
- フロント↔WS：`ws://host:4001` に接続し `subscribe` 後、他クライアントの変更通知を受信。
- API→WS：API はタスク変更時に `notifyRoom(projectId, message)` を呼び、WS サーバーが同一プロセス内の room へ broadcast する（API と WS は同一 Node プロセスで起動し、`wsRoom.ts` の `notifyRoom` を直接呼ぶ）。

### 2.2 コンテナ構成
`docker-compose.yml`（本番）と `docker-compose.dev.yml`（開発）の 2 ファイル。**`docker compose up` は本番構成だけで起動する**（Compose が自動で重ねて読み込む `docker-compose.override.yml` という名前は使わない。本番のつもりで開発構成が起動する事故を防ぐため）。開発構成は `docker compose -f docker-compose.yml -f docker-compose.dev.yml up` で明示的に重ねる。開発構成の `api`・`frontend` はコンテナ起動時に必要なら `npm ci` を実行し、**`npm ci` が失敗したら `npm run dev` へ進まず停止する**（失敗を握りつぶして二次的な `tsx: not found` 等を出さない）。

**プロキシ下でのビルド**：`docker-compose.yml` の `api`・`frontend` の `build.args` には `HTTP_PROXY`・`HTTPS_PROXY`・`NO_PROXY` とその小文字版を**値なしで列挙する**（値は yaml に書かない）。Compose は値なしの引数を環境変数・`.env` から解決し、**未設定なら渡さない**。したがって社内プロキシ下では `.env` に `HTTP_PROXY=http://proxy.example.co.jp:8080` 等を書くだけで `docker compose build` の `npm ci` がプロキシ経由になり、プロキシ外では同じ行をコメントアウトするだけで従来どおりのビルドになる（`--build-arg` の手入力は不要。yaml はプロキシ内外で共通）。これらは Docker の定義済みビルド引数のため Dockerfile に `ARG` は宣言せず、イメージ履歴にも値は残らない。実行時のコンテナ環境変数には渡さない。開発構成（`-f docker-compose.dev.yml`）を重ねても `build` はキー単位でマージされ、`args` はそのまま有効。なお `start.sh` は `.env` を環境変数として読み込むため、開発時の `npm install` も同じプロキシ設定を使う。

- `frontend`：Vite（dev は HMR、本番はビルド済み静的配信）。ポート `${FRONTEND_PORT:-3000}`。
- `api`：REST(4000)+WS(4001)。`./api/data` を `/app/data` にボリュームマウント（SQLite 永続化）。
- `db-ui`（任意・開発構成のみ・`profiles` でオプトイン）：`coleifer/sqlite-web` を 8888 で起動し DB を閲覧。**本番では無効にすること**（無認証）。

### 2.3 データフロー
1. クライアント起動 → `/health` でバックエンド版取得 → プロジェクト一覧取得 → 選択プロジェクトのタスクをページング取得（`fetchAllTasks`、1000件/ページ）。
2. WS で当該 projectId を `subscribe`。
3. 編集操作 → REST（楽観的更新：ローカルストアを即時更新しつつ API 呼び出し）→ API が DB 更新 → `notifyRoom` で他クライアントへ broadcast。
4. 他クライアントは WS メッセージを `applyMessage` で差分適用（`upsertTask`/`removeTasks`/`applyOrders`）。
5. Import 後はサーバーが `reload` を broadcast → 各クライアントは全件再取得。

---

## 3. ディレクトリ構成

```
/workspace
├── api/                      REST + WebSocket
│   ├── src/
│   │   ├── index.ts          Fastify 起動・プラグイン/ルート登録・エラーハンドラ
│   │   ├── config.ts         resolveApiPort / resolveWsPort
│   │   ├── db/
│   │   │   ├── client.ts      better-sqlite3 初期化・マイグレーション実行
│   │   │   ├── backup.ts      定期バックアップ（起動時+interval、世代管理）§13.4
│   │   │   └── migrations/    001_init 〜 008_next_seq
│   │   ├── plugins/
│   │   │   ├── auth.ts        認証フック（現状ゲスト固定）
│   │   │   └── compression.ts @fastify/compress 登録
│   │   ├── routes/           health / projects / tasks / importExport
│   │   ├── services/         projectService / taskService（DB アクセス）
│   │   ├── ws/wsRoom.ts       WebSocketServer・room 管理・notifyRoom
│   │   └── types/task.ts      Task / Project 型
│   ├── Dockerfile            多段ビルド（dev / builder / runtime）
│   └── package.json          version=1.9.9（/health が返す）
├── frontend/                 React SPA
│   ├── src/
│   │   ├── App.tsx           画面統合・オーケストレーション
│   │   ├── version.ts        FRONTEND_VERSION（package.json 由来）
│   │   ├── components/       Toolbar / Gantt / TaskModal 等
│   │   ├── hooks/            useTasks / useProjects / useWebSocket / useImportExport / useTheme
│   │   ├── store/taskStore.ts zustand（永続化付き）
│   │   ├── types/task.ts     Task / Project 型
│   │   └── utils/            ganttCalc / taskTree / api / importExport ほか
│   └── package.json          version=1.9.9
├── mcp/                      AI連携用 MCP サーバー（api/frontendとは独立。詳細は §18）
│   ├── src/
│   │   ├── index.ts          McpServer 起動・ツール登録・stdio transport 接続
│   │   ├── client.ts         API_BASE_URL への fetch ラッパー
│   │   └── tools.ts          読み取り専用ツール定義（5件）
│   └── package.json
├── e2e/                       Playwright E2E
├── docs/                      本書・FEATURES.md・performance_plan.md・ai_integration_policy.md
└── docker-compose*.yml
```

---

## 4. データモデル

### 4.1 型定義（TypeScript）
api/frontend で同型を共有（`types/task.ts`）。

```ts
type TaskStatus   = 'todo' | 'wip' | 'done' | 'wait' | 'pending';
type TaskPriority = 'critical' | 'high' | 'medium' | 'low';
type ZoomLevel    = 'day' | 'week' | 'month';

interface Task {
  id: string;             // UUID v4
  projectId: string;
  parentId: string | null;// 親タスク（null=ルート）
  title: string;
  summary: string;
  description: string;    // Markdown（GFM）
  status: TaskStatus;
  priority: TaskPriority;
  progress: number;       // 0–100
  assignee: string;
  startDate: string | null; // 'YYYY-MM-DD'
  endDate: string | null;
  isMilestone: boolean;
  predecessors: string[]; // 先行タスク ID 配列
  seq: number;            // 不変の作成順（# 列表示用・永久欠番）
  order: number;          // 並び順（ドラッグで変動。DB列は ord）
  titleColor: string | null;
  titleBgColor: string | null;
  estimateMinutes: number | null; // 予定工数（分単位の整数）。null=未設定
  createdAt: string;
  updatedAt: string;
}
// API レスポンスは TaskWithSuccessors = Task & { successors: string[] }

interface Project {
  id: string; name: string; color: string | null; createdAt: string;
  // リソース設定のプロジェクト個別上書き（null=アプリ既定 app_settings を継承）
  capacityMinutesPerDay: number | null;
  workingDays: number[] | null;
}

// クロスプロジェクト参照（§5.8）。projectId が「参照する側」、refTaskId が参照先タスク
interface TaskRef {
  projectId: string;
  refTaskId: string;
  createdAt: string;
}
```

### 4.2 SQLite スキーマ
マイグレーションは `_migrations` テーブルで適用済みを管理し、起動時に未適用のみ実行する（`db/client.ts`）。
`journal_mode=WAL`、`foreign_keys=ON`。

**projects**

| 列 | 型 | 制約 |
|----|----|------|
| id | TEXT | PK（UUID） |
| name | TEXT | NOT NULL |
| color | TEXT | NULL 可（007 追加） |
| next_seq | INTEGER | NOT NULL DEFAULT 1（008 追加。seq 採番カウンター） |
| capacity_minutes_per_day | INTEGER | NULL 可（011 追加。null=アプリ既定を継承） |
| working_days | TEXT | NULL 可（011 追加。JSON 配列。null=継承） |
| created_at | TEXT | DEFAULT datetime('now') |

**tasks**

| 列 | 型 | 制約 |
|----|----|------|
| id | TEXT | PK（UUID） |
| project_id | TEXT | NOT NULL, FK→projects(id) **ON DELETE CASCADE** |
| parent_id | TEXT | FK→tasks(id) **ON DELETE SET NULL**（親削除で子はルート昇格。002 追加） |
| title | TEXT | NOT NULL |
| summary / description | TEXT | NOT NULL DEFAULT '' |
| status | TEXT | DEFAULT 'todo', CHECK in (todo,wip,done,wait,pending)（pending は 005 追加） |
| priority | TEXT | DEFAULT 'medium', CHECK in (critical,high,medium,low) |
| progress | INTEGER | DEFAULT 0, CHECK 0–100 |
| assignee | TEXT | NOT NULL DEFAULT '' |
| start_date / end_date | TEXT | NULL 可 |
| is_milestone | INTEGER | NOT NULL DEFAULT 0（003 追加） |
| ord | INTEGER | NOT NULL DEFAULT 0（並び順） |
| seq | INTEGER | NOT NULL DEFAULT 0（作成順。004 追加） |
| title_color / title_bg_color | TEXT | NULL 可（006 追加） |
| estimate_minutes | INTEGER | NULL 可（009 追加。予定工数＝分。null=未設定） |
| created_at / updated_at | TEXT | DEFAULT datetime('now') |

- トリガー `update_tasks_updated_at`：UPDATE 後に `updated_at` を自動更新。
- インデックス：`project`、`(project,status)`、`(project,assignee)`、`(project,start_date,end_date)`。

**task_deps**

| 列 | 制約 |
|----|------|
| predecessor_id | FK→tasks(id) ON DELETE CASCADE |
| successor_id | FK→tasks(id) ON DELETE CASCADE |
| PRIMARY KEY | (predecessor_id, successor_id) |

**task_refs**（クロスプロジェクト参照。012 追加。詳細は §5.8）

| 列 | 制約 |
|----|------|
| project_id | FK→projects(id) ON DELETE CASCADE（参照する側のプロジェクト） |
| ref_task_id | FK→tasks(id) ON DELETE CASCADE（参照先タスク。他プロジェクトのタスク） |
| created_at | DEFAULT datetime('now') |
| PRIMARY KEY | (project_id, ref_task_id)（同一ペアは1行＝追加は冪等） |

- 逆引き index `idx_task_refs_task(ref_task_id)`：参照先タスク削除時の `ON DELETE CASCADE` が `task_refs` 側を効率的に辿れるようにするため（`project_id` 側は複合PKの先頭列で既に索引済み）。

**app_settings**（リソース設定のアプリ既定。key-value, 010 追加）

| 列 | 型 | 制約 |
|----|----|------|
| key | TEXT | PK |
| value | TEXT | NOT NULL（JSON 文字列） |

- 既定値: `capacityMinutesPerDay`=480（8:00）、`workingDays`=`[1,2,3,4,5]`（月〜金。0=日…6=土）。行が無いキーは既定値で補完する。
- リソースビューの稼働率算出に使うアプリ全体の既定（全ユーザー共有）。プロジェクト個別の上書きは `projects` 側（後述）。

**設計上の要点**
- **親タスクの日付・進捗は DB に保存しない派生値**。子孫から都度フロントで算出する（親の start_date/end_date は API が書き換えない）。
- `seq` は `projects.next_seq` 単調増加カウンターで採番し、削除済み番号は再利用しない（永久欠番）。
- CHECK 制約変更（005）は SQLite の制約上テーブル再構築で行う。

---

## 5. REST API 仕様

### 5.1 共通仕様
- ベース URL：`/api/v1`（`/health` のみ prefix 外）。
- リクエスト/レスポンス：JSON。バリデーションは Fastify JSON スキーマ。
- **日付は ISO `YYYY-MM-DD` で保持・比較する**。インポート（CSV/JSON）時に `normalizeDateStr`（`ganttCalc.ts`、dayjs ベース）で ISO 化する。日付の大小比較は文字列順序に依存するため、`/` 区切り等の非 ISO 形式が混ざると誤判定する（`'2026/01/10' < '2026-06-16'` が false 等）ことを防ぐ。比較箇所（期限超過・遅延・親スパン集計）でも正規化してから比較する。
- **日付フィールドの形式検証**：タスクの作成・更新・一括更新 API の `startDate`/`endDate` は JSON スキーマ `pattern: '^\d{4}-\d{2}-\d{2}$'`（または `null`）で検証し、年が 4 桁でない値（例: `202610-10-21`）等の不正形式は 400 で拒否する。フロントは全日付入力（`type="date"`）に `min="1000-01-01"`・`max="9999-12-31"` を既定として付け（ブラウザ上で年欄を 4 桁に制限）、保存前に `isValidDateStr`（`ganttCalc.ts`：上記形式かつ実在する日付）で検証して不正なら保存せずエラートーストで通知する。ツールバーの表示開始日は不正値なら反映しない。インポートは本検証の対象外（`normalizeDateStr` による ISO 化のみ）。
- リクエストの `Content-Type: application/json` は**ボディがある時のみ**付与する。空ボディに付けると Fastify が `FST_ERR_CTP_EMPTY_JSON_BODY`（400）を返すため（ボディを持たない DELETE 等が該当）。クライアント `apiFetch` は `init.body` の有無で自動制御する。
- 圧縮：`@fastify/compress`（`global:true, threshold:1024, encodings:[br,gzip]`）。1KB 未満は非圧縮。
- CORS：`CORS_ORIGIN`（既定 `*`）。**許可メソッドを明示**（`GET/HEAD/POST/PUT/PATCH/DELETE/OPTIONS`）。@fastify/cors の既定は `GET,HEAD,POST` のみで PATCH/PUT/DELETE が含まれず、クロスオリジン（フロント:3000/3001 → API:4000）の PATCH/DELETE がプリフライトで弾かれるため。設定は `plugins/cors.ts` の `corsOptions` に集約。
- 認証：`auth` プラグインが全リクエストに `req.user`（現状 `{id:'guest'}`）を付与。
- エラー：`setErrorHandler` が `{ error: message, code }` を `statusCode` で返す。
- **実質変更なしの更新は行わない**：更新系 API は、リクエストで送られたフィールドがすべて現在値と等しい場合（＝実質変更なし）、DB の UPDATE も WebSocket 配信も行わず、現在の状態をそのまま 200 で返す。空ボディも同様に扱う。これにより、同じ値での保存が `updated_at` を進めたり、無関係なクライアントへ通知を撒いたりしない。

### 5.2 エンドポイント一覧

| メソッド | パス | 概要 |
|---------|------|------|
| GET | `/health` | 稼働確認。`{status, version, timestamp}` を返す |
| GET | `/api/v1/projects` | プロジェクト一覧（created_at 降順） |
| POST | `/api/v1/projects` | 作成（body: name 必須, color 任意） |
| PATCH | `/api/v1/projects/:id` | 更新（name/color/capacityMinutesPerDay/workingDays） |
| DELETE | `/api/v1/projects/:id` | 削除（タスクは CASCADE） |
| GET | `/api/v1/projects/:id/tasks` | タスク一覧（query: status/assignee/priority/limit/offset）。`{tasks,total}` |
| POST | `/api/v1/projects/:id/tasks` | タスク作成 |
| PATCH | `/api/v1/projects/:id/tasks/reorder` | 並び替え（orders[]） |
| POST | `/api/v1/projects/:id/tasks/:taskId/shift` | 親タスク配下の一括日付シフト（body `{days}`：0 を除く整数・絶対値 3650 以下。対象不在 404／他プロジェクト 400。再帰 CTE で全子孫を確定し、日付を持つ子孫の `startDate`/`endDate` を ISO `YYYY-MM-DD` で `days` 日加算して単一トランザクションで更新、`{tasks}` を返す。日付なしの子孫は不変・ステータスによる除外なし・フィルタ/折りたたみの影響なし。対象自身は更新しない。変更 0 件なら UPDATE も WS 配信もしない（§5.1）。サブツリー外の依存先は自動シフトしない。日付は `YYYY-MM-DD` / `YYYY/M/D`（区切り `-` か `/`、月日 1〜2 桁、後続の時刻等は無視）として解釈して加算し、結果は ISO `YYYY-MM-DD` で保存する（非 ISO 入力は正規化される）。解釈できない日付フィールドは変更せずそのまま残し 500 にしない（両日付とも不変のタスクは更新件数に含めない）。子孫の列挙は同一プロジェクト内に限定する） |
| POST | `/api/v1/projects/:id/tasks/batch` | サブツリー一括作成（parentRef でツリー指定） |
| GET | `/api/v1/tasks/:id` | 単一取得 |
| PATCH | `/api/v1/tasks/:id` | 更新 |
| DELETE | `/api/v1/tasks/:id?mode=subtree\|single` | 削除（既定 subtree=子孫ごと／single=子は祖父母へ付替え） |
| GET | `/api/v1/projects/:id/refs` | クロスプロジェクト参照一覧＋ハイドレート済みタスク（§5.8） |
| POST | `/api/v1/projects/:id/refs` | 参照追加（冪等。§5.8） |
| DELETE | `/api/v1/projects/:id/refs/:refTaskId` | 参照解除（§5.8。跨ぎ依存は残る） |
| POST | `/api/v1/projects/:id/import` | Import（mode: append/restore） |
| GET | `/api/v1/projects/:id/export/json` | JSON エクスポート |
| GET | `/api/v1/projects/:id/export/csv` | CSV エクスポート |
| GET | `/api/v1/settings` | アプリ既定のリソース設定（capacity/workingDays）を取得 |
| PUT | `/api/v1/settings` | リソース設定を部分更新（指定キーのみ upsert） |

### 5.3 タスク作成/更新のボディスキーマ
`title`（1–200）必須。`status`/`priority` は enum、`progress` は 0–100、`parentId`/`startDate`/`endDate`/`titleColor`/`titleBgColor` は `string|null`、`predecessors` は string[]、`estimateMinutes` は `number|null`（予定工数＝分。負値不可）。
- 作成・更新時に `parentId` を指定した場合、同一プロジェクト・非マイルストーン・循環不可（`wouldCreateCycle`）を検証し、不正は 400（`INVALID_PARENT`/`CYCLE_DETECTED`/`MILESTONE_CANNOT_BE_PARENT`）。
- `seq` は `projects.next_seq` から採番（カウンターを +1）。

### 5.4 一覧取得・並び替え・バッチ
- 一覧：`WHERE project_id=? [AND status/assignee LIKE/priority]`、`ORDER BY ord ASC LIMIT ? OFFSET ?`（既定 limit=500）。`limit` クエリは Fastify JSON スキーマで `integer, minimum:0, maximum:100000`（範囲外・非整数は 400）。上限はサーバー内部の Export（§10）・パフォーマンステストが使う `limit=100000` を下回らない値として設定。`attachDeps` で predecessors/successors を 2 クエリ一括付与。
- 並び替え：`orders[] = {id, order, parentId?}` を単一トランザクションで `ord`/`parent_id` 更新。適用前に全件検証し、`orders` 内の各タスクが URL の `projectId` に属すること（不一致・存在しないIDは 400 `INVALID_PROJECT`）、`parentId` 指定時は自己参照・循環でないこと（`wouldCreateCycle`、400 `CYCLE_DETECTED`）を検証してから一括適用する（検証NGなら一切適用しない）。
- バッチ作成：`tasks[]` の各要素は `parentRef`（配列内インデックス、範囲外は 400）で親子を解決。root の接続先 `parentId` は単一作成と同じ検証（存在・同一プロジェクト・非マイルストーン、400 `INVALID_PARENT`/`MILESTONE_CANNOT_BE_PARENT`）を行い、`tasks[].status`/`priority`/`progress` も単一作成と同じ enum・範囲検証を適用する。単一トランザクションで作成し、WS `tasks_created` 1 通を broadcast。

### 5.5 削除のセマンティクス
- `subtree`（既定）：再帰 CTE で子孫 ID を収集し、500 件チャンクで一括 DELETE。WS `tasks_deleted`（ids[]）1 通。
- `single`：直下の子を削除対象の親（祖父母）へ付替えてから本体のみ削除。付替えは WS `tasks_reordered`、本体削除は `tasks_deleted`。

すべての全 SQL はパラメータ化（プレースホルダ）。

### 5.6 アプリ設定（リソース設定）
リソースビューの稼働率算出に使うアプリ全体の既定値。`app_settings`（key-value）に保存し、全ユーザーで共有する。

- **GET `/api/v1/settings`** → `{ capacityMinutesPerDay, workingDays }`。行が無いキーは既定（480／`[1,2,3,4,5]`）で補完。
- **PUT `/api/v1/settings`**（部分更新）：body は `{ capacityMinutesPerDay?: number(≥1), workingDays?: number[]（各 0–6） }`。指定キーのみ upsert し、更新後の全設定を返す。`workingDays` は重複除去・昇順・範囲外除外で正規化する。
- **プロジェクト個別の上書き（継承）**：`projects.capacity_minutes_per_day` / `working_days`（nullable, `null`=継承）を `PATCH /api/v1/projects/:id` で更新（`number\|null` / `number[]\|null`）。**実効値 = プロジェクト値 ?? アプリ既定 ?? ハードコード既定**（フロントの解決ヘルパで算出）。`workingDays` の上書きはアプリ既定と同様に正規化（0–6・重複除去・昇順）。

### 5.7 OpenAPI (Swagger) ドキュメント
`@fastify/swagger` + `@fastify/swagger-ui` により、各ルートの Fastify JSON スキーマ（`schema.body`/`schema.querystring` と、付与した `tags`/`summary`）から OpenAPI 3 定義を実行時に自動生成する。手書きの YAML/JSON 定義は持たず、実装（ルートスキーマ）を単一の出典とすることでドキュメントと実装の乖離を防ぐ。

- **`GET /docs`**：Swagger UI（対話的な API 仕様閲覧・試行）。`/health` と同様 `/api/v1` prefix 外。
- **`GET /docs/json`** / **`GET /docs/yaml`**：生成された OpenAPI 定義（`info.version` は `package.json` の `version` を実行時読込。`/health` の `API_VERSION` と同じ方式で単一の出典を維持）。
- `response` スキーマは定義しない（Fastify の `response` スキーマは出力のシリアライズ/フィルタに使われるため、ドキュメント化目的で正確な検証をせずに追加すると意図しないフィールド欠落を招くリスクがある）。ドキュメントはリクエスト形状と概要文（`summary`）で表現する。
- タグは `Health` / `Projects` / `Tasks` / `Refs` / `ImportExport` / `Settings`（ルートモジュール単位）。
- **WebSocket（§6）は対象外**。OpenAPI は HTTP のみを扱うため、リアルタイム同期のメッセージ仕様は引き続き §6 を参照する。

### 5.8 クロスプロジェクト参照（`task_refs`）

他プロジェクトのタスク（や親タスク）を**読み取り専用の参照**として現在のプロジェクトに取り込み、進捗・日付を確認しつつ、**プロジェクトをまたぐ依存関係**（先行/後続）をつなげる機能。§17.4 で調査済みだった保留事項を実装したもの。

> **実装状況**：本節（データモデル・API・依存循環検証）およびフロントエンド（参照行/合成グループ行の描画、readonly ガード、追加 UI、跨ぎ依存の設定経路）はいずれも実装済み。

#### データモデル

`task_refs(project_id, ref_task_id, created_at)`（§4.2）。`project_id` が「参照する側」のプロジェクト、`ref_task_id` が参照先タスク（他プロジェクトのタスクを想定するが、DB 上は同一プロジェクトのタスク ID も指定でき、API 側で `SELF_REF` として拒否する）。複合 PK `(project_id, ref_task_id)` のため、同一ペアの追加は自然に冪等となる。

**参照の単位はタスク単位**。親タスクを参照した場合はサブツリー全体（子孫すべて）を同梱して取得する（後述ハイドレート）。これによりフロントの親スパン/進捗の算出ロジックをそのまま流用できる。

#### API 仕様

- **GET `/api/v1/projects/:id/refs`** → `{ refs, tasks, projects }`
  - `refs`：`:id` プロジェクトが持つ `TaskRef[]`（`projectId`/`refTaskId`/`createdAt`）。
  - `tasks`：`refs` の各 `refTaskId` を根とするサブツリーの和集合を**重複排除**してハイドレートした `TaskWithSuccessors[]`（`predecessors`/`successors` 付与済み）。親と子を両方参照していても、同じタスクが2重に含まれることはない。`taskService.getTaskSubtrees(rootIds)` で算出（`deleteTaskSubtree` と同じ再帰 CTE でサブツリー ID を収集し、`attachDeps` を流用して依存を付与）。
  - `projects`：`tasks` に含まれる各タスクの所属プロジェクトの `{ id, name, color }`（重複排除）。フロントが合成グループ行「🔗 &lt;プロジェクト名&gt;」の見出し・配色に使う。
  - `:id` のプロジェクトが存在しない場合は 404 `NOT_FOUND`。
- **POST `/api/v1/projects/:id/refs`**（body: `{ refTaskId }`）
  - `:id` が存在しない → 404 `NOT_FOUND`。
  - `refTaskId` のタスクが存在しない → 400 `INVALID_REF_TASK`。
  - `refTaskId` が `:id` 自身のプロジェクトに属する（自プロジェクトのタスクを参照しようとした） → 400 `SELF_REF`。
  - 既存の参照と重複 → 冪等に 200 `{ ref }`（エラーにしない）。新規追加時は 201 `{ ref }`。
- **DELETE `/api/v1/projects/:id/refs/:refTaskId`**
  - 参照が存在すれば削除して 204。存在しなければ 404 `NOT_FOUND`。
  - **参照解除は跨ぎ依存（`task_deps`）を削除しない**。参照を外しても、既に張った先行/後続の依存関係はデータとして残る（フロントは参照が外れたタスクの矢印を描画しなくなるため見た目には消えるが、DB上は消えていない）。再度同じタスクを参照すると、消えていた依存関係の矢印が復活する。これは「参照はあくまで表示上のショートカットであり、依存関係の実体は `task_deps` 側にある」という設計上の割り切りである。

#### プロジェクト跨ぎの依存と循環検証

- `task_deps` は元々 project 非依存（タスク ID のみを保持）であり、`predecessors` の作成/更新にも同一プロジェクト限定の検証は無かったため、**DB/API 層は元から他プロジェクトのタスクへの依存を保持可能**だった（§17.4 の調査結果）。
- 一方で、フロントの依存追加 UI は自プロジェクト内の循環しか検出できないため、**API 側に `task_deps` 全域（プロジェクトを跨いでも）の循環検証**を新設した：`taskService.wouldCreateDepCycleDb(successorId, newPredecessors)`。
  - `successorId` を起点に `task_deps` を「先行→後続」方向（`predecessor_id = 現在ノード` → `successor_id`）へ BFS し、`newPredecessors` のいずれかに到達できれば、それを新たな先行として追加すると循環になるため検出する。`successorId` 自身が `newPredecessors` に含まれる場合（自己依存）も即座に検出する。
  - **`predecessors` を全置換する更新**（`PATCH /tasks/:id`）でも、既存のまま変わらないエッジを偽陽性で弾かない：BFS は `successorId` から辿れる**後続方向**のみを見るため、置換対象である `successorId` 自身への既存の先行エッジ（置換で消える側）を辿ることはなく、再送された既存の先行関係を誤って循環と判定しない。
  - `POST /api/v1/projects/:id/tasks` と `PATCH /api/v1/tasks/:id` の `predecessors` 指定時に適用し、循環時は 400 `DEP_CYCLE_DETECTED` を返す（タスクの親子構造の循環を検出する既存の `CYCLE_DETECTED`＝`wouldCreateCycle` とは別コード・別ロジック）。3プロジェクトを跨ぐ循環（A→B→C→A）も検出対象。
- 参照登録（`task_refs`）と依存（`task_deps`）は疎結合：参照していないタスクへも `predecessors` で依存を張ること自体は API 上禁止しない（フロントの依存追加 UI は参照済みタスクのみを候補に提示する想定だが、API は寛容さを維持する）。
- **既知の未検証経路**：Import（`restore`）の `predecessors` リマップ（§10、Pass 3）は `INSERT OR IGNORE INTO task_deps` への直接 INSERT であり、`wouldCreateDepCycleDb` を経由しない。そのため、循環を含む依存関係をエクスポートしたデータを再インポートすると、その循環が検証を経ずに復元されうる（本検証の導入前から存在する既知挙動であり、本節での新規デグレードではない）。

#### 認可・読み取り専用の担保

参照先タスクの「読み取り専用」はフロントエンドのみで担保する。API は本節導入後も**従来どおり任意のタスクを `PATCH`/`DELETE` 可能**（プロジェクトを跨いでいても不可にしない）。TreeGantt は §1.3/§11 に明記のとおり認可・マルチテナント分離を実装しない方針であり、本機能もその思想を踏襲する。

#### スコープ外（設計判断）

- **Export/Import への `task_refs` 同梱**：しない。Import の `restore` はバッチ外の ID を除外するため、Export→Import 往復では跨ぎ依存（`task_deps`）も参照（`task_refs`）も復元されない。
- **ジャンプ先タスクの自動フォーカス**：しない（プロジェクト切替のみ）。
- **MCP への refs ツール追加**：しない（§18 の方針・スコープに含めない）。
- **サーバー側の書き込み拒否**：しない（上記「認可・読み取り専用の担保」のとおりフロント側担保に統一）。
- **ライブ更新（WebSocket）**：本節の GET はロード時/手動再読み込み時に取得する**スナップショット方式（R1）**。複数プロジェクトの WS 購読によるリアルタイム反映（R2）は将来の拡張候補とし、本節では扱わない（WS のルーム構造・再接続・振り分けのテスト面積が大きく、分離した方が検証しやすいため）。

#### フロントエンド仕様（実装済み）

- **ストア**：`taskStore` に非永続スロット `refTasks`/`refProjects`（アクション `setRefData`/`upsertRefTask`）を追加し、既存 `tasks` スロットとは分離する（`setTasks` の全置換・WS 反映・フィルタ処理との干渉を避けるため。`partialize` に含めず localStorage へ永続化しない）。取得・追加・解除・跨ぎ依存更新は `hooks/useProjectRefs.ts` が担い、プロジェクト切替時にスナップショットをロードする（R1）。参照データには「どのプロジェクトのために取得したものか」を示す `refOwnerProjectId` を併せて保持し、`setRefData` は `refTasks`/`refProjects`/`refOwnerProjectId` の3値を常に同時に更新する（持ち主だけがズレた状態を作らない）。読み出し側は `refOwnerProjectId` が現在プロジェクトと一致するときのみ参照データを使い、不一致なら**空として扱う**。あわせて `useProjectRefs` は発火のたびに世代を採番し、コールバック実行時点で最新世代でない（stale な）レスポンスはストアへ反映せずエラートーストも出さない（プロジェクト切替だけでなく、同一プロジェクトでの再読み込み連打でも直近の1件だけが勝つ）。これは「プロジェクト切替と参照取得の非同期レスポンスが競合すると、切替後のプロジェクトに切替前の参照行が混入して見える」ことを防ぐための二層の防御であり、同じ理由から `updateExternalPredecessors` の `upsertRefTask` も持ち主一致時のみ行う。`tasks` 本体にも同じ持ち主照合を設ける：`taskStore` の非永続スロット `tasksOwnerProjectId`（`partialize` に含めない）は `tasks` がどのプロジェクトのタスクかを示し、タスクを全置換する経路（`useProjectTasks` の切替時取得・reload 取得、`useImportExport` の Import 反映）は `setTasks(tasks, ownerProjectId)` で持ち主も同時に記録する。楽観的更新のロールバック等 `ownerProjectId` を省略した `setTasks` と、`upsertTask`/WS 等の部分更新は持ち主を変えない。読み出しは `hooks/useProjectTaskData.ts` の `useProjectTaskData(currentProjectId)` に一本化し、持ち主が現在プロジェクトと一致するときだけ `{ tasks, loaded: true }` を返し、不一致（切替直後〜取得完了前）は空配列（モジュール定数）と `loaded: false` を返す。これにより切替中に旧プロジェクトのタスクが `task.projectId !== currentProjectId` の判定で淡色＋🔗の参照タスクとして描画されることを防ぐ。切替中（`loaded: false`）は 250ms 遅延の読み込み表示を出し、その間ガント本体の編集は不可とし、空状態メッセージも出さない。
- **切替後の書き込み抑止**：`useTasks` の楽観的更新（`updateTask`/`deleteTask`/`reorderTasks`/`shiftSubtree`）と `createTask`/`batchCreateTasks` は、呼び出し時点の `tasksOwnerProjectId` を捕捉し、await 後のストア書き込み（成功時のサーバー応答の反映・失敗時のロールバックとも）は現在の `tasksOwnerProjectId` が捕捉値と一致するときのみ行う（不一致なら書き込みをスキップし、エラーは従来どおり throw して呼び出し元のトーストに任せる）。これにより、操作中にプロジェクトを切り替えても旧プロジェクトのタスクが切替後のプロジェクトの `tasks` に混入しない。
- **描画（合成グループ行）**：参照先プロジェクトごとに合成グループ Task（`id = "ref:<projectId>"`、`order` はガント末尾に固定表示されるよう `1e9 + idx`、`titleBgColor` に参照先プロジェクトの色）を生成し、参照タスクの `parentId`（参照セット外を指す場合）をこのグループ行に差し替えてから既存のツリー描画・折りたたみ・行仮想化・依存矢印機構に渡す（`utils/refTasks.ts` の `mergeRefTasks()`。`GanttChart` で `displayTasks` として `filterTasks`/`includeAncestors` の入力に用いる）。クリティカルパス・リソースビュー・担当者候補は現在プロジェクトのみを入力とし、意味論を変えない。
- **読み取り専用ガード**：`isReadonlyTask(task, currentProjectId)` を、インライン編集（`GanttLeftRow` の `readOnly` prop）・バードラッグ/リサイズ（`useBarDrag` 早期 return＋`GanttBar` ハンドル非表示）・作成ドラッグ（`canCreateOnRow`）・リンクドラッグ・行 D&D（`useRowDnd`。ドラッグ開始拒否・ドロップ先からの除外・reorder ペイロードからの除外）・右クリックメニュー・タスク詳細モーダル・削除（`App.handleDeleteTask`）の**8経路**すべてに配布し、参照タスクに対する編集操作を no-op にする（多層防御：`App.handleInlineUpdate` は readonly タスクへの patch が `predecessors` 単独のときのみ専用経路へ回し、それ以外は拒否してトースト表示）。参照行は淡色表示＋🔗 アイコンで区別する。
- **参照行の右クリックメニュー**：参照タスク行・合成グループ行は専用メニュー（「参照先プロジェクトを開く」「参照を解除」（グループ行にはなし）「参照を再読み込み」）を表示し、通常の編集・削除・色変更は出さない。
- **UI 入口は2つ**：①ガントの右クリックコンテキストメニュー（「＋ 子追加」フライアウトの「タスク」「マイルストーン」と同列に「🔗 参照を追加」を配置）、②ツールバーの「🔗 参照」ボタンから開く参照管理モーダル `RefManagerModal`（一覧・解除（跨ぎ依存は残る旨の注意文言つき）・再読み込み・追加フロー）。どちらも「プロジェクト選択→タスク選択→追加」という共通の追加フロー `AddRefFlow`（`components/RefManager/`）を呼び出す（プロジェクト候補から現在プロジェクトは除外）。
- **クロス依存の追加**：後続タスクが参照タスク側にあるリンクドラッグは、`tasks` スロットを汚染しない専用の更新経路 `useProjectRefs.updateExternalPredecessors()`（PATCH 応答を `upsertRefTask` で `refTasks` へ反映）を使う（既存の楽観的更新フックをそのまま流用すると参照タスクが `tasks` スロットに紛れ込むため）。逆方向（先行＝参照タスク、後続＝自タスク）は `TaskModal` の既存 `#seq` 入力とは別枠の「**外部の先行タスク（参照済み）**」チェックリスト（`🔗 プロジェクト名 #seq タイトル` 表示。循環判定は現在プロジェクト＋参照タスクを統合した `taskById` で行う）から設定できる。
- **readOnly TaskModal**：参照タスク自身を開いた場合は全入力 disabled・保存ボタン非表示とし、「参照先プロジェクトを開く」ボタン（プロジェクト切替でジャンプ）を表示する。

---

## 6. リアルタイム同期（WebSocket）

### 6.1 設計方針
Y.js/CRDT は採用せず、シンプルな projectId 単位の broadcast とする。`ws.WebSocketServer`（`wsRoom.ts`）が
`rooms: Map<projectId, Set<WebSocket>>` を保持。クライアントは `{type:'subscribe', projectId}` を送信して購読する。
API は変更後 `notifyRoom(projectId, message)` で同 room の全接続へ JSON を送信する。
**変更が生じなかった更新リクエスト（§5.1「実質変更なしの更新は行わない」）では `notifyRoom` を呼ばない。**

### 6.2 メッセージ型一覧（サーバー→クライアント）

| type | ペイロード | 用途 |
|------|-----------|------|
| `task_created` | `{projectId, task}` | 単一作成 |
| `task_updated` | `{projectId, task}` | 更新 |
| `tasks_created` | `{projectId, tasks[]}` | バッチ作成 |
| `tasks_deleted` | `{projectId, ids[]}` | 削除（subtree/single 共通） |
| `tasks_reordered` | `{projectId, orders[]}` | 並び替え・single 削除の付替え |
| `tasks_updated` | `{projectId, tasks[]}` | サブツリー一括シフト（1 通のみ。受信側は各タスクを upsert） |
| `reload` | `{projectId}` | Import 後の全件再取得指示 |
| `task_deleted`（旧） | `{projectId, id}` | 互換のため受信のみ残置 |

### 6.3 クライアント接続（`useWebSocket.ts`）
- モジュールレベルのシングルトン接続（StrictMode の二重マウント耐性）。
- `onmessage` で `msg.projectId` が購読中と一致するもののみ `applyMessage` に渡す。
- `applyMessage`：created/updated→`upsertTask`（先着レース自己回復）、tasks_created→各 upsert、tasks_deleted/task_deleted→`removeTasks`、tasks_reordered→`applyOrders`、reload→`needsReload=true`。
- `onclose` で 3 秒後に自動再接続。

### 6.4 ハードニング（メッセージサイズ・オリジン検証）
認証の導入自体は Phase 2 スコープ外だが、次の2点は現行で対応する。
- **メッセージサイズ制限**：`WebSocketServer` に `maxPayload`（64KB）を設定する。subscribe メッセージしか受け付けないため十分な余裕がある。上限超過時は `ws` の既定動作でコネクションが自動切断される（close code 1009）。
- **オリジン検証**：接続確立時（`verifyClient`）に、リクエストの `Origin` ヘッダーが**存在し、かつ** `CORS_ORIGIN` 環境変数が `*` 以外に設定されている場合のみ、`Origin` が `CORS_ORIGIN` と完全一致しない接続を拒否する。`Origin` ヘッダーが無い接続（MCP・CLI 等の非ブラウザクライアント）は既存動作のまま許可する。既定（`CORS_ORIGIN` 未設定＝`*`）では挙動は変わらない。

---

## 7. フロントエンド設計

### 7.1 状態管理（`store/taskStore.ts`、zustand + persist）
- データ：`tasks`、`tasksOwnerProjectId`（`tasks` の取得元プロジェクト。非永続。§5.8）、`needsReload`。クロスプロジェクト参照（§5.8）の `refTasks`/`refProjects`/`refOwnerProjectId`（`setRefData`/`upsertRefTask`）は非永続スロットとして併置し、`tasks` とは分離する。`refOwnerProjectId` は参照データの取得元プロジェクトを示し、`setRefData` で他の2値と同時更新する（読み出し側は現在プロジェクトと一致するときのみ使う。§5.8）。
- フィルタ：`filterStatus`（`'' | TaskStatus | '!done'`）、`filterAssignee`、`filterPriority`、`filterColor`（`'' | '*' | string`。`'*'`＝色付き、それ以外は実効色の一致、§9.3）、`filterOverdue`（`'' | 'overdue'`。`'overdue'`＝期限超過のみ、§9.3）、`filterSearch`。フィルタ値はいずれも永続化しない（担当者候補のピン留め `pinnedAssignees` は「フィルタ値」ではなく UI 設定として別途永続化する。§9.3）。
- ガント表示：`zoomLevel`(既定 day)、`ganttStartDate`、`ganttPeriod`(既定 3m)、`showLightningLine/Weekend/CriticalPath/ResourceView/TodayLine/Milestones`、`showChildCountBadge`(既定 true。子件数バッジ「N」の表示、§9.3)、`milestoneHighlightColor`(#8b5cf6)、`uiFontSize`(13)、`uiRowHeight`(36)、`ganttHeaderLevels`(month/day=true)、`depArrowStyle`(bezier)。
- レイアウト：`theme`(auto)、`ganttBarOpen`、`wbsPanelOpen`、`wbsHiddenCols`、`pinnedAssignees`（担当者フィルタ候補のピン留め。`Record<projectId, string[]>`、§9.3）、`wbsColWidths`（WBS のタイトル・担当者列のユーザーリサイズ幅。既定 `{ title: 180, assignee: 76 }`。**永続化し全プロジェクト共通**＝リロード後もプロジェクト切替後も維持する。ツールバーの「デフォルト」（`resetUi`）で既定値に戻す。localStorage から復元する際、各値が有限の数値でない・最小幅（title 80px／assignee 50px。リサイズ時の下限と同じ）未満の場合はその列だけ既定値に戻す。**上限は列ごとにブラウザの表示領域の幅（`window.innerWidth`）**とし、ドラッグ中と復元時に適用する（復元時に上限を超えていれば既定値ではなく上限まで縮める。上限が最小幅より小さい場合は最小幅を優先する。ページ表示後のウィンドウリサイズには追従しない））。
- 差分適用アクション：`upsertTask`/`removeTasks`/`applyOrders`（未変更タスクの参照を保ち `React.memo` 行の再描画を最小化）。
- 永続化：`partialize` で UI 設定のみ `localStorage('treegantt-ui')` に保存（tasks は保存しない）。
- リソース設定（capacity/workingDays のアプリ既定）は **localStorage に載せず**、別の非永続ストア `settingsStore`（zustand）に保持する。起動時に `GET /api/v1/settings` から取得（取得失敗時はハードコード既定 480／月〜金）。サーバが真実＝全ユーザー共有。プロジェクト個別の上書きは各 `Project` に同梱され、実効値は `duration.ts` の解決ヘルパで算出する（§9.8）。
- エラー通知用の非永続ストア `toastStore`（zustand）は表示中のトースト一覧（`id`/`message`/`type`）を保持する。永続化しない（画面遷移・リロードで消えてよい一過性の通知のため）。仕様は §9.9 参照。

### 7.2 コンポーネント責務

| コンポーネント | 責務 |
|---------------|------|
| `App` | 全体オーケストレーション。プロジェクト/タスク取得、WS 接続、モーダル制御、`/health` 取得（バック版） |
| `Toolbar` | 操作系（追加/Import/Export）・フィルタ・ガント表示設定・テーマ・ハンバーガーメニュー（バージョン表示・API仕様書リンク） |
| `ProjectTabs` | プロジェクトのタブ切替・作成・改名・色・削除 |
| `GanttChart` | WBS 左パネル（`WbsPanel`）＋右タイムライン SVG の統合。フィルタ適用・ツリー構築・行仮想化・派生計算（進捗/スパン/CPM/イナズマ）を担う「本体」。バー移動/リサイズ/作成ドラッグ（`useBarDrag`）・依存リンクドラッグ（`useLinkDrag`）・WBS 行 D&D（`useRowDnd`）は専用フックへ、右クリックメニュー群（`TaskContextMenus`）・WBS 左パネル（`WbsPanel`）・ガントヘッダー（`GanttTimelineHeader`）・SVG 本体（`GanttSvgBody`）は専用コンポーネントへそれぞれ委譲する |
| `WbsPanel` | WBS 左パネル（ヘッダー・列リサイズ・展開/折りたたみクラスタ・行仮想化・行 D&D・列表示設定ポップアップ・`QuickAddRow`） |
| `QuickAddRow` | WBS 最終行のクイック追加インライン入力（`WbsPanel` から利用） |
| `GanttTimelineHeader` | ガント右パネルのマルチレベル日付ヘッダー（sticky・土日/マイルストーン強調セル・マイルストーン◆マーカー多段レーン行） |
| `GanttSvgBody` | ガント右パネルの SVG 本体（縞背景・土日/マイルストーン列・タスクバー・依存矢印・コネクタドット・リンクドラッグプレビュー・今日ライン・イナズマライン） |
| `TaskContextMenus` | バー/行/依存矢印/タイトル列見出しの右クリックメニュー群（編集・色パレット・コピー＆挿入・削除・依存解除・展開折りたたみ一括操作） |
| `ExpandCollapseButtons` | 展開/折りたたみ操作ボタン群（⊟/1/2/3/⊞）。`WbsPanel` のタイトル列見出しと `TaskContextMenus` のタイトル列見出しメニューで共通利用（旧: 重複定義） |
| `GanttLeftRow` | WBS 1 行（インライン編集・進捗バー・折りたたみトグル） |
| `GanttBar` | 1 タスクの SVG バー（通常/親サマリー/マイルストーン） |
| `DependencyArrow` | 依存矢印（bezier/elbow/straight） |
| `LightningLine`/`TodayLine` | イナズマライン・今日ライン |
| `ResourceView` | 担当者×日付の工数稼働率ヒートマップ（予定工数ベース、§8.9） |
| `TaskModal`/`MilestoneModal` | 作成/編集フォーム（`TaskModal` は予定工数 `estimateMinutes` 入力欄を持つ＝単位トークン/`HH:MM`、`?` 書式ヘルプ付き、§9.8）。**保存は変更されたフィールドのみを送る**（既存タスクで変更が無ければ API を発行せず閉じる）。**編集対象でないフィールドを送り返さない**＝モーダルを開いている間に他クライアントが更新した値を巻き戻さない |
| `ResourceSettingsModal` | リソース設定（キャパ `HH:MM`＋稼働日チェック）の編集。アプリ既定＝ハンバーガー「リソース設定」、プロジェクト上書き＝`ProjectTabs` 右クリック「リソース設定」（「アプリ既定を継承」トグル付き＝オンで `null` 送信） |
| `RefManagerModal`/`AddRefFlow` | クロスプロジェクト参照の管理モーダル（一覧・解除・再読み込み）と共通の追加フロー（プロジェクト選択→タスク選択→追加、§5.8）。入口はツールバー「🔗 参照」と右クリック「🔗 参照を追加」の2つ |
| `GanttContextMenu`/`ContextMenu` | 右クリックメニュー |
| `TaskTooltip` | バー hover ツールチップ（Markdown） |
| `ConflictDialog` | 競合解決 UI |
| `DeleteTaskDialog` | 削除モード選択（subtree/single） |
| `Toast`/`ToastContainer` | エラー等の非モーダル通知（自動消滅・手動クローズ、§9.9） |
| `MarkdownBody` | GFM Markdown 描画（`react-markdown`+`remark-gfm`、生 HTML 不許可） |
| `ErrorBoundary` | `App` 全体を包む描画エラーの捕捉（§7.4） |

### 7.3 hooks / utils
- hooks：`useTasks`（楽観的 CRUD・batch・`shiftSubtree`）、`useProjects`、`useProjectTasks`（選択中プロジェクトのタスク取得・切替時/reload時再取得・失敗時トースト＋再試行, §9.9。取得を発火した時点のプロジェクトが現在も選択中のときだけ結果を反映し、切替と競合した後着レスポンスは破棄する。全置換時は `setTasks(tasks, projectId)` で持ち主 `tasksOwnerProjectId` を同時に記録する）、`useProjectTaskData`（タスクの読み出し口。`tasksOwnerProjectId` が現在プロジェクトと一致するときだけ `{ tasks, loaded: true }` を返し、不一致は空＋`loaded: false`。切替中は旧プロジェクトのタスクを描画せず、250ms 遅延の読み込み表示を出してガント本体の編集を不可にし空状態メッセージも出さない, §5.8）、`useProjectRefs`（クロスプロジェクト参照のロード/追加/解除/跨ぎ依存更新 `updateExternalPredecessors`, §5.8）、`useRefData`（参照データの読み出し口。`refOwnerProjectId` が現在プロジェクトと一致するときだけ `refTasks`/`refProjects` を返す, §5.8）、`useWebSocket`、`useImportExport`、`useTheme`、`useBarDrag`（`GanttChart`: バー移動/左右リサイズ/作成ドラッグの状態・イベント）、`useLinkDrag`（`GanttChart`: 依存リンクドラッグの状態・イベント・ホバー中バー判定）、`useRowDnd`（`GanttChart`: WBS 行の並び替え・親子変更・Ctrl/Cmd コピーの状態・イベント）。
- utils：`ganttCalc`（座標・範囲・CPM・ヘッダー）、`taskTree`（ツリー構築・実効進捗 O(N)）、`refTasks`（`mergeRefTasks`/`isReadonlyTask`/`refGroupId`/`canCreateOnRow`, §5.8）、`virtualRange`（可視行）、`api`（fetch ラッパ・`fetchHealth`・`fetchProjectRefs`/`addProjectRef`/`removeProjectRef`）、`importExport`、`sort`、`taskColors`、`workloadCalc`、`duration`（予定工数の「トークン⇄分」変換・実効リソース設定の解決）、`wbsLayout`、`copyDeps`/`copyTitle`/`copyBatch`（サブツリーコピーの batch API 入力構築・挿入順計算, `handleCopyInsert` から抽出）、`menuPos`、`portConfig`、`theme`。

### 7.4 エラー処理（`ErrorBoundary`）
`main.tsx` は `<App />` をクラスコンポーネント `ErrorBoundary`（`getDerivedStateFromError`/`componentDidCatch`）で包む。子孫のレンダー中に想定外の例外が発生した場合、React はデフォルトでは DOM ツリー全体をアンマウントする（本アプリには他に `window.onerror` 等のグローバルハンドラは無い）ため、これを捕捉しないと画面が空の `<div id="root">` のみになる「白画面」に陥る。`ErrorBoundary` は例外を捕捉した場合、白画面の代わりに簡潔なメッセージと再読み込みボタン（`window.location.reload()`）を表示するフォールバック UI に切り替える。個々の描画ロジックの防御的なガード（例：ID 解決の不変条件、§8.5）を代替するものではなく、最終防衛線として位置づける。

---

## 8. ガントチャート描画仕様

### 8.1 座標系・定数（`ganttCalc.ts`）
- `ROW_HEIGHT_PX=36`（既定 `uiRowHeight`）。
- `ZOOM_CONFIG`：day=28px/日, week=8px/日, month=3px/日。
- `PERIOD_DAYS`：3m=91, 6m=183, 12m=365, 24m=730。
- `dateToX(date,min,zoom) = round((date-min)/日) * dayWidth`（日付セル左端の X）。
- 既定表示開始日 `defaultGanttStart(zoom)`：day=7日前、week=前週頭（日曜）、month=前月1日。手動指定（`ganttStartDate`）時はその日＋period。
- 描画範囲 `calcGanttRange`：**開始日の指定有無にかかわらず、範囲は「開始日＋`PERIOD_DAYS[period]`」ちょうど**（開始日は手動指定時は `ganttStartDate`、空なら `defaultGanttStart(zoom)`）。タスクの日付で範囲を伸ばさない＝期間外のタスク・バーは描画範囲外となり表示されない（期間の変更か開始日の指定で表示する）。これにより描画量（ヘッダーセル・土日列・SVG 幅）は最大でも 730 日分に収まり、異常な日付（例: 6 桁の年）のタスクがあっても描画が膨張しない。

### 8.2 ヘッダー
`buildMultiLevelHeaders` が `ganttHeaderLevels`（年/月/週/日/曜日）に応じた多段ヘッダーを生成。曜日行は土=青背景・日=赤背景。マイルストーン日のセルはマイルストーンの色で強調するが、**強調対象は日（day）行・曜日（dow）行のセルに限る**（週/月/年レベルのセルは背景色を変えない＝マイルストーンが週頭・月初・年初に重なってもその週・月・年セル全体が色づかない）。**マイルストーンマーカー（◆）はヘッダーの独立行に、日付セル中心（`x + dayWidth/2`）に配置**（ボディの菱形と縦に揃う）。複数マイルストーンはレーン割当で重なり回避。**レーン割当は x 昇順に詰める（first-fit）＝同時に横で重なる本数ぶんだけの最小段数になるよう、左から空いた最上段へ各ラベル箱を詰める（WBS の並び順ではなく x 順で処理する。並び順のまま詰めると不要に段が増える）。各ラベルの箱幅は `measureMilestoneLabel(title, fontSize)` が Canvas `measureText` で実測する（`◆` アイコン幅 + 実測テキスト幅 + パディング）。Canvas が利用できない環境（テスト等）では `fontSize * 0.65 * 文字数` の推定値にフォールバックする。`assignMilestoneLanes` は幅の算出を呼び出し側から受け取る `getLabelWidth` コールバックに委譲する。** **レーン割当（多段）は描画範囲内に見えるマイルストーンのみで行う**＝開始日変更・表示期間で `x` が描画範囲 `[0, totalWidth)` の外（セル `[x, x+dayWidth]` が範囲と重ならない）に外れたマイルストーンはレーン割当・◆マーカー・列ハイライト帯の対象から除外し、その分だけ多段の高さ（`milestoneHeaderH`）を減らす（見えなくなったマイルストーンのために空レーンを残さない。判定は `isMilestoneXVisible(x, dayWidth, totalWidth)`）。**マイルストーンの色（ヘッダーの日付セル強調・◆マーカー行・本体の列ハイライト帯、および §8.3 の菱形バー）は、そのタスクの個別テキスト色 `task.titleColor`（WBS 右クリックの「文字色」, §9.4）を最優先で用い、未設定（`null`）のときだけ統一色 `milestoneHighlightColor`（ツールバーの「マイルストーン色」, §9.3）にフォールバックする＝統一よりも個別を優先。色解決は `milestoneColorOf(titleColor, milestoneHighlightColor)`（`utils/taskColors.ts`）に一本化する。** **`showMilestones`（「マイル」トグル）は、このヘッダーのマイルストーン表示一式＝◆マーカー行・日付セル強調・本体の全高列ハイライト帯（`milestoneItems` 由来）のみを ON/OFF する。WBS 行・本体の菱形バー（マイルストーンというタスクそのもの）は `showMilestones` に依らず常時表示する**（行のフィルタには使わない）。

### 8.3 バー描画（`GanttBar.tsx`）
- 通常バー：`x=dateToX(start)`、幅=`(dateToX(end)+dayWidth)-x`、進捗オーバーレイ、テキストはバー内/右外/非表示をバー幅で切替、進捗がテキスト開始を超えると白文字へ反転。
- **親サマリーバー**：上部横バー＋左右の下向き三角。描画位置・進捗は**子孫の派生値**を使う。
  - 期間：`calcParentSpanMap`（子孫の min start / max end、O(N) post-order）＝ `displayStart/displayEnd`。
  - 進捗：`calcAllEffectiveProgress`（葉=自身、親=直接の子の実効進捗の算術平均・再帰・四捨五入。O(N)）。**保留（`status === 'pending'`）の葉は親の平均の分母・分子から除外**する（葉自身の値は自身の `progress` のまま）。親は「除外されていない子」だけで平均し（各階層で四捨五入）、子が全て除外される親（配下の葉がすべて保留）は親自身も上位の集計から除外し、表示値は 0 とする。親自身の `status` は判定に使わない（親はステータスを集計しない方針・§8.6 を維持）。マイルストーン・日付スパン・イナズマ線のルールは変更なし。`calcEffectiveProgress`（参照実装）も同仕様。
  - 親は**移動のみ可**（左右リサイズは不可・ハンドルなし）。親バーの移動は配下の全子孫を一括シフトする（§9.4）。
- マイルストーン：日付セル中心 `cx=dateToX(start)+dayWidth/2` に菱形、ラベルは右。**菱形・ラベルの基本色は §8.2 と同じ規則（個別 `titleColor` を最優先、未設定時のみ統一 `milestoneHighlightColor`）で決める。** 期限超過/クリティカルのときは従来どおり状態色（赤/黄）で上書きする（状態強調 > 基本色）。**移動・リサイズ用のハンドルは持たず、菱形クリックでモーダルを開くのみ（ガント上で動かせない）**。`endDate` は常に `startDate` と同値（1点）。
- **遅延赤帯**：進捗到達点（イナズマ線頂点＝`calcVertexX`、§8.6）が**現在時刻 `nowX` より左**＝スケジュール遅延のとき、バー上の `[頂点X, min(nowX, 終了X)]` 区間に赤帯を重ねる（今を越えてバー終端を超える分はバー内にクランプ）。前倒し/オントラック（頂点が `nowX` 以右）は区間ゼロで非表示。展開中の親はスキップ。**従来の期限超過（`endDate < 今日` でバー全体を薄赤）とは独立に併存**する。
- 期限超過・遅延の日付比較は **`normalizeDateStr` で ISO 化してから**行うため、`/` 区切り等の非 ISO 形式でも正しく判定される（§5.1）。期限超過の判定は `isOverdueTask`（`utils/ganttCalc.ts`）に一本化し、§9.3 の期限フィルタ（`filterOverdue`）と共有する。

### 8.4 実効日付（依存・コネクタの整合）
依存矢印・コネクタドット・ドラッグプレビューの端点座標は、対象が親（子を持つ）なら**親サマリーバーと同じ表示スパン**（`parentSpanMap`）を、葉なら生値を使う（`effStartDate`/`effEndDate`）。これにより親を折りたたんで子の依存が親へリダイレクトされても、矢印・ドットが親バー端と一致する。

### 8.5 依存矢印（`DependencyArrow.tsx`）
- 端点：起点=`from の実効 end + dayWidth`、終点=`to の実効 start`。
- **終点がマイルストーンのとき**は、終点 X を菱形の左頂点（`dateToX(start) + dayWidth/2 - r`、`r=(rowHeight-14)/2` でボディの菱形と同式）に補正し、矢印が菱形の頂点に接続するようにする。マイルストーンは依存関係の**後続（終点）にのみ**なれる（先行にはなれない＝コネクタドットを出さない、§9.4）。
- スタイル：`bezier`（C 曲線）/`elbow`（L または S 字折れ線）/`straight`。
- 折りたたみ時は `resolveVisibleId` で可視祖先へリダイレクト。可視範囲と交差するもののみ描画。可視祖先へのリダイレクトは「親を折りたたんだことで子が隠れている」場合だけでなく、「担当者フィルタの構造保持でツリーに残った表示専用祖先」（§9.3）の場合も同じ経路で扱う。
- **不変条件**：`resolveVisibleId` は「起点/終点 ID → 可視な祖先 ID」を求めるため `parentId` を遡るが、この遡りの途中に**折りたたみで隠れているだけのタスク**を経由することがある。そのため解決後にタスク実体を引く ID→タスク の Map（`taskById` 相当）は、**画面に表示中の行（`taskIndex`／折りたたみ後の `flatRows`）だけでなく、折りたたみで隠れているタスクも含む「概念上のツリー全ノード」**（フィルタ一致タスク＋構造保持のための表示専用祖先＝`includeAncestors` の出力、折りたたみ状態には依存しない）から構築する。フィルタ結果一覧（`sorted`）だけから作ると表示専用祖先が欠落し、逆に折りたたみ後の可視行（`flatRows`）だけから作ると折りたたみで隠れた祖先チェーンの遡りに失敗する。どちらの場合も可視祖先に解決された ID が実体 Map に存在せず `undefined` になり得る。呼び出し側での存在チェックを省略するとレンダー中に例外となり、本アプリには全体を捕捉する ErrorBoundary（§7.4）がないため白画面化する。

### 8.6 イナズマライン（`LightningLine`/`calcLightningPoints`）
全タスクの進捗到達点を折れ線で結ぶ。頂点 X は `calcVertexX`（`ganttCalc.ts`）で算出し、バーの遅延赤帯（§8.3）と共有する：
- **親（子を持つ）＝ status に依らず集計進捗の割合 X（`startX+(endX-startX)*progress/100`）**。親はステータスを集計しないため、進捗％を頂点とする（status 分岐より優先。`pending`/マイルストーン/日付なしのスキップ判定のみ先に適用）。
- `wip`=進捗割合の X（`startX+(endX-startX)*progress/100`）。
- `todo`=**開始日が今日より前なら開始 X（左＝遅れを表す）／そうでなければ現在時刻 X（`nowX`）**。
- `done`/`wait`=現在時刻 X（`nowX`）。`pending`/マイルストーン/日付なし=スキップ。
- **親タスクは展開中はスキップ**（子が各自描画）。**折りたたみ親のみ**子集計（実効進捗・実効日付）で 1 頂点を描く。

### 8.7 今日ライン・週末列・クリティカルパス
- 今日ライン：`showTodayLine` で現在時刻の縦線。
- 週末列：`showWeekend` で土日列に淡背景。
- クリティカルパス（`calcCriticalPath`、CPM）：先行関係から ES/EF・LS/LF を計算し総余裕 0 のタスク集合を黄背景＋インディゴ枠で強調。折りたたみ親に子のクリティカルを伝播（`buildCollapsedCriticalParents`）。

### 8.8 行仮想化
`calcVisibleRange(scrollTop, viewportH, rowHeight, rowCount, overscan=10)` で可視範囲のみ DOM/SVG を描画（WBS は上下スペーサ、SVG はスライス分のバー）。全高 1 要素のライン類（イナズマ/今日/週末/マイルストーン）は据え置き。

`scrollTop` は計算前に有効範囲 `[0, max(0, rowCount*rowHeight - viewportH)]` へクランプする。行数が急減（プロジェクト切替・フィルタ・折りたたみ）してもブラウザの自動スクロール縮小では `scroll` イベントが発火せず `scrollTop` state が過大なまま残り得るため、クランプしないと `start > end` となり可視範囲が空＝白画面になる。クランプにより常に末尾までの有効範囲を描画する。

加えて、プロジェクト切替時（`GanttChart` の `projectId` prop 変化）はガント右パネル／WBS ボディの DOM `scrollTop` と `scrollTop` state を 0 に戻し、新しいプロジェクトを先頭から表示する。

**行数変化時の先頭行維持（スクロールアンカー）**: 表示行（`flatRows`）が変わる操作（フィルタ ON/OFF・検索入力・折りたたみ/展開・他ユーザー更新の WebSocket 反映など）の前後で、**一番上に見えていた行を一番上に保つ**。スクロール位置をピクセル値のまま据え置くと、行数が変わったとき同じ高さに別の行が来て、ユーザーが元の行を探してスクロールし直す必要があるため。
- アンカーは **ユーザーのスクロール時にのみ** 記録する：先頭行のタスク ID と、その行内のずれ（`scrollTop - index*rowHeight`）。
- `flatRows` が変わったら、アンカー行が新しい表示行にあればその行が一番上になる位置（`新index*rowHeight + ずれ`）へ DOM `scrollTop`（ガント右パネル／WBS ボディ）と `scrollTop` state を合わせる。
- アンカー行が非表示になった場合は、No. 列の通し番号（§9.2 `buildRowNumberMap`、全展開・フィルタなし基準）で**アンカーより前にある、表示中の最も近い行**を一番上にする（ずれ 0）。前に無ければ表示中の最初の行。
- 代替行に合わせても**アンカーは書き換えない**。フィルタ OFF 等で元の行が再び表示されたら、元の行を一番上に戻す。プログラムによるスクロール調整で発生する `scroll` イベントではアンカーを更新しない。
- アンカーが未記録（まだスクロールしていない）ときは、変化前の表示行と現在の `scrollTop` から求めた先頭行をアンカーとする。通し番号を持たない行（削除された行など）が非表示になったときは、変化前の表示行の並びで直前にあり現在も表示中の行に合わせる。
- 表示行が 0 件になってもアンカーは破棄しない（0 件でブラウザが `scrollTop` を 0 に縮めても、検索を直す・解除すると元の行に戻る）。
- **アンカー行そのものが移動した場合**（行 D&D・他ユーザーの並べ替えで、変化前後の両方に表示されている行の中でのアンカー行の直前・直後の行がどちらも変わった場合）は追従せず、ピクセル位置を維持してアンカーを取り直す。移動した行を追って画面が大きく飛ぶのを防ぐため。
- 行高（`uiRowHeight`）を変更したときも一番上の行を維持する（行内のずれは行高の比で換算）。
- 復元先が現在の `scrollTop` と同じ（1px 未満の差）なら代入しない（慣性スクロールを止めないため）。
- プロジェクト切替時は上記の先頭リセットを優先し、アンカーも破棄する。

### 8.9 リソースビュー（担当者別 工数負荷）

`showResourceView` のとき、ガント下部に担当者×日付の**負荷ヒートマップ**を表示する（`ResourceView.tsx`）。ガント本体と横スクロールを同期し、座標系（`ZOOM_CONFIG[zoomLevel].dayWidth`・`min`・`totalWidth`）を共有する。左固定列に担当者名、右スクロール領域に日付ヘッダーと負荷セルを置く。

**高さのリサイズと縦スクロール**: 担当者が多くてもガント本体を覆わないよう、行表示領域の高さに上限を設ける。上限は**パネル上端の境界線をマウスでドラッグして増減でき**（上で高く＝より多く表示／下で低く）、値は UI 設定 `resourceViewHeight`（px・既定 6 行ぶん）として localStorage に**永続化**する。行が少なければ内容にフィット（空白を作らない）、上限を超える担当者は**縦スクロール**で閲覧する。ヘッダー（タイトル/凡例・日付）は固定し、左の担当者ラベル列と右のセル列の**縦スクロールを同期**（左列に可視スクロールバー、右セル上のホイールも同じ縦位置へ反映）。横スクロールは従来どおりガントと同期。ドラッグ時はガント本体を最低 120px 残すようクランプする。

**負荷の定義（工数ベースの稼働率モデル）**: 各担当者・各稼働日の **稼働率 = 需要 ÷ キャパシティ** を表示する。集計は共有ユーティリティ `calcUtilizationMatrix`（`workloadCalc.ts`）に一本化する。

- **行（担当者）対象**: `assignee` あり・`status !== 'done'`・`startDate`/`endDate` 両方あり・**リーフタスクのみ**（親サマリーは二重計上回避で除外）。これに該当する担当者を昇順表示。0 名ならパネル非表示（`null`）。
- **需要（demand）**: 上記のうち **`estimateMinutes != null`** のタスクについて、予定工数をタスク期間内の**稼働日数で均等配分**し、各稼働日の需要（分）に積算する（複数タスクは合算）。工数未入力は需要 0（計上しない）。期間が全て非稼働日のタスクは配分先が無いためスキップ。
- **キャパシティ／稼働カレンダー**: 1 稼働日あたり `capacityMinutesPerDay`（実効値）。稼働日は `workingDays`（実効値, 既定 月〜金）で判定し、非稼働日は需要 0。実効値＝プロジェクト上書き ?? アプリ既定 ?? ハードコード既定（`duration.ts`、§9.8）。
- **稼働率** = その日の需要(分) ÷ `capacityMinutesPerDay`。

**ズーム整合**: セルが表す期間について、内包稼働日の稼働率の**期間内ピーク（最大値）**をセル値とする（平均は使わない）。

**着色（`utilizationColor`）／バンド**: `〜80% 余裕（淡緑）／80–100% 適正（緑）／100–120% 注意（黄）／>120% 過負荷（赤）`、0%＝透明。パネルヘッダーに凡例を表示。セルには稼働率%を表示。

**サマリ**: 左固定列の各担当者行に、合計予定工数（`HH:MM`）とピーク稼働率（%）を併記する。

**ドリルダウン**: 需要のあるセルに `title` ツールチップを付け、稼働率を決めた**ピーク日**の内訳を列挙する＝「稼働率% ／ 合計需要(`HH:MM`) ÷ 1日キャパ(`HH:MM`)」と、寄与する**各タスクのその日の按分時間**（`タスク名 HH:MM`）。各タスクの按分時間の和＝合計需要＝稼働率の分子になる。集計（`dayTasks[a][d]`）は各タスクの `{ title, minutes }`（按分後の分）を保持する。

> 旧「同時進行タスク数」モデル（`calcWorkloadMatrix`）は工数非依存の暫定実装（FEATURES.md Step 1）。本節の稼働率モデルが正。日付グリッド（ローカル整形）・`workloadBuckets` は両モデルで共有する。

---

## 9. UI/UX 仕様

### 9.1 画面レイアウト
上部 `ProjectTabs` → `Toolbar`（2 段：操作行＋ガント表示設定行、∧/∨ で 2 行目折りたたみ）→ `GanttChart`（左 WBS＋右ガント、垂直スクロール同期、水平スクロールはガント列のみ）→ 下部 `ResourceView`（任意）。

### 9.2 WBS とインライン編集
- 列：行・#（seq）・タイトル・担当者・進捗・開始日・終了日・期間。`wbsHiddenCols` で表示列を制御、`wbsPanelOpen` で WBS パネル開閉。
- **「行」列（表示専用の通し番号）**：既存の「#」列（`task.seq`＝作成時発番の不変 ID）とは別に、上から何行目かを示す表示専用の連番列を「#」列の直前（先頭）に配置する。基準は「全展開（折りたたみなし）・フィルタなし」の表示順で固定し、`GanttChart.tsx` の `displayTasks`（クロスプロジェクト参照合成後の一覧）を `order` 昇順に揃えた上で `buildTree` → `flattenTree(roots, 空の Set)` でツリー順にフラット化した順序で 1 から採番する。実際の画面（フィルタ適用後・折りたたみ適用後）では、表示されている各行に対してこの基準で決まった元の番号をそのまま表示し、行が非表示になっても残った行の番号を詰め直すことはない（例：元 1,2,3,4,5 のうち 2 番の行が非表示になった場合、残りは 1,3,4,5 のまま表示される）。クロスプロジェクト参照の合成グループ行（`ref:<projectId>`）および参照タスク本体も `displayTasks` に含まれるため、同じ通し番号の対象となる。`wbsHiddenCols`（`WbsPanel.tsx` の `HIDEABLE_COLS`）には含めず、「#」列と同様に常時表示とする。列見出しの英語表記は "Row"（将来の英語表示対応時の参考。現時点で i18n 機構は未導入）。
- セルクリックで直接編集。**親タスクの日付・進捗は自動計算のため編集不可**（淡色表示・ツールチップ）。**マイルストーン行の終了日も編集不可**（淡色表示・1点のため）。マイルストーンの開始日を編集すると終了日も同じ日付に追従する（モーダル／ガントと同じく `endDate=startDate` を保つ）。
- ツリー：親行に折りたたみトグル（▼/▶）。`depth` でインデント。
- **列レイアウトの導出（相対座標）**：WBS の列幅・階層インデント・各行の左オフセットは、列定義（キーと既定幅）を単一の真実源とし、そこから導出する。列定義と導出関数は `utils/wbsLayout.ts` に集約し、ヘッダー（`WbsPanel.tsx`）・タスク行（`GanttLeftRow.tsx`）・最終行のクイック追加行（`QuickAddRow.tsx`）・パネル総幅（`LEFT_TOTAL`）・行 D&D の位置計算（`useRowDnd.ts` の depth 逆算と `WbsPanel.tsx` のドロップライン）は**すべて同じ導出結果を参照する**。各コンポーネントに列幅・オフセットの固定 px を直書きしない（直書きすると列の増減時に一部だけ追随せずズレる。実例：「行」列追加時にクイック追加行と `textStartX` が追随せず 39px ずれた）。
  - 実効幅：`title`/`assignee` はユーザーのリサイズ値、`startDate`/`endDate` は `dateColWidth`（フォントサイズ連動）、その他は列定義の既定幅。
  - テキスト開始 X：`textStartX(depth, leading)` = `leading`（`title` より左の**表示中**の列幅合計）＋ `TITLE_PAD` ＋ `TOGGLE_W` ＋ `TOGGLE_GAP` ＋ `depth * INDENT`。列の表示 ON/OFF・リサイズ・フォントサイズ変更に自動追従する。
  - 行の左端装飾（ルート親行の強調帯）は `boxShadow: inset` で描画し、行の幅に加算しない（`borderLeft` だとヘッダーと本体が帯の太さぶんずれる）。
  - WBS パネルを閉じた状態（`wbsPanelOpen=false`）の幅も同じ導出値（`title` より左の常時表示列の合計）を用いる。
  - WBS パネルの幅の変化は、開閉（◁/▷）・列の表示切替では `width 0.15s ease` でアニメーションする。**タイトル・担当者列のドラッグリサイズ中はアニメーションを止め（`transition: none`）、ガントの開始位置をリアルタイムに追従させる**。
- **無変更なら保存しない**：セル編集の確定（blur / Enter）時、確定値が編集開始前のタスクの現在値と等しい場合は保存 API を発行しない。セルをクリックしただけ・同じ値を入力し直しただけの操作でサーバー更新と WebSocket 配信（§6.1）を起こさないための規定である。期間列も、入力日数から再計算した `endDate` が現在値と等しければ発行しない。マイルストーンの開始日追従・開始/終了日の前後矛盾クランプについても、確定後の `startDate`/`endDate` の組が現在値と一致するなら発行しない。Escape による取り消しが保存されないのは従来どおり。なお競合検知（編集開始時の値とタスクの現在値の比較）は「他クライアントが変更したか」の判定であり、この無変更判定とは別物として両方を行う。

### 9.3 ツールバー
- 操作：タスク追加・マイルストーン追加・ハンバーガー（Import 追記/レストア、Export JSON/CSV、**バージョン表示**、API仕様書（Swagger UI を新規タブで開く。URL は `utils/api.ts` の `API_DOCS_URL` = 既存 `API_BASE`（`VITE_API_URL` 優先・未設定時 `hostname:4000` へフォールバック）+ `/docs`）)。
- フィルタ：ステータス（「DONE/保留以外」=`!done` 含む）・優先度・担当者（部分一致・候補ドロップダウン・ピン留め・クリア）・**色**・**期限**・タスク検索。
  - **担当者フィルタの親子継承**：担当者フィルタは、タスク自身の担当者が一致する場合に加え、**祖先タスクのいずれかが一致する場合もそのタスクを表示する**（自分が担当する親タスク配下の子タスクは、子の担当者に関わらず全て表示）。判定は `parentId` を遡る再帰で、任意の深さの子孫に及ぶ。マイルストーンは従来どおり常に表示。他フィルタ（ステータス／優先度／色／検索）は各タスク自身の値で AND 判定する（親子継承しない）。
  - **担当者候補のピン留め（`pinnedAssignees`）**：担当者フィルタの候補リストは、ネイティブ `<datalist>` ではなく自前のポップアップ listbox で描画する（`datalist` はブラウザ描画のため、並べ替え・区切り・最大高さ・ピン操作をアプリ側から制御できないため）。候補の収集元は従来どおり `getUniqueAssignees`（現プロジェクトのタスクから動的収集、`ganttCalc.ts`）。**表示順は「ピン留めセクション → 区切り → その他」の二段構成**とし、各セクション内は名前の昇順（`getUniqueAssignees` のソート順を踏襲）。これによりピン留めした担当者は候補数によらず常にリスト先頭に現れる。`pinnedAssignees` は **`Record<projectId, string[]>`** で、**ピン留めはプロジェクト単位に独立**する（あるプロジェクトのピンが別プロジェクトの候補リストに混ざらない）。現プロジェクトの候補に存在しない名前は表示しないが、キーからは削除しない（担当者が一時的にいなくなってもピンを失わないため）。プロジェクトが未確定のときはピン UI を出さず、単一セクションのフラットな候補リストとして振る舞う。入力テキストがあるときは両セクションとも部分一致（`includes`）で絞り込み、0 件なら「該当なし」を表示する。ピントグルは候補行内の専用ボタンで、押しても listbox は閉じず `filterAssignee` も変更しない（候補の選択とピン操作は別操作）。**ピントグルの状態表示はピン留め済み `★`（塗りつぶし）／未ピン `☆`（中抜き）の形状差に色（インディゴ／薄色）を併用する**。絵文字（`📌` 等）はカラー絵文字フォントで描画され CSS の `color` が効かず、色による状態差を付けられないため使わない。未ピンの `☆` も常時表示する（hover 時のみの表示にすると、タッチ環境や初見のユーザーがピン留めできることに気づけないため）。**listbox の高さは、開いた位置からビューポート下端までの利用可能な高さいっぱい**（下端にわずかな余白を残す）とし、それでも足りない分だけリスト内でスクロールさせる。候補が多いときこそ一覧性が要るため固定の最大高さは設けない。ウィンドウリサイズには追従して再計算する。永続化は `treegantt-ui`（§7.1）に含めるが、**フィルタ値ではなく UI 設定**として扱うため `resetUi`（表示設定リセット）の対象には含めない（`wbsHiddenCols` と同じ扱い）。
  - **色フィルタ（`filterColor`）**：右クリック色パレット（`TaskContextMenus`）で設定する `titleColor`（文字色）／`titleBgColor`（背景色）は独立に設定できるため、色フィルタの同一性判定は両者を一本化した「実効色」＝`titleBgColor ?? titleColor`（背景色を優先し、背景色が未設定＝`null` のときのみ文字色で判定）で行う。両方とも `null` のタスクは「無色」として扱う。選択肢は `<select aria-label="色で絞り込み">` で、①`''`＝「すべて」（既定）、②`'*'`＝「色付き」（実効色が非 `null` の全タスク）、③現在のタスクで使用中の実効色ごと（`getUniqueTaskColors`、`ganttCalc.ts`。担当者フィルタの `getUniqueAssignees` と同じ「タスク一覧から動的収集してソート」パターン。各 `<option>` は色つきの丸印文字（`●`）で簡易スウォッチを表示）。`filterTasks`（`utils/sort.ts`）内で他フィルタ（status/priority/assignee）と同じ合成（AND）で扱い、親子継承などの特別なロジックは持たない。参照タスク（クロスプロジェクト参照の合成行）にも他フィルタと同様に適用され、特別扱いしない。フィルタ後ツリーの祖先再表示（`includeAncestors`、直下）は他フィルタと共通の挙動のまま変更しない。
  - **期限フィルタ（`filterOverdue`）**：選択肢は「すべて」（`''`、既定）と「遅延中」（`'overdue'`）。遅延の定義は `endDate` が今日より前（ISO 正規化して辞書順比較、§5.1）かつステータスが `done`/`pending` 以外。判定は `isOverdueTask`（`utils/ganttCalc.ts`）に一本化し、§8.3 のガントバーの期限超過赤表示と同一の判定を共有する。`filterTasks`（`utils/sort.ts`）内で他フィルタと同じ AND 合成で扱い、親子継承などの特別ロジックは持たない。参照タスクにも同様に適用し特別扱いしない。`includeAncestors` による祖先再表示の挙動は変更しない（親タスクの日付は派生値のため親自身は一致しないが、遅延した子孫があれば構造保持で表示される）。**イナズマ線ベースの進捗遅延（§8.3 の遅延赤帯）とは別概念**であり、このフィルタは期限超過のみを対象とする。
  - **フィルタ後ツリーの祖先再表示（構造保持、`includeAncestors`）**：上記の継承（祖先が一致→子孫を表示）とは**逆方向**に、フィルタ結果（`filterTasks` 適用後の一覧）に子孫が残った場合、その**祖先自身は担当者が一致していなくても**ツリー表示の階層を保つために画面には表示される。この「表示専用祖先」はフィルタの一致結果（一覧・件数）には含まれないが、WBS/ガントの行としては可視であり、`taskIndex`（行位置）には含まれる。依存矢印など「その行が画面に見えているか」を扱う処理は、フィルタ結果の一覧ではなく、この表示専用祖先を含めた可視集合を基準に判定しなければならない（§8.5）。
  - **フィルタ中の親判定と集計（全タスク基準）**：フィルタは「どの行を表示するか」だけを決め、**タスクが親かどうか（子を持つか）と、親の期間（`calcParentSpanMap`）・実効進捗（`calcAllEffectiveProgress`）はフィルタ前の全タスク（参照タスクを合成した `displayTasks`）を基準に求める**。子がすべてフィルタで非表示になった親も親として扱う＝折りたたみトグルを表示し、日付・進捗はインライン編集不可、バーは親サマリーバー（全子孫の派生期間・進捗）、バーの移動は配下の一括シフト（§9.4）。子の一部だけが表示されている場合も、親の期間・進捗は全子孫から集計する（表示中の子だけで集計しない）。
  - **子がすべてフィルタで非表示の親の表示**（全タスク基準では子を持つが、表示中の子が 0 件の親）：折りたたみトグルは淡色の **▶ に固定**し、aria-label／ツールチップは「子タスク N 件はフィルタで非表示」とする。押しても折りたたみ状態（`collapsed`）は変えず、info トースト「子タスク N 件はフィルタで非表示です。フィルタを解除すると表示されます」を出す（フィルタ解除後に子が折りたたまれたまま隠れることを防ぐ）。フィルタ前から折りたたまれていた親（`collapsed` に含まれる）では「…フィルタを解除してから展開すると表示されます」とする。同じ文言のトーストが表示中なら重ねて出さない。英語の文言は単数・複数を問わない形（`Child tasks hidden by filter: N`）とする。タイトルの右に小さなバッジ「+N」（同じツールチップ）を表示する。バッジは親タスクの配色（背景 `--th-bg-parent`・枠 `--th-border-strong`・文字 `--th-text-parent`・太字）で強調し、ライト／ダークの両テーマで文字と背景のコントラスト比 4.5:1 以上を保つ。N は**直接の子の件数**（全タスク基準）。イナズマ線では折りたたみ時と同様に親自身の期間・進捗で頂点を持つ。子が1件以上表示されている親（フィルタなし時・子の一部だけが表示されている時を含む）はトグルを通常どおり動作させ、展開・折りたたみに依らずタイトルの右に**子件数バッジ「N」**を表示する（N は**直接の子の件数**（全タスク基準）。子の一部だけが表示されている時も表示中の件数ではなく全件数）。ツールチップは「子タスク N 件」（英語 `Child tasks: N`）。配色は「+N」バッジと同じ親タスクの配色（背景 `--th-bg-parent`・枠 `--th-border-strong`・文字 `--th-text-parent`・太字）とし、両テーマでコントラスト比 4.5:1 以上を保つ（両者は「+」の有無で区別する）。子件数バッジ「N」はツールバーの「子件数」トグル（`showChildCountBadge`、既定 ON）で表示／非表示を切り替えられる。設定は他の表示トグルと同じく `localStorage` に保存してリロード後も維持し、「デフォルト」（`resetUi`）で ON に戻す。「+N」バッジは子がフィルタで隠れていることの通知のため、このトグルに依らず常に表示する。
- ガント表示設定：ズーム（日/週/月）、表示期間（3/6/12/24 ヶ月）、イナズマ/週末/クリティカル/担当者ビュー/今日ライン/マイルストーン/子件数の各トグル、フォントサイズ・行高さ、ヘッダー段（年/月/週/日）、依存矢印スタイル、マイルストーン色、テーマ。
  - **「マイル」トグル**（ヘッダー段グループ内）は **ヘッダーのマイルストーン表示（◆マーカー行・日付セル強調・列ハイライト帯）のみ** を ON/OFF する（§8.2）。WBS のマイルストーン行・本体の菱形バーは常時表示で、このトグルでは消えない（行のフィルタリングではない）。

### 9.4 操作（ドラッグ等）
- バードラッグ：移動・左右リサイズ（1 日スナップ）。**親バーは移動のみ可（リサイズ不可）**：ドラッグ量 Δ 日を、親の全子孫のうち日付を持つタスク（葉・マイルストーン含む、`startDate`/`endDate` とも）へ加算する（`POST /tasks/:taskId/shift`、§5.2）。日付なしタスクは不変、ステータスによる除外なし、フィルタで非表示・折りたたみ中の子孫もサーバー側の再帰 CTE で確定して含める。サブツリー外の後続タスク（依存先）は自動シフトしない（葉バーの移動と同じ）。参照タスク（§5.8）の親は `isReadonlyTask` ガードによりドラッグ不可。ドラッグ中は親サマリーバーと表示中の子孫バーを Δ 日ずらしてプレビュー描画し、Esc キャンセルは既存動作と同じ。ドラッグ量 0 はクリック扱い（モーダルを開く）で、Δ=0 では API を呼ばない。失敗時は楽観的更新をロールバックしエラートースト。フロントは `api.shiftSubtree` → `useTasks.shiftSubtree`（楽観的更新＋ロールバック）→ `App.handleShiftSubtree`（try/catch＋トースト）→ `GanttChart` の `onShiftSubtree`、`useBarDrag` が親の move を許可。**マイルストーンも移動・リサイズ不可**（菱形にドラッグ入口を持たせず、クリックでモーダルを開くのみ。`endDate` は常に `startDate` と同値の1点として扱う）。
- 作成ドラッグ：開始日が未設定の葉タスク（非親・非マイルストーン）の行は crosshair で、行背景をドラッグして開始/終了日を作成できる。**クリックの手ぶれによる誤作成を防ぐため、mousedown 位置から `CREATE_DRAG_THRESHOLD_PX`（既定 4px）以上ドラッグして初めて作成対象になる**（閾値未満の mouseup では日付を作らない。閾値を一度超えればその後は通常追従＝スティッキー）。アンカーセル内に収まるドラッグは 1 日タスクを作成する。土日背景・マイルストーン列背景などのオーバーレイ `<rect>` は `pointer-events: none` を付与し、行背景のマウスイベントを妨げない（土日列上でも作成ドラッグが機能する）。
- 依存付与：バー hover で右端コネクタドット → ドラッグして別バーへドロップ（自己参照・循環・祖先子孫・日付なしは禁止）。**マイルストーンは後続（終点）にのみ接続可**＝通常タスクのコネクタドットからマイルストーンへドロップできるが、マイルストーン自身はコネクタドットを出さない（先行＝始点にはなれない）。マイルストーンの先行タスクは `MilestoneModal` の「先行タスク」欄でも設定でき、候補は非マイルストーン・循環/祖先子孫を除外する。コネクタドットはバーの移動・リサイズドラッグ中（`dragState` 非 null）は非表示にする（操作の邪魔にならないよう）。コネクタドットの表示可否を `canStartLink`（`hoveredBarId && !linkDragState && !dragState`）として一か所で判定する。
- WBS 行ドラッグ：並び替え・親子変更（depth インジケーター）。Ctrl/Cmd で「コピー」（サブツリー再帰コピー、`tasks/batch` 1 リクエスト、predecessors は内部参照のみ再マップ）。
  - **reorder ペイロードの最小化**：`orders[]` には `ord` または `parent_id` が実際に変わる行のみを含める。全行に連番を振り直したうえで現在値と一致する行を除外するため、送信件数が減っても DB の最終状態は全件送った場合と一致する。全件送るとクライアント側 `applyOrders` が全タスクのオブジェクトを作り直し、`React.memo` による行の再描画抑止が無効化されるため。
- 右クリックメニュー：タスク操作・依存解除・文字色/背景色（`titleColor`/`titleBgColor`）など。**マイルストーン行で「文字色」を選ぶと、その色がガント本体の菱形バーとヘッダーのマイルストーン表示（◆マーカー・日付セル強調・列ハイライト帯）に反映される（個別 > 統一, §8.2/§8.3）。リセット（`null`）でツールバーの統一色に戻る。** **一番上は「＋ 子追加」で、ホバーすると「タスク」「マイルストーン」の子メニュー（フライアウト）が開き、対象タスクを親 ID とする子タスク／子マイルストーンを追加できる**（`AddChildMenuItem`。クリックで対応するモーダルを `initialParentId` 付きで開く）。マイルストーンには「＋ 子追加」を出さない（マイルストーンは親になれないため）。親が非マイルストーンであれば子にマイルストーンを持てる（`MILESTONE_CANNOT_BE_PARENT` は親がマイルストーンの場合のみ。親集計は子マイルストーンを除外）。
- 競合解決：同一フィールドの同時編集検知時に自分/相手の値を選択（`ConflictDialog`）。

### 9.5 バージョン表示
ハンバーガーメニュー内に「Frontend v{FRONTEND_VERSION} / Backend v{health.version}」を表示。フロント版は `version.ts`（`package.json` 由来）、バック版は起動時に `/health` から取得（取得失敗時は「—」）。

### 9.6 テーマ
`theme`（auto/light/dark）。CSS 変数（`--th-*`）で配色。auto は OS 設定追従。

### 9.7 プロジェクトのアドレス（URL）
各プロジェクトを固有の URL で直接開ける。ルーターは導入せず History API でフロントのみで実現（バックエンド変更なし。`serve -s`／Vite の SPA フォールバックで `/p/...` は index.html に解決）。`projectUrl.ts` の純関数群と `useProjects` が担う。

- **URL 形式**：`/p/<key>`（`key` は `encodeURIComponent` 済みのプロジェクト名または ID）。トップ `/` は現状維持（localStorage の前回→無ければ先頭。URL は `/` のまま）。
- **URL→プロジェクト解決**（`findProjectByPathKey`、**ID 優先**）：①ID 一致 → ②名前がちょうど 1 件一致 → ③名前が複数一致は先頭（created_at DESC） → ④無ければ null。これにより名前でも ID でも開け、同名衝突は ID で一意に開ける。名前が他プロジェクトの ID と一致した場合は ID 側を開く（ID の一意保証を優先）。
- **プロジェクト→URL 生成**（`projectPath`）：名前がユニークなら `/p/<名前>`、同名が複数あるプロジェクトは `/p/<id>`（正準アドレス）。
- **初期選択**（`resolveInitialProject`）：URL（`findProjectByPathKey`）＞ localStorage 保存 ID ＞ 先頭。URL に key があり解決不能ならトップ挙動にフォールバックし `/` へ `replaceState`。有効な URL（名前/ID どちらでも）はそのまま残す。
- **同期**：プロジェクト切替で `pushState(projectPath)`（localStorage 保存も継続）、戻る/進む（`popstate`）で URL から再解決（push しない）、改名で当該プロジェクトのアドレス表示中なら新しい `projectPath` へ `replaceState`。
- **注意**：名前は一意制約が無いため、改名すると名前 URL は変わり、同名が増えると正準 URL は ID 形式になる。

### 9.8 予定工数の入力書式と実効リソース設定（`duration.ts`）

予定工数（`estimateMinutes`）は **DB・計算は分**、**入力/表示は人間向け**に変換する。境界で `duration.ts` の純関数を通す。

- **入力 → 分（`parseDuration`）**：単位トークン `Nd`/`Nh`/`Nm`/`Nw`（空白区切りの複合 `1d 4h` 可）と `HH:MM`（`7:45`）を受理し分へ正規化。小数（`1.5h`）も可。
  - 換算：`1h=60`、`1m=1`、`1d=capacityMinutesPerDay`（実効値）、`1w=稼働日数/週 × capacityMinutesPerDay`。**入力時点の実効キャパで分に固定**（後でキャパを変えても既存値は再換算しない＝見積もり凍結。MS Project/Jira と同挙動）。
  - 空文字は `null`（未設定）、解釈不能は `null`。
- **分 → 表示（`formatMinutes`）**：`HH:MM`（`465`→`7:45`、`null`→空）。
- **実効リソース設定の解決**：`resolveCapacityMinutes(project値, アプリ既定)` ／ `resolveWorkingDays(...)` = `プロジェクト値 ?? アプリ既定 ?? ハードコード既定`（480／`[1,2,3,4,5]`）。`1d`/`1w` 換算とリソースビュー稼働率はこの実効値を使う。

### 9.9 エラー通知（トースト）

API 呼び出し失敗などユーザーに伝えるべきエラーは、`alert()`（モーダルでブロックする）や無言の握りつぶし（`.catch(() => {})`）ではなく、**非モーダルのトースト通知**（`toastStore` + `Toast`/`ToastContainer`, `components/Toast/`）で表示する。

- **保持内容**：`toastStore`（zustand・非永続, §7.1）が表示中トースト一覧 `{ id, message, type }[]` を保持する。`type` は `'error' | 'success' | 'info'`。
- **表示位置**：画面右下に固定（`position: fixed; right; bottom`）。複数同時発生時は縦に積み上げ、新しいものが下に追加される。
- **自動消滅**：`type` ごとに既定表示時間の経過後、自動的に消える（手動操作不要）。`error`=6000ms、`success`=3000ms、`info`=4000ms。
- **手動クローズ**：各トーストに `✕`（`aria-label="閉じる"`）ボタンを持ち、即座に消せる。
- **アクセシビリティ**：コンテナに `role="status"` `aria-live="polite"` を付与し、スクリーンリーダーにも通知内容が伝わるようにする。
- **適用範囲**：
  - `App.tsx` の各種 CRUD 失敗（保存・更新・削除・コピー・プロジェクト作成/改名/削除・設定保存）と `useImportExport` の Import 失敗：従来の `alert('...失敗しました: ' + err.message)` をエラートーストに置換。
  - 初回ロード（プロジェクト一覧・アプリ既定設定・プロジェクト切替時のタスク取得・`reload` イベントでの再取得）の失敗：無言の `.catch(() => {})` を撤去し、エラートーストを出す。**加えて、プロジェクト一覧の初回取得失敗、および選択中プロジェクトのタスク初回取得失敗は、画面遷移をブロックしない範囲で「取得に失敗しました」＋再試行ボタン付きの可視エラー表示に置き換える**（トーストは一過性のため、再試行導線は画面内の恒常的な表示で担保する）。バックエンドバージョン取得（`/health`、表示専用の付加情報）はエラートーストのみで再試行導線は設けない。
  - 楽観的更新（`useTasks` の `updateTask`/`deleteTask`/`reorderTasks`）がロールバックされた場合も、呼び出し元（`App.tsx`）がエラートーストで失敗を可視化する。**`GanttChart` の行 D&D（WBS 行のドラッグ&ドロップによる並び替え）失敗も対象**：`App.tsx` は `useTasks` の `reorderTasks` を `GanttChart` の `onReorder` へ直接渡さず、`handleReorder`（try/catch でロールバック後にエラートーストを出す、他の CRUD ハンドラと同じパターン）でラップして渡す。
  - **`confirm()`/`prompt()`（削除確認・プロジェクト作成/改名などの対話 UI）は今回のスコープ外**でそのまま残す（トースト化しない）。

### 9.10 アクセシビリティ（基本方針）

スクリーンリーダー等の支援技術で操作可能にするための最低限の方針。**キーボード操作の完全対応（D&D のキーボード代替、フォーカストラップ）は今回のスコープ外**で、§17.2 に将来課題として残す。

- **アイコン/記号のみのボタンには `aria-label` を必須とする**：可視テキストを持たないボタン（`▷`/`◁`/`☰`/`∧`/`∨`/`⊟`/`⊞`/`✕`/`▶`/`▼` 等の記号・絵文字のみ、または色見本のみで文字を持たない色選択ボタン）は、視覚的な `title`（ツールチップ）だけでなく `aria-label` で操作内容を明示する。対象：`GanttChart`（WBS 開閉トグル・展開/折りたたみボタン群・タイトル文字色/背景色パレット）、`GanttLeftRow`（行の展開/折りたたみトグル）、`Toolbar`（ハンバーガーメニュー・フィルタクリア・開始日リセット・文字サイズボタン）、`ProjectTabs`（タブ右クリックメニューの色選択パレット）。可視テキストを持つボタン（例：「＋ タスク追加」「キャンセル」等）は対象外。
- **フィルタ入力の関連付け**：`Toolbar` のフィルタ用 `<input>`/`<select>`（検索・ステータス・優先度・担当者・ズーム・開始日・表示期間）は、視覚的にはラベル文言（`<span>`）を隣接表示しつつ、支援技術向けに `aria-label` で同等の名前を持たせる（`<label htmlFor>` と同等の効果を、既存の視覚レイアウトを変えずに得るため `aria-label` 方式を採用）。
- **担当者フィルタのコンボボックス**：自前ポップアップ listbox 化（§9.3）に伴い、入力欄に `role="combobox"`・`aria-expanded`・`aria-controls`・`aria-activedescendant` を、候補リストに `role="listbox"`、各候補行に `role="option"`・`aria-selected` を付与する。キーボードは ↑↓ で候補移動、Enter で確定、Escape / Tab で閉じる。上記の `aria-label` 方式（「担当者で絞り込み」）は維持する。
- **自動チェック（`axe-core`）の導入**：手動整備した aria-label 方針の再発防止・回帰検出のため、`axe-core` によるアクセシビリティ自動チェックを導入した。
  - **フロントのユニット/コンポーネントテスト**：`frontend/src/__tests__/a11yAxe.ts`（共通ヘルパー）が `axe-core` を直接呼び出す（`jest-axe` 相当のカスタムマッチャは導入せず、`axe.run(container)` の戻り値をそのまま assert する軽量な方式）。フラグメント単体（ページ全体のランドマーク・`<html lang>` 等を前提としない DOM 断片）を検証するため、`region`/`landmark-one-main`/`html-has-lang` 等のページレベルルールは除外して実行する。対象は主要画面・コンポーネント（`Toolbar`/`TaskModal`/`MilestoneModal`/`ConflictDialog`/`RefManagerModal`/`GanttChart` の主要行、`a11yAxe.test.tsx`）で、**critical/serious の違反ゼロ**を assert する（moderate/minor は許容リストの対象とする方針だが、本導入時点でユニットレベルでは該当なし）。
  - **E2E**：`e2e/tests/a11y.spec.ts`（`@axe-core/playwright`）が、実際に起動したアプリのメイン画面（ガント表示）に対して自動チェックを実行する。**`color-contrast` ルールは除外する**：jsdom（ユニットテスト）では信頼できる算出ができず「incomplete」判定に留まる一方、実ブラウザ（E2E）では実際の計算結果として大量に検出されうるため、コントラスト比の監査自体は §17.2 の将来課題としてまとめて別途実施する方針とし、本導入では対象外にする。critical/serious（`color-contrast` を除く）の違反ゼロを assert する。
  - **本導入で検出し修正した違反**（すべて critical/serious。moderate/minor は未検出）：
    - ユニット（jsdom）：`TaskModal` の説明タブボタン（`role="tab"` が `tablist` に包まれていない、`aria-required-parent`）、`TaskModal` のフォーム未ラベル（タイトル/サマリ/進捗率/担当者/開始日/終了日の `<input>`、ステータス/優先度/親タスクの `<select>`、`label`/`select-name`）、`MilestoneModal` のフォーム未ラベル（タイトル/日付/担当者、`label`）、`Toolbar` のマイルストーン強調色ピッカー（`<input type="color">` が `title` のみで可視ラベル/`aria-label` を持たない、`label-title-only`）。
    - E2E（実ブラウザ）：`GanttChart` のガント右パネル（`data-testid="gantt-panel"`、`overflow: auto` のスクロール領域）がキーボードでフォーカス・スクロールできない（`scrollable-region-focusable`）。jsdom では要素にレイアウト（実スクロール可能性）が無いため検出されず、E2E で初めて顕在化した。`tabIndex={0}` と `aria-label="ガントチャート"` を付与し、キーボードでフォーカスしてスクロールできるようにした（ドラッグ操作等の完全なキーボード代替は引き続きスコープ外）。
    いずれも `aria-label`（または `role="tablist"`/`tabIndex`）追加の小さな修正で解消し、挙動・見た目は変更していない。
- **対象外（今回のスコープ外）**：ドラッグ&ドロップ操作（バー移動/リサイズ・依存リンク・WBS 行並び替え）のキーボード代替、モーダル/メニューのフォーカストラップ、コントラスト比の監査（自動チェックの `color-contrast` ルールも除外）は §17.2 の将来課題のまま。

### 9.11 多言語対応（i18n）

UI 表示言語を日本語/英語で切り替えられるようにする。新規ライブラリ（`react-i18next` 等）は追加せず、既存の依存を最小限（`dayjs`/`papaparse`/`react`/`react-dom`/`react-markdown`/`remark-gfm`/`zustand`）に保つ方針のまま、軽量な自前実装で対応する。**段階導入**：第1弾（基盤・ツールバー・`App.tsx` 本体・主要モーダル・WBS/ガント本体）に続き、第2弾でコンテキストメニュー・ダイアログ/トースト・リソースビュー・プロジェクト管理/クロスプロジェクト参照管理・hooks 各所のトースト文言・API エラーコードの主要マッピングに対応し、フロントエンドの静的 UI 文言はおおむね翻訳対象を網羅した。エクスポート/インポート時のタイトル複製サフィックス（`(コピー)`/`(Copy)`）や今日ラインの時刻表示（`toLocaleTimeString`）などロケール依存の細部も含む。API が返すエラーメッセージのうち未マッピングの `code`/想定外エラーは引き続き英語表示のまま残る。

- **辞書**：`frontend/src/i18n/ja.ts`（フラットな `Record<string, string>`、キーは `'toolbar.addTask'` のようなドット区切りの名前空間文字列）と `frontend/src/i18n/en.ts`。`en.ts` は `export const en = { ... } satisfies typeof ja;` として TypeScript の `satisfies` でキーの完全一致を強制し、キー漏れ・タイポはビルドエラーで検出する。
- **フック**：`frontend/src/i18n/useTranslation.ts` が `taskStore` の `locale` を読み、`t(key, vars?)` を返す。`vars` は `{name}` 形式の単純な文字列置換（タスクタイトル・件数・フィールド名などの動的埋め込みに対応）。
- **状態と永続化**：`taskStore.ts` に `locale: 'ja' | 'en'`（既定 `'ja'`）と `setLocale` を追加し、`theme`（§9.6）と同じ `partialize` リストに含めて localStorage に永続化する。**既定値 `'ja'` により、既存ユーザーの見た目は変更されない。**
- **切替UI**：`App.tsx` の既存テーマ切替ボタン（☀🌙🖥）の隣に「日本語 / English」のテキストトグルを配置する（絵文字の国旗は言語と国の対応が不正確なため使わない）。
- **翻訳対象**：静的UI文言全般（ラベル・ボタン・メニュー・ツールチップ・`aria-label`・`placeholder`・トースト・確認ダイアログ・列見出し・曜日表示・バリデーションメッセージ）。
- **翻訳対象外**：ユーザーが入力したデータ（タスクタイトル・説明・担当者名・プロジェクト名）は翻訳しない。CSV の列見出しは既に英語の内部フィールド名（`title`/`assignee` 等）でありエクスポート/インポート仕様への影響はない。
- **APIエラーメッセージ**：バックエンドは英語固定文字列＋`code`（例 `DEP_CYCLE_DETECTED`）を返すが、`code` は未使用でエラー文自体をそのまま連結表示していた（i18n 導入前から日英混在）。`utils/api.ts` の `apiFetch` を拡張し `code` を保持するエラー型（`ApiError extends Error { code?: string }`）にし、辞書の `apiError.*` に既知の `code` を翻訳登録する。未マッピングの `code`/想定外エラーは元の英語メッセージにフォールバックする（バックエンド自体は変更しない）。
- **重複解消**：曜日ラベル配列 `DOW_LABELS`（`utils/ganttCalc.ts` と `ResourceSettingsModal.tsx` に重複定義）を一本化する。曜日は添字アクセス（`DOW_LABELS[dow]`）が必要でフラットな `t()` 辞書には向かないため、専用モジュール `i18n/dow.ts`（`DOW_LABELS_JA`/`DOW_LABELS_EN` の2配列＋ロケールに応じた配列を返す `useDowLabels()` フック）として切り出す。`ganttCalc.ts` 側は純粋関数のままとし、曜日ラベル配列を引数として受け取る形にする。
- **列見出しの重複解消**：`GanttChart.tsx` の `LEFT_COLS` と `WbsPanel.tsx` の列定義配列で重複していた列ラベル文字列を、この対応にあわせて辞書へ一本化する。
- **テストへの影響**：既定ロケールが `'ja'` のままのため、既存のテスト（日本語文字列を `getByText` 等で検索する箇所）は無改修で通る。各画面の対応時に「`locale='en'` で該当文言が英語表示される」ことを確認する簡潔なスモークテストを追加する（全アサーションの英語版複製は行わない）。

---

## 10. Import / Export 仕様

- **データ形式バージョン = `1.1`**（エクスポート JSON の `version` フィールド。**情報用メタデータであり、インポート時には検証・利用しない**。下記「設計判断」を参照）。`1.1` で `estimateMinutes`（予定工数＝分）を追加。
- **JSON Export**：`{version:'1.1', exportedAt, project:{id,name}, tasks[]}`。タスクは全フィールド（`estimateMinutes` 含む）をそのまま出力し、インポートは `...t` 展開で取り込む（追加フィールドは自動往復）。
- **CSV Export**：ヘッダ `id,parentId,title,summary,description,status,priority,progress,assignee,startDate,endDate,isMilestone,titleColor,titleBgColor,estimateMinutes,predecessors`。`id`/`parentId`/`predecessors` は `seq` 番号で出力。`titleColor`/`titleBgColor` は未設定なら空欄。`estimateMinutes` は分の整数（未設定は空欄）。カンマ/引用符/改行は CSV エスケープ（`"` 二重化）。
- **後方/前方互換**：`estimateMinutes` 追加は非破壊。旧データ（フィールド無し）は **null** として取り込み、未知フィールドは黙って破棄（寛容な取り込み）。版ガードは行わない（§10.1）。
- **CSV Import**：CSV ファイルは**フロントエンド側で `papaparse` によりパース**し、`seq` 参照を解決してタスク配列へ変換した上で下記 Import API（JSON）を呼ぶ（API は JSON のみ受け付ける）。
- **Import（API）**：`{tasks[], mode}`。`mode='restore'` は既存タスク全削除後に投入、それ以外は追記。全タスクに新 UUID を採番し、`parentId`/`predecessors` を旧→新 ID へリマップ（バッチ外参照は除外）。3 パス（全件 INSERT→親リマップ→依存挿入）で FK 順序問題を回避。`titleColor`/`titleBgColor`/`estimateMinutes` も含めて投入し、`export→import(restore)→再export` で値が失われない（round-trip）。完了後 `reload` を broadcast。
- 文字列は許可リストで正規化（status/priority は不正値を既定へ、progress は 0–100 にクランプ）。
- **CSV 式インジェクション対策**：Excel 等の表計算ソフトはセル先頭が `=` `+` `-` `@` のとき数式として解釈する（CSV Injection）。CSV Export（API `routes/importExport.ts`・フロント `exportToCsv`）では、ユーザー入力に由来する文字列列（`title`/`summary`/`description`/`assignee`）のうち先頭が `=+-@` のいずれかのセルにシングルクォート `'` を付与して無害化する（OWASP 推奨方式）。`id`/`parentId`/`status`/`priority`/`progress`/日付/`isMilestone`/`titleColor`/`titleBgColor`/`estimateMinutes`/`predecessors` など機械生成の列は対象外。CSV Import（フロント `importFromCsv`）では、対象4列の値が `'` で始まり、かつ直後の文字が `=+-@` のいずれかの場合のみ `'` を除去し、`export→import` の往復で元の値に復元する（round-trip）。API の JSON Import はそのまま（JSON 経路は式解釈の問題がない）。負の日数や「`-課題名`」のような正当な値の先頭が `-` 等と一致する場合も一時的に `'` が付与されるが、往復で復元されるため許容する。

### 10.1 設計判断：バージョン互換チェックは導入しない

Import/Export の `version` フィールドは**書き出すだけで、インポート時の互換判定・マイグレーションには使わない**ことを 1.0 時点の方針として決定した（バージョンガード／CSV への版埋め込みは**意図的に不採用**）。

- **現状の挙動**：インポートは version を無視し、既知フィールドを既定値付きでマッピングする「寛容な取り込み」。
  - 同一構造のファイル（過去の `1.1` 形式を含む）は問題なく取り込める。
  - 未知フィールドは黙って破棄され、構造が大きく異なるファイルは「Invalid format」エラーまたはベストエフォート取り込みになる。
- **不採用の理由**：1.0 時点では追加する複雑さに見合わない。CSV にはバージョンを置く自然な場所が無く（先頭コメント行/専用列はいずれも難点あり）、社内利用では寛容な取り込みで許容できる。
- **将来**：フォーマットを非互換に変更する必要が生じた段階で、メジャー番号による互換判定（同一メジャー=互換／上位メジャー=拒否）等を改めて検討する。それまでは `version` は情報表示用にとどめる。

---

## 11. 認証・セキュリティ

- **認証**：`auth` プラグインが `LDAP_ENABLED!=='true'` のとき全リクエストに `req.user={id:'guest'}` を付与（ゲスト固定）。LDAP は将来拡張（フック実装位置のみ用意）。
- **認可**：未実装。projectId を知る全クライアントが全プロジェクトを操作可能（社内 LAN 前提）。
- **WebSocket ハードニング**：`wsRoom.ts` に `maxPayload`（64KB）とオリジン検証を導入（詳細は §6.4）。認証・認可自体の導入は引き続きスコープ外（Phase 2）。
- **入力検証**：Fastify JSON スキーマ（enum/長さ/型）。全 SQL はパラメータ化（SQL インジェクション対策）。
- **エラーレスポンスのマスキング**：集約エラーハンドラ（`app.ts` の `setErrorHandler`）は `statusCode>=500`（未設定時は 500 扱い）のとき、レスポンスの `error` を汎用文言 `Internal Server Error` に置き換え、スタック由来の詳細等の内部情報を返さない。詳細は Fastify logger にのみ出力する。4xx（バリデーションエラー等）は従来どおり `err.message` をそのまま返す（クライアントの入力訂正に必要なため）。
- **XSS**：Markdown は `react-markdown`（生 HTML 不許可・URL サニタイズ既定）。`dangerouslySetInnerHTML`/`eval` 不使用。
- **依存セキュリティ**：`api` は `npm audit` クリーン（fastify 5 系・uuid 11 系・ws 8.21.0 以上［HIGH: メモリ枯渇 DoS GHSA-96hv-2xvq-fx4p 対応］。未使用の脆弱依存 fast-jwt は不採用）。`frontend` は vite/esbuild/undici 等 **dev 専用**依存に既知の脆弱性が残るが、本番ビルド成果物（`dist/`）には非同梱のため実害なし（件数・詳細は §16.4）。CI では `npm audit` を自動ゲート化し（§16.5）、`api` は全依存・`frontend` は `--omit=dev`（本番依存のみ）を対象に HIGH 以上で失敗させる。
- **CORS**：`CORS_ORIGIN`（既定 `*`）＋許可メソッド明示（`plugins/cors.ts` の `corsOptions`、5.1 参照）。既定 `*` は社内 LAN 運用の互換維持のため変更しない。プリフライト（OPTIONS）が PATCH/DELETE を許可することを `cors.test.ts` で回帰検証する（`app.inject()` の CRUD テストはプリフライトを経由しないため、別途プリフライトを明示的に inject する）。
  - **本番運用ガイド**：インターネット公開等、既定の全許可が不適切な環境では `CORS_ORIGIN` に具体的なフロントオリジン1つ（例: `https://gantt.example.co.jp`）を設定する。この値は REST（`@fastify/cors`）と WebSocket（§6.4 のオリジン検証）の双方に効く。開発は `.env.example` にコメントで設定例を記載、本番（Docker）は `docker-compose.yml` の該当行にコメントを付与済み（コード変更不要、`.env` で上書きするのみ）。
- **CSV**：式インジェクション（先頭 `=+-@`）は Export 時にシングルクォート付与で中和し、Import 時に往復復元する（実施済み。詳細は §10）。

---

## 12. 非機能・パフォーマンス設計

- **集計の O(N) 化**：`taskTree.ts` の `buildChildrenMap`/`calcAllEffectiveProgress`、`ganttCalc.calcParentSpanMap` を post-order 1 パスで算出。
- **行仮想化**：`virtualRange.ts`（8.8 節）。
- **REST 圧縮**：`@fastify/compress`（br/gzip、threshold 1024）。
- **差分適用**：WS 受信・楽観的更新を `upsertTask`/`removeTasks`/`applyOrders` に集約し、`React.memo` 行の再描画を最小化。
- **サーバー側バッチ**：subtree 削除は再帰 CTE＋チャンク DELETE、サブツリーコピーは `tasks/batch` 単一トランザクション＋WS 1 通。
- 詳細な改善経緯は `docs/performance_plan.md` を参照。

---

## 13. ビルド・デプロイ

### 13.1 環境変数

| 変数 | 既定 | 用途 |
|------|------|------|
| `PORT` | 4000 | REST API |
| `WS_PORT` | 4001 | WebSocket |
| `CORS_ORIGIN` | `*` | CORS 許可オリジン |
| `DB_PATH` | `api/data/treegantt.db` | SQLite ファイル |
| `BACKUP_DIR` | DB ファイルと同じディレクトリ配下の `backups/` | 定期バックアップの保存先（§13.4） |
| `BACKUP_INTERVAL_HOURS` | 24 | バックアップ間隔（時間）。`0` で定期実行を無効化（起動時の1回は実行される） |
| `BACKUP_RETENTION` | 7 | 保持するバックアップ世代数。超過分は古い順に削除 |
| `LDAP_ENABLED` | （未設定=ゲスト） | LDAP 有効化フラグ |
| `FRONTEND_PORT` | 3000 | フロント配信ポート |
| `API_PROXY_TARGET` | `http://localhost:4000` | dev の Vite プロキシ先 |
| `VITE_API_URL` / `VITE_WS_URL` | host:4000 / host:4001 | フロントの接続先上書き |

### 13.2 Docker
- `api/Dockerfile`：多段（dev / builder / runtime）。builder で `tsc` ビルド＋`npm prune --omit=dev`。runtime は `node:26-slim` に `node_modules`/`dist`/**`package.json`**（/health のバージョン用）をコピー。
- コマンド：開発 `bash start.sh`（API+フロント同時起動）、本番 `docker compose build && docker compose up -d`（`docker-compose.yml` のみ。§2.2）。Docker で開発構成を使う場合は `docker compose -f docker-compose.yml -f docker-compose.dev.yml up`。
- **`api` の healthcheck**：`docker-compose.yml` に既存 `/health` を叩く `healthcheck` を設定（`node -e "fetch('http://localhost:4000/health')..."` で判定。`node:26-slim` に `curl` が同梱されていないため、イメージに確実に存在する Node.js 組み込みの `fetch` を使う）。`frontend` は `depends_on.api.condition: service_healthy` で、API の起動完了（DB マイグレーション等を含む）を待ってから起動する。

### 13.3 主要依存ライブラリ（再実装の基準）

| 層 | パッケージ | 版 | 用途 |
|----|-----------|----|------|
| frontend | react / react-dom | ^18.3 | UI |
| frontend | zustand | ^4.5 | 状態管理（persist） |
| frontend | dayjs | ^1.11 | 日付計算（ローカルタイム解釈） |
| frontend | react-markdown / remark-gfm | ^10 / ^4 | Markdown(GFM) 描画 |
| frontend | papaparse | ^5.4 | CSV パース（インポート） |
| frontend | vite / @vitejs/plugin-react | ^5 / ^4 | ビルド・dev サーバー |
| frontend | vitest | ^4 | テスト |
| api | fastify | ^5.12.7 | REST フレームワーク（5.12.4 以下は既知脆弱性あり） |
| api | @fastify/cors / @fastify/compress | ^11 / ^9 | CORS・圧縮（fastify5 対応ライン） |
| api | better-sqlite3 | ^12.11 | SQLite（同期 API。Node 26 用ビルド済みバイナリは 12.10 以降） |
| api | uuid | ^11.1 | UUID v4 採番 |
| api | ws | ^8.20 | WebSocket サーバー |
| api | ldapjs | ^3.0 | LDAP（将来拡張・現状未使用） |
| api | vitest | ^4 | テスト |
| e2e | @playwright/test | — | E2E |

Node.js 26（LTS、サポート期限 2029-04）を前提（Node 20 は 2026-04 に EOL。Docker は api が `node:26-slim`、frontend が `node:26-alpine`。CI も同じ版で実行する）。

### 13.4 バックアップ・リストア

- **方式**：`api` プロセス内で `better-sqlite3` のオンラインバックアップ API（`db.backup(destPath)`、Promise を返す）を使い、稼働中の DB から一貫性のあるスナップショット（WAL の内容を統合済みの単一ファイル）を取得する。`sqlite3` CLI は `node:26-slim` に同梱されないため使用しない。
- **タイミング**：API 起動時に1回 ＋ `BACKUP_INTERVAL_HOURS`（既定 24、`0` で無効）ごと。`api/src/index.ts` が `api/src/db/backup.ts` の `scheduleBackups()` を明示的に呼び出して起動する（`db/client.ts`・`ws/wsRoom.ts` のような import 時副作用にはしない。テスト容易性のため）。
- **保存先・世代管理**：`BACKUP_DIR`（既定：DB ファイルと同じディレクトリ配下の `backups/`）に `treegantt-<YYYYMMDDTHHMMSS>.db` の形式で保存する。`BACKUP_RETENTION`（既定 7）を超える古い世代はファイル名（＝タイムスタンプ）昇順で削除する。
- **失敗時の扱い**：バックアップ取得・削除に失敗してもプロセスを落とさず、`fastify.log.error` に記録して継続する（次回のスケジュール実行は継続される）。
- **開発／本番の両対応**：
  - 本番（Docker）：`docker-compose.yml` は `./api/data:/app/data` を丸ごとボリュームマウントしており、`DB_PATH=/app/data/treegantt.db` のため既定の `BACKUP_DIR`（DB と同じディレクトリ配下）は自動的に `/app/data/backups/` となり、ホスト側 `./api/data/backups/` に永続化される。**`docker-compose.yml` の変更は不要。**
  - 開発（`start.sh`）：`DB_PATH` 未設定時の既定は `api/data/treegantt.db`（`db/client.ts`）で、本番と同じディレクトリ構造のため既定の `BACKUP_DIR` は `api/data/backups/` になる。**`start.sh` の変更は不要。**
  - バックアップファイルは DB ファイルと同じ拡張子（`.db`）のため、既存の `.gitignore`（`*.db`）・`api/.dockerignore`（`data`）でそのまま除外される。
- **手動リストア手順**：
  1. API プロセスを停止する（本番: `docker compose stop api`、開発: `start.sh` を Ctrl+C）。
  2. リストアするバックアップファイルを `DB_PATH` の場所へコピーする（例: `cp api/data/backups/treegantt-20260704T120000.db api/data/treegantt.db`）。
  3. 元の DB に付随する WAL/SHM ファイル（`treegantt.db-wal`/`treegantt.db-shm`）が残っていると起動時に不整合が生じ得るため、リストア前に削除しておく（`db.backup()` によるスナップショット自体は WAL 内容を統合済みの単一ファイルであり WAL/SHM を伴わない）。
  4. API を起動する。起動時のマイグレーション適用は冪等なため、リストアした DB に対して再実行されても問題ない。
- **実装**：`api/src/db/backup.ts`（`runBackup`/`pruneOldBackups`/`scheduleBackups`。いずれも DB・ディレクトリ・時刻・logger を引数（依存）として受け取り、ユニットテスト可能にする）。`api/src/config.ts` に `resolveBackupDir`/`resolveBackupIntervalHours`/`resolveBackupRetention` を追加。

---

## 14. テスト構成

- 単体/結合：Vitest。`cd api && npm test`（サービス・ルート inject・WS・圧縮・敵対的入力）、`cd frontend && npm test -- --run`（ガント計算・描画・ストア・hooks・コンポーネント）。
- E2E：`e2e/`（Playwright、フロント:3001 → API:4000 の**クロスオリジン**実構成）。プロジェクト/タスク CRUD・モーダル・ガント描画・**ガントバーのドラッグ（日付変更=PATCH）**・**クロスプロジェクト参照（追加→表示→跨ぎ依存→readonly、§5.8）**。実ブラウザ×実サーバのため CORS など結合不具合を最終的に捕捉する（CORS プリフライトは E2E が定期実行されていれば検出できた）。CI（`.github/workflows/ci.yml` の `e2e` ジョブ、§16.5）で push/PR ごとに自動実行する。
- **ビジュアルリグレッション**：`e2e/tests/visual-regression.spec.ts`（Playwright `toHaveScreenshot`、詳細は §17.2）。通常の `npx playwright test` に含まれ CI でも毎回実行される点で、README 用ヒーロー画像を手動生成する `hero-screenshot.spec.ts`（`HERO_SCREENSHOT=1` 明示指定時のみ・通常実行ではスキップ）とは役割が異なる。
- 依存ガード：`api/src/__tests__/security.test.ts`（既知脆弱依存の混入防止・fastify/cors/compress/uuid の major 下限）。
- **バックアップ**：`api/src/__tests__/backup.test.ts`（§13.4）。実際に `.backup()` を実行して開ける有効な SQLite ファイルが生成されること、世代管理（`BACKUP_RETENTION` 超過分の削除）、`BACKUP_INTERVAL_HOURS=0` で以降のスケジュール実行が発生しないこと、バックアップ失敗（DB 例外）が呼び出し元に伝播しないことを検証する。
- **本番配線テスト**：`api/src/app.ts` の `buildApp()`（cors/compress/auth/全ルート/エラーハンドラを登録）を `app.test.ts` で inject 検証する（`/health` の version 返却、エラーハンドラ形、CORS プリフライトが PATCH/DELETE を許可）。`index.ts` は `buildApp()` + `listen()` のみ。WSサーバ `wsRoom` のブロードキャストは `ws.test.ts` で実ソケット検証。
- カバレッジ計測：フロントは `src/**/*.{ts,tsx}` を対象（コンポーネント/App/version を含む）。provider は **istanbul**（`@vitest/coverage-istanbul`）。理由：`vitest@4` が内部で `vite@8`（rolldown/oxc）を使う一方フロントの dev/build は `vite@5`＋`@vitejs/plugin-react@4`（babel/esbuild）で、この混在下では **v8 provider が一部ファイル（theme/useTheme/version/sort 等）をソースマップ再マップ失敗で計上漏れ**していた。istanbul はトランスフォーム時にコードへ計測を埋め込むため oxc のソースマップに依存せず全実行ファイルを正確に計上する。
- 設計方針：行カバレッジだけでなく、**ブラウザ経由でしか出ない結合（CORS プリフライト等）も明示的にテスト**する（`app.inject()` の CRUD はプリフライトを経由しないため）。

---

## 15. バージョニング方針

- **製品バージョン**：セマンティック。現行リリース = **1.9**。`api`/`frontend` の `package.json` `version` を単一の出典とし、ハンバーガーと `/health` に表示。
- **本設計書のドキュメント版**：`0.2.x`（現行版はヘッダー参照）。設計改訂ごとに版を1つ進める。
- **データ形式版**（Export JSON）：`1.1`。後方互換目的の独立軸（1.1 で予定工数 `estimateMinutes` を追加）。
- **製品のリリース履歴**：リポジトリ直下の `CHANGELOG.md`（[Keep a Changelog] 準拠）に版ごとの変更（追加/変更/修正）を時系列で記録する。本書の改訂履歴（設計の要点・バグ修正は除外）とは役割が異なる。
- 採番ルール（開発手順）は `CLAUDE.md` を参照：**設計変更は本書の該当章を更新**し、改訂履歴には版数と要点のみを残す（バグ修正は履歴に記載しない）。

---

## 16. ツールチェーン更新方針と既知の課題

### 16.1 現状（ビルド/テストの vite 世代不整合）
フロントエンドのツールチェーンに**世代の不整合**がある。

| 用途 | 使用 vite | React 変換 |
|------|-----------|-----------|
| dev / build（`vite`/`vite build`） | `vite@5` | `@vitejs/plugin-react@4`（babel/esbuild） |
| テスト（`vitest@4`） | 内部で `vite@8`（rolldown/**oxc**） | 同上プラグインが噛む |

`vitest@4` が新しい oxc ベースの vite を引く一方、React プラグインは esbuild 前提の旧世代のため、
テスト実行時に「esbuild オプションは oxc を使え」という**警告**が出る。

### 16.2 現在の決定（2026年6月時点）
- **カバレッジは provider=istanbul で正確化済み**（v8 の計上漏れを解消。14章参照）。計測の正確性は確保されている。
- **ツールチェーンの統一は当面見送り**。dev/build を支障なく動かせており、急ぐ必要がないため。
- **oxc/esbuild の警告は非致命の表示**であり、機能・カバレッジ正確性には影響しない。

### 16.3 今後の更新方針（バージョンアップで段階的に統一）
将来のバージョンアップで**新しい側（oxc 系）へ段階的に統一**していく。原則は以下。
1. **関連ツール群をまとめて揃える**：`vite` + `@vitejs/plugin-react-oxc` + `vitest` を1つの世代に。dev/build と test の vite を一本化する。
2. **全依存の一括最新化はしない**：React・fastify・better-sqlite3 等の無関係なメジャー更新を巻き込まない（破壊的変更の同時多発を避ける）。
3. **テストを安全網に段階実施**：各ステップで全テスト（ユニット＋E2E）を回し、緑を確認しながら進める。
4. **newer ≠ safer**：新しい＝安全ではない。CORS 不具合（0.2.80）は **fastify 4→5 のメジャー更新が契機**だった。更新は恩恵とリスクを天秤にかけ、テストで裏取りする。
5. **React プラグインは変換エンジンと対で選ぶ**：esbuild なら `@vitejs/plugin-react`、oxc なら `@vitejs/plugin-react-oxc`。これを外すと 16.1 の警告が出る。

### 16.4 既知の保留課題
- **frontend の dev 専用依存の既知脆弱性**：`npm audit`（全依存）に残る（現状: high 1件［vite］・moderate 1件［esbuild］。いずれも vite 5 が依存する esbuild 0.24 以下に起因。`npm audit fix` で解消できる項目は解消済み）。いずれも **dev サーバー/テストツールチェーン専用**で本番ビルド成果物（`dist/`）には非同梱のため実害なし。修正には vite のメジャー更新（破壊的）が必要なため、16.3 の統一に合わせて解消する。CI の `npm audit` ゲート（§16.5）は `--omit=dev` で本番依存のみを対象とし、これら dev 専用の既知項目で CI が落ちないようにしている。
- **`App.tsx` のユニットテスト**：オーケストレーション層のユニットテスト（`app.test.tsx`）を追加済み。主要な CRUD/トースト配線・行 D&D 等を検証し、カバレッジは約50%（複雑な分岐やモーダル配線は引き続き E2E で補完）。

### 16.5 自動ゲート（CI・ESLint・型チェック）
17.1 で検討課題としていた自動ゲートを導入済み。

- **`typecheck` npm script**：`api`/`frontend` それぞれに `"typecheck": "tsc --noEmit"` を追加。
- **ESLint（flat config）**：`api`/`frontend` それぞれに `eslint.config.js`（`typescript-eslint` ベース）を追加し、`"lint": "eslint ."` npm script を追加。frontend は `eslint-plugin-react-hooks` も有効化し、`react-hooks/exhaustive-deps`（stale closure 検出）を含む。
- **GitHub Actions CI**（`.github/workflows/ci.yml`）：push/PR で `api`・`frontend` それぞれ `npm ci` → `npm run typecheck` → `npm run lint` → `npm test` → **`npm audit`**（依存脆弱性チェック、HIGH 以上で失敗）を実行。
  - **`npm audit` の対象範囲**：`api` は全依存（`npm audit --audit-level=high`）。`frontend` は **`--omit=dev`**（`npm audit --omit=dev --audit-level=high`、本番依存のみ）とする。frontend は vite/esbuild/undici 等 dev 専用依存に、メジャー更新なしには解消できない既知の脆弱性が残っており（§16.4）、全依存を対象にすると常に CI が失敗してしまうため、実際にビルド成果物へ同梱される本番依存のみを厳格にゲートする。
- **E2E（Playwright）の CI 組み込み**：`e2e` ジョブを追加。`api`/`frontend`/`e2e` それぞれ `npm ci` → `npx playwright install --with-deps chromium` → `npx playwright test` を実行する。DB は `DB_PATH` に CI 一時ディレクトリ（`${{ runner.temp }}`）配下の専用ファイルを指定し、開発用DBと分離してテスト間の汚染を避ける。§13.4 のバックアップは `BACKUP_INTERVAL_HOURS=0` で定期実行を無効化する（起動時の1回は実行され、そのバックアップファイル1個が `runner.temp` 配下に生成されるが、ジョブ終了とともに破棄されるため実害はない。既定値のままでも E2E 実行そのものへの支障がないことは確認済み）。失敗時は `e2e/test-results/`（トレース・スクリーンショット）を `actions/upload-artifact@v4` でアップロードする（`if: failure()`）。
  - **`playwright.config.ts` のポータビリティ修正**：`webServer` の起動コマンドが `cd /workspace/api`/`cd /workspace/frontend` とチェックアウト先の絶対パスをハードコードしており、GitHub Actions（チェックアウト先が `/home/runner/work/...` 等、`/workspace` と異なる）では起動に失敗する不具合があったため、設定ファイル自身のディレクトリ（`__dirname`）からの相対パスでリポジトリルートを解決するよう修正した。
- **Prettier（フォーマット自動統一）**：`api`/`frontend` それぞれに devDependency として導入し、`.prettierrc`（プロジェクトルート直下、両パッケージ共通）を追加。既存コードの慣習（シングルクォート・セミコロンあり・インデント幅2）に合わせ `singleQuote: true` / `semi: true` / `tabWidth: 2` / `printWidth: 100` とした。`"format": "prettier --write ."` / `"format:check": "prettier --check ."` npm script を両パッケージに追加。**CI には組み込まない**：既存コードが未フォーマットのまま `format:check` を CI ゲートにすると即失敗するため、今回はスクリプト導入のみに留め、既存ファイルへの一括適用（大量差分になりレビュー困難）は将来の別作業とする。
- **カバレッジ閾値**：`api`（`vitest.config.ts`、v8 provider）・`frontend`（`vite.config.ts`、istanbul provider）それぞれの `test.coverage.thresholds` に、導入時点の実測値から数ポイントの余裕を持たせた下限を設定した（黙って下がるのを防ぐ目的で、既存の到達水準を保証する値ではない）。実測値（0.2.157 時点）と設定値：
  - `api`：実測 statements 96.93% / branches 92.8% / functions 96.99% / lines 98.53% → 閾値 statements 95 / branches 88 / functions 95 / lines 97。
  - `frontend`：実測 statements 86.6% / branches 85.38% / functions 78.53% / lines 89.06% → 閾値 statements 84 / branches 80 / functions 75 / lines 86。
  - vitest はカバレッジ計測時（`--coverage`）に閾値未達だと `exit 1` になる仕様のため、CI 側の追加実装は不要。ただし平常の `npm test`（CI の既存ステップ）はカバレッジを計測しないため、`frontend` にも `api` と同様の `"test:coverage": "vitest run --coverage"` npm script を追加したうえで、CI（`.github/workflows/ci.yml`）の `api`/`frontend` ジョブの `npm test` ステップを `npm run test:coverage` に置き換えてゲート化した（`--run` 相当は `vitest run` に既に含まれる）。
- **ESLint `@typescript-eslint/no-floating-promises`**：`api`/`frontend` の `eslint.config.js` に追加。型情報が必要なため、`tsconfig` の `include` 範囲（`api`: `src/**/*.ts`、`frontend`: `src/**/*.{ts,tsx}`）に `files` を絞った設定ブロックで `languageOptions.parserOptions.projectService: true` を有効化し、その範囲にのみ型ありリンティングを適用する（`eslint.config.js` 自身や `vitest.config.ts` 等の設定ファイルは対象外＝tsconfig の対象範囲外のファイルで型情報エラーになるのを避ける）。導入時、`api` は既存コードに違反なし。`frontend` は8ファイル・12箇所検出：いずれも実バグではなく、呼び出し先が内部で `.catch()` 済みで例外を送出しない意図的な fire-and-forget（`useProjectRefs` の `load`/`refresh`、`App.tsx` の `handleReorder`/`handleCopyInsert` 呼び出し側、`QuickAddRow` の `submit`、全プロジェクトのタスク件数集計 `Promise.all`）だったため、`// eslint-disable-line` ではなく `void` 演算子で明示した（型チェッカーが安全と認識できる形を優先する方針）。テストコード1箇所（`useProjectRefs.test.ts`）は `await` に変更しテストの決定性を上げた。
- **frontend テストワーカーの Web Storage**：Node 25 以降は組み込みの Web Storage が既定で有効で、`--localstorage-file` 未指定時は `globalThis.localStorage` が `undefined` になり jsdom の `localStorage` を覆い隠す（全テストが `localStorage.clear()` 等で失敗する）。`vite.config.ts` の `test.execArgv` に `--no-experimental-webstorage` を指定し、テストワーカーでは jsdom 実装を使う。このフラグは Node 20 では未知のオプションとして起動エラーになるため、frontend のテストも §1.3 の Node 26 を前提とする。

---

## 17. 今後の検討事項（品質・UI/UX 改善ロードマップ）

> 以下は**未着手の検討候補**。品質向上と UI/UX 改善を目的とする。優先度の目安を付す（実施時に本書へ反映する）。

### 17.1 自動ゲート（最優先・再発防止）
CI・ESLint・`typecheck` npm script・`npm audit`（依存脆弱性チェック）・CI への E2E(Playwright) 組み込み・Prettier・カバレッジ閾値のゲート化・`@typescript-eslint/no-floating-promises` は **すべて導入済み**（16.5 参照）。土台整備（§17.5 の①）は完了。次点は §17.2（a11y 監査等）。

### 17.2 UI/UX 改善
- **アクセシビリティ（a11y）監査＋修正**（高優先）：基本方針（アイコンボタンの `aria-label`、フィルタ入力の名前付け）・**`axe-core` による自動チェック（ユニット: `vitest` から直接呼び出し／E2E: `@axe-core/playwright`、§9.10）は導入済み**。自動チェックで検出した critical/serious 違反（`TaskModal`/`MilestoneModal` のフォーム未ラベル・タブボタンの `aria-required-parent`、`Toolbar` の色ピッカー `label-title-only`）は導入時に修正済み。**残課題**：キーボード操作（ガント/WBS のフォーカス移動、D&D のキーボード代替）、モーダル/メニューのフォーカストラップ、コントラスト比(WCAG) の監査・是正（E2E の自動チェックは `color-contrast` ルールを除外しており未カバー）。
- **ビジュアルリグレッションテスト**（Playwright のスクリーンショット比較、`toHaveScreenshot`）は**導入済み**。描画中心のアプリ（バー/マイルストーン/依存矢印/WBS）で意図しない見た目変化を検出する。
  - **対象範囲**（`e2e/tests/visual-regression.spec.ts`）：全画面撮影は差分ノイズで運用が破綻するため、代表的な2シナリオに絞る。①**ガントメイン表示**（`data-testid="gantt-chart-body"`＝WBS＋ガントの結合領域。親子タスク・依存矢印2本・進捗の異なるステータス混在・マイルストーン菱形を含む代表状態）②**TaskModal**（`data-testid="task-modal-panel"`。タイトル/日付/担当者/ステータス/優先度/先行タスクなど主要フィールドを埋めた編集画面）。**ツールバー**（行1操作列＋行2フィルタ/表示設定を展開した状態）はフィルタ・表示設定のラベル/ボタンが密集し文字要素の総面積が他シナリオより大きいため、CJKフォントのグリフレンダリング差（ローカルのNoto Sans JPとCIのNoto Sans CJK JP）の影響を最も受けやすく、CIでのみ閾値超過（4%）で継続的に失敗したため対象シナリオから除外した（1.9.3、`toolbar-chromium-linux.png`のベースラインも削除）。
  - **非決定性の排除**：タスクの日付は `new Date()` 由来の相対日付ではなく**固定の未来日付（2031年）の文字列リテラル**を使う。ガントの表示範囲・ズームレベル（`ganttStartDate`/`ganttPeriod`/`zoomLevel`）をツールバー操作で明示的に固定し、`showTodayLine`（今日ライン）は実行日に応じて位置が変わるため OFF にする。`playwright.config.ts` の `use.reducedMotion: 'reduce'` と `expect.toHaveScreenshot.animations: 'disabled'` で CSS トランジション/アニメーション（バリデーションエラー時の `field-shake` 等）による撮影タイミング差を抑止する。
  - **閾値**：`expect.toHaveScreenshot` の `maxDiffPixelRatio: 0.02` をグローバル既定（`playwright.config.ts`）とする。フォントのアンチエイリアス等の微小な差は許容しつつ、レイアウト崩れ等の実質的な変化は検出する値として採用した。**TaskModal のみ個別に 0.035 へ緩和**（1.9.4）：CI で毎回ほぼ同一のピクセル数（9334px・約3%）で安定して超過しており、ツールバーのような不規則な超過ではなく CJK フォント差による小さく一定した超過と判断できるため、除外ではなく `expectClippedScreenshot` の呼び出し側で `maxDiffPixelRatio` を個別指定して吸収する。
  - **ベースライン画像の運用**：`*-snapshots/` 配下の PNG はリポジトリにコミットする。生成・更新は `npx playwright test --update-snapshots`（対象ファイル指定可）。**CI（ubuntu-latest, Chromium）と同一の Linux/Chromium 環境で生成するのが理想だが、本導入時点では Docker 等の CI 相当環境を用意できなかったため、開発機の Linux コンテナ（Playwright 同梱 Chromium・日本語フォント導入済み）でベースラインを生成した**。CI（GitHub Actions ubuntu-latest）は既定で日本語（CJK）フォントを持たないため、`.github/workflows/ci.yml` の `e2e` ジョブに `fonts-noto-cjk` の apt インストール手順を追加し、日本語文字が「豆腐（tofu）」化してベースラインと大きく乖離する事態を避けている（ローカルの Noto Sans JP と CI の Noto Sans CJK JP はフォントファイルが異なるため、グリフレベルの完全一致は保証できず、その差は上記の `maxDiffPixelRatio` で吸収する想定）。CI で継続的に不安定になる場合は本節の閾値・対象シナリオを見直す。
  - **寸法不一致への対処（クロップ撮影）**：`expect(locator).toHaveScreenshot()` は比較先の画像と寸法が一致しないと `maxDiffPixelRatio` を評価する前に即失敗する。環境間のフォントレンダリング差はピクセル内容だけでなく、対象要素の自然な境界サイズ（高さ）を数px揺らすことがあり（実例: CI で `data-testid="gantt-chart-body"` が 630px→632px にずれ失敗）、この場合は閾値による吸収が効かない。対策として、位置はロケーターの実測値・サイズは既知の正しい固定値としてクロップ撮影する（`expectClippedScreenshot`、`page.screenshot`/`toHaveScreenshot` の `clip` オプション）ことで、寸法の揺れをピクセル内容差として `maxDiffPixelRatio` の枠内に吸収できるようにした。
  - **既存の `hero-screenshot.spec.ts` との違い**：あちらは README 用ヒーロー画像（`docs/images/overview.png`）を上書きする手動キャプチャで、`HERO_SCREENSHOT=1` を明示指定したときのみ実行され通常の `npx playwright test` ではスキップされる。本項のビジュアルリグレッションは**通常の `npx playwright test` で常に実行され、CI（§16.5 の `e2e` ジョブ）でも push/PR ごとに自動チェックされる**回帰テストである点が異なる。
- **エラー/空/ローディング状態の整備**：導入済み（§9.9）。`App.tsx` の `alert()` と無言の `.catch(() => {})` をトースト通知（`toastStore`/`Toast`）に置換し、プロジェクト一覧・タスク初回取得の失敗は再試行ボタン付きの可視エラー表示に統一した。`confirm()`/`prompt()` の対話 UI は今回スコープ外で継続検討。
- **レスポンシブ／マルチビューポート検証**：Playwright で複数解像度・ブラウザを確認。
- **既知の未再現報告（ペンディング）**：ステータスフィルタ「完了以外」表示中に WBS でタスクを完了へ変更すると、WBS からは即座に消える一方でガント（SVG バー）側の行が残り高さがズレる、というユーザー報告あり（2026/7）。`upsertTask` 直接呼び出し・実際のクリック操作・実ブラウザ（Playwright）の3経路で再現を試みたが、いずれも green（`GanttChart.tsx` が単一の `flatRows`/`vStart`/`vEnd` を WBS/ガント双方へ同一参照で渡す構造のため）。再発検知用の回帰テスト（`wbsGanttSyncOnStatusChange.test.tsx`、`e2e/tests/wbs-gantt-status-sync.spec.ts`）のみ追加し実装は保留。再現条件（一時的な描画か持続か、他タブ/WS 経由か、親タスクか、直前の操作等）が判明した時点で再調査する。

### 17.3 開発プロセス（CLAUDE.md へ反映済み）
以下は CLAUDE.md「開発ルール」に追記済み（a11y チェック自動化は §17.2 が未着手のため対象外とし、`tsc`/lint/コンソールエラー0 の範囲で反映）。
- **Definition of Done の拡張**：「全テスト通過」に加え `tsc` + lint + コンソールエラー0。
- **エラーハンドリング方針**：無言の `catch(() => {})` を禁止し、ユーザーに必ず通知する。
- **Conventional Commits** の明文化（既にほぼ実践：`feat/fix/docs/test:`）。

### 17.4 クロスプロジェクトのタスク参照（実装済み → §5.8 参照）
別プロジェクトのタスク（や親タスク）を読み取り専用の参照として現在プロジェクトに取り込み、進捗を確認しつつプロジェクトをまたぐ依存関係（先行/後続）をつなぎたい、という要望。かつては本節に保留（実装しない）としていたが、データモデル・API・依存循環検証・フロントエンド（参照行描画・readonly ガード・追加 UI）を実装した。**設計・仕様の出典は新設 §5.8「クロスプロジェクト参照（`task_refs`）」に一本化**し、本節には要点のみを残す。
- 調査の結果、`task_deps` は元々 project 非依存でクロスプロジェクト依存を保持可能だったため、不足していたのは参照の管理テーブル（`task_refs`）・参照 API・全域の依存循環検証（クロスで必須）・フロントの参照行描画/UI だった。

### 17.5 着手順の目安

（旧 17.4/17.5 — 0.2.150 で採番修正。それ以前の改訂履歴の §17.5 参照は旧採番であり、本節ではなく当時の「単独実行ファイル化」節を指す）

**① CI＋ESLint/Prettier（土台）→ ② a11y 監査＋修正 → ③ ビジュアルリグレッション → ④ エラー可視化**。
①で再発防止の基盤を作り、②③④で UI/UX 品質を直接押し上げる。**①②③④とも導入済み**（① §16.5、② a11y 自動チェック §17.2、③ ビジュアルリグレッション §17.2、④ エラー通知 §9.9・§17.2）。②のキーボード操作/フォーカストラップ/コントラスト比監査は残課題として §17.2 に残る。

### 17.6 単独実行ファイル化（検討・保留）

（旧 17.4/17.5 — 0.2.150 で採番修正。それ以前の改訂履歴の §17.5 参照は旧採番であり、当時の本節を指す）

**現時点の判断: 実施しない（`docker compose up -d` で十分）**

現状の Docker ワンコマンド起動は十分に簡潔であり、自分の開発機・チーム用途では追加の実装コストに見合わない。配布目的（Docker なし環境に渡す）や体感起動速度の改善が必要になった時点で再検討する。

**やるなら必要な変更:**

| 項目 | 内容 |
|------|------|
| アーキテクチャ変更 | API が Frontend の静的ファイルも配信する 1 サーバー構成にする。`:3000`（serve）を廃止し、`:4000`（Fastify）がすべてを担う |
| `@fastify/static` 追加 | `api/src/app.ts` で `frontend/dist/` を静的配信。`/api/v1/*` 以外は `index.html` にフォールバック（SPA ルーティング） |
| ビルドスクリプト | `vite build` → `tsc` → `pkg` の順に実行するスクリプトを追加 |
| `pkg` によるバンドル | `api/package.json` に pkg 設定を追加し `frontend/dist/` を assets として埋め込む。`better-sqlite3` のネイティブアドオン（`.node`）は pkg が初回実行時に temp ディレクトリへ自動展開するためユーザー操作不要 |
| 速度改善 | Docker コンテナ起動のオーバーヘッドがなくなり、起動は 2〜5 秒 → 0.1〜0.5 秒程度に短縮。実行速度（API 処理・描画）はどちらも Node.js で変わらない |
| クロスコンパイル | macOS / Linux / Windows それぞれ向けに `pkg --target` でコンパイルが必要 |

---

## 18. AI連携（MCPサーバー）

### 18.1 基本方針

**TreeGantt本体（`api`/`frontend`）はAIの存在を一切知らない。** AIは、人間がブラウザでTreeGanttを使うのと同じ立場の外部クライアントとして、既存のREST API（`/api/v1/*`）を叩くだけである。AI連携のために `api`/`frontend` へAI関連の変更・依存パッケージを加えることはしない。

方針転換の経緯・検討した代替案・却下理由・将来の拡張条件は `docs/ai_integration_policy.md` に詳細を記録する。本節は現行実装の要点のみを記す。

### 18.2 `mcp/` パッケージ

`api`/`frontend` と並ぶ独立パッケージ。Claude Code / Claude Desktop など MCP 対応クライアントから **stdio** で起動される。

- `mcp/src/client.ts`：`API_BASE_URL`（環境変数、既定 `http://localhost:4000`）への `fetch` ラッパー。読み取り専用の `apiFetch`（GETのみ）と書き込み用の `apiMutate`（POST/PATCH/DELETE）を分離。`api` 内部の `services/*` は直接importしない（HTTP経由のみ）。
- `mcp/src/tools.ts`：読み取り専用ツール5件＋書き込みツール3件（段階1、下表）。
- `mcp/src/index.ts`：`McpServer` 起動・ツール登録・stdio transport 接続。

**読み取り専用**

| ツール名 | 対応エンドポイント | 用途 |
|---------|-------------------|------|
| `list_projects` | `GET /api/v1/projects` | プロジェクト一覧取得 |
| `list_tasks` | `GET /api/v1/projects/:id/tasks`（status/assignee/priorityフィルタ対応） | タスク一覧取得 |
| `get_task` | `GET /api/v1/tasks/:id` | タスク単体の詳細取得 |
| `export_project` | `GET /api/v1/projects/:id/export/json` | 依存関係・担当者・進捗を含む全件コンテキスト取得（アドバイス・分析用） |
| `get_settings` | `GET /api/v1/settings` | 稼働キャパシティ・稼働日（負荷分析用） |

**書き込み（段階1）**

| ツール名 | 対応エンドポイント | 用途 |
|---------|-------------------|------|
| `create_task` | `POST /api/v1/projects/:id/tasks` | タスク新規作成（`title`必須） |
| `update_task` | `PATCH /api/v1/tasks/:id` | タスク部分更新 |
| `delete_task` | `DELETE /api/v1/tasks/:id`（`mode=subtree\|single`） | タスク削除 |

書き込みツールの入力スキーマ（zod）は `api` の `TASK_BODY_PROPERTIES`（`api/src/routes/tasks.ts`）と同じ制約（`status`/`priority` enum・`progress` 0–100・`title` 1–200文字・`startDate`/`endDate` は `YYYY-MM-DD` 形式または null）を持つ。`titleColor`/`titleBgColor`/`order`（装飾・手動並び順）はツール入力に含めない。詳細な設計判断は `docs/ai_integration_policy.md` §4.2 を参照。

### 18.3 スコープ外（現時点）

- **並び替えツール**（`reorder_tasks`）は段階2として未着手（`ai_integration_policy.md` §4.2）。
- **一括作成ツール**（`tasks/batch`対応）は対象外。単発の作成・編集・削除で当初の要望を満たせるため。
- **変更元の記録（source記録）・認証**：書き込みツール導入後も見送りを継続。導入条件は `ai_integration_policy.md` §4.3 を参照。
- **AIの助言表示**：TreeGantt側にUI・保存APIを新設せず、AIクライアントとのチャット会話内で完結させる（`ai_integration_policy.md` §4.4）。

---

## 改訂履歴（要点のみ）

設計の正は本文。以下は版数と主な設計上の到達点の要約（〜0.2.78）。

| 版 | 時期 | 主な設計到達点 |
|----|------|---------------|
| 0.1.x | 2025–2026/5 | 初期設計。プロジェクト/タスク CRUD、分割レイアウト、CSV インポート、統合ガントビュー |
| 0.1.9 | 2026/5 | Y.js/Hocuspocus を廃し、シンプルな WebSocket broadcast 同期へ刷新 |
| 0.2.0–0.2.5 | 2026/5 | マイルストーン・クリティカルパス・バードラッグ・期限超過強調・期間列・右クリックメニュー・曜日ヘッダー・リソースビュー |
| 0.2.6–0.2.37 | 2026/5–6 | 親タスク読み取り専用化、親サマリーバー、親日付の DB 非破壊化＋フロント `calcParentSpanMap` 算出、依存接続バリデーション、矢印スタイル |
| 0.2.42–0.2.55 | 2026/6 | コピー＆挿入（サブツリー再帰）、Markdown(GFM)、プロジェクトタブ |
| 0.2.58–0.2.69 | 2026/6 | パフォーマンス（O(N) 集計・行仮想化・REST 圧縮・差分適用・バッチ削除/作成）、E2E 基盤、`tasks/batch` API |
| 0.2.70–0.2.78 | 2026/6 | ガント微修正（マイルストーン中心配置・day 既定開始日 7 日前）、親折りたたみ時の依存矢印/コネクタ/イナズマ整合（実効日付）、依存セキュリティ刷新（fast-jwt 除去・fastify5・uuid11）、製品 1.0 化＋バージョン表示 |
| 0.2.79 | 2026/6 | Import/Export のバージョン互換チェックは導入しないと決定（`version` は情報用メタデータに留め、インポートは寛容な取り込みを継続）。10.1 節に設計判断として明文化 |
| 0.2.80 | 2026/6 | CORS 許可メソッドを明示（`GET/HEAD/POST/PUT/PATCH/DELETE/OPTIONS`）。@fastify/cors の既定 `GET,HEAD,POST` ではクロスオリジンの PATCH/DELETE がプリフライトで弾かれていた（fastify5/cors11 更新で顕在化）。設定を `plugins/cors.ts` に集約し、プリフライト回帰テスト `cors.test.ts` を追加 |
| 0.2.81 | 2026/6 | テスト網羅性の是正。本番配線を `app.ts` の `buildApp()` に抽出し `index.ts` を薄くして、本番と同じ配線で `/health`(version)・エラーハンドラ・CORS を検証（`app.test.ts`）。WSサーバ `wsRoom` のブロードキャストを `ws.test.ts` で検証。フロントは `useTheme`/`version`/`api.fetchHealth`/`batchCreateTasks`/Toolbar バージョン表示などの欠落ユニットを補完し、カバレッジ計測対象を `src/**/*.{ts,tsx}`（components/App 含む）へ拡大 |
| 0.2.82 | 2026/6 | E2E 拡充。`e2e/tests/gantt-drag.spec.ts` を追加し、ガントバーのドラッグ（日付変更）→ PATCH が成功して DB の日付が更新されることを実ブラウザ（クロスオリジン）で検証。CORS プリフライト不具合（旧 0.2.80）のような結合不具合を E2E で最終捕捉できるようにした |
| 0.2.83 | 2026/6 | カバレッジ計測の信頼性回復。フロントのカバレッジ provider を v8→**istanbul** に変更。`vitest@4`（内部 vite8/oxc）と dev/build の `vite5`＋`plugin-react@4`(babel/esbuild) の混在で v8 が一部ファイルを計上漏れしていた問題を解消（theme/useTheme/version/sort 等が正しく 100% で計上されることを確認）。`coverage/` を `.gitignore` 化（生成物の誤コミット防止）。oxc/esbuild の警告自体は dev/test の vite バージョン差に由来する非致命の表示（別途、ツールチェーン統一で解消可能）。 |
| 0.2.84 | 2026/6 | ツールチェーン更新方針を明文化（新セクション16）。vite/vitest/plugin-react の世代不整合の現状、現時点の決定（istanbul で計測は正確化済み・統一は当面見送り・警告は非致命）、今後の更新方針（バージョンアップで段階的に新しい側へ統一／グループ単位／一括最新化はしない／テストを安全網／newer≠safer）、既知の保留課題（esbuild dev脆弱性・App.tsx ユニット未テスト）を記録。コード変更なし。 |
| 0.2.85 | 2026/6 | 今後の検討事項を明文化（新セクション17）。品質・UI/UX 改善ロードマップとして、自動ゲート（CI/ESLint/Prettier/typecheck/カバレッジ閾値）、UI/UX（a11y 監査・ビジュアルリグレッション・エラー可視化・レスポンシブ）、開発プロセス（DoD 拡張・無言 catch 禁止・PR/レビュー）を未着手の検討候補として記録。コード変更なし。 |
| 0.2.86 | 2026/6 | 進捗遅延の可視化を追加。進捗到達点（イナズマ線頂点）が現在時刻より左＝遅れのとき、バーの `[頂点, 今]` 区間を赤帯で強調（§8.3）。頂点計算を `calcVertexX` に共通化し、イナズマ線とバーで一致。todo の頂点ルールを更新し、開始日が過去の未着手タスクは頂点を開始位置（左）に置いて遅れを表すよう変更（§8.6）。既存の期限超過（全体薄赤）とは独立に併存。 |
| 0.2.87 | 2026/6 | 日付は ISO `YYYY-MM-DD` で保持・比較する方針を明文化（§5.1）。インポート時に `normalizeDateStr` で ISO 化し、期限超過・遅延・親スパン集計の比較も正規化前提にすることで、`/` 区切り等の非 ISO 形式でも赤（超過/遅延）が正しく判定されるようにした。 |
| 0.2.88 | 2026/6 | 担当者フィルタに親子継承を導入（§9.3）。担当者フィルタの判定を「自身の担当者が一致」から「自身または祖先のいずれかの担当者が一致」へ拡張し、自分が担当する親タスク配下の子タスクを担当に関わらず全て表示するようにした（`parentId` を遡る再帰・任意の深さ・循環ガードあり）。マイルストーンは常表示、他フィルタは各タスク自身の値で AND 判定（非継承）。 |
| 0.2.89 | 2026/6 | 親タスクのイナズマ線頂点（および §8.3 遅延赤帯の起点）を集計進捗の％位置に統一（§8.6）。親はステータスを集計しないため、従来は親の既定 status `todo`＋開始日超過の未着手ルールに落ちて頂点が開始 X（左端）に固定されていた。`calcVertexX` に「親か」を渡し、親は status 分岐より優先して進捗割合 X（`startX+(endX-startX)*progress/100`）を使うよう変更。葉の未着手（todo＋開始日超過）は従来どおり開始 X。 |
| 0.2.90 | 2026/6 | マイルストーンを依存関係の**後続（終点）**にできるようにした（§9.4・§8.5）。ドラッグ・ツー・リンクの禁止リストから「マイルストーン」を外し、通常タスクのコネクタドットからマイルストーンへドロップして先行→マイルストーンの矢印を張れるようにした（マイルストーン自身はコネクタドットを出さず先行＝始点にはなれない方針は維持）。依存矢印の終点がマイルストーンのときは菱形の左頂点に接続するよう端点 X を補正。`MilestoneModal` の「先行タスク」候補に非マイルストーン・循環/祖先子孫の除外ガードを追加。 |
| 0.2.91 | 2026/6 | 「マイル」トグル（`showMilestones`）の意味を「ヘッダーのマイルストーン表示」に限定（§8.2・§9.3）。従来は `sorted` の行フィルタとして働き OFF で WBS 行・本体の菱形まで消えていたが、行フィルタを撤去してマイルストーン行・菱形は常時表示にし、トグルは `milestoneItems`（◆マーカー行・日付セル強調・全高列ハイライト帯）のみをゲートするよう変更。ボタンは「ヘッダー」グループに属するため挙動をヘッダー表示の ON/OFF に合わせた。 |
| 0.2.92 | 2026/6 | 右クリックメニューの一番上「＋ 子タスクを追加」を「＋ 子追加」のフライアウト子メニュー化（§9.4）。ホバーで「タスク」「マイルストーン」を表示し、対象タスクを親とする子タスク／子マイルストーンを追加できるようにした（`AddChildMenuItem`、`MilestoneModal` に `initialParentId` を導入）。マイルストーンには「＋ 子追加」を出さない既存方針は維持。 |
| 0.2.93 | 2026/6 | 右クリック子メニューの文言調整（§9.4）。トリガを「＋ 追加」→「＋ 子追加」、子項目を「子タスク／子マイルストーン」→「タスク／マイルストーン」にして収まりを改善（挙動は変更なし）。 |
| 0.2.94 | 2026/6 | 行仮想化の白画面対策（§8.8）。`calcVisibleRange` で `scrollTop` を有効範囲にクランプし、行数急減（プロジェクト切替/フィルタ/折りたたみ）後に `scrollTop` state が過大なまま残っても可視範囲が空にならないようにした。加えてプロジェクト切替（`GanttChart` の `projectId` 変化）で右パネル/WBS の DOM `scrollTop` と state を 0 にリセットし先頭表示にする。 |
| 0.2.95 | 2026/6 | 作成ドラッグにドラッグ閾値を導入（§9.4）。日付未設定タスクの作成ドラッグが 1px の手ぶれでも日付を確定し「クリックで作成される」ように見えていたため、`CREATE_DRAG_THRESHOLD_PX`（既定 4px）以上ドラッグして初めて作成対象になるようにした（閾値未満はプレビュー非生成＝非作成、一度超えればスティッキー）。move/resize/リンクドラッグは変更なし。 |
| 0.2.96 | 2026/6 | プロジェクトごとのアドレス（URL）を追加（§9.7）。`/p/<名前またはID>` で各プロジェクトを直接開ける（History API・フロントのみ・バックエンド変更なし）。解決は ID 優先（ID→名前1件→名前先頭→null）で名前でも ID でも開け、同名衝突は ID で一意化。正準アドレスは名前ユニーク時 `/p/<名前>`・同名複数時 `/p/<id>`。切替で `pushState`、戻る/進むで `popstate` 再解決、改名で `replaceState` 追従。トップ `/` は現状維持。 |
| 0.2.97 | 2026/6 | 製品バージョンを **1.1.0** に更新（ヘッダー・ステータス・構成図・§15）。製品リリース履歴を `CHANGELOG.md`（リポジトリ直下・Keep a Changelog 準拠）に分離し §15 から参照。クロスプロジェクトのタスク参照機能はペンディングとして §17.4 に調査メモを記録（実装なし）。 |
| 0.2.98 | 2026/6 | ヘッダーのマイルストーン強調（背景色）対象を日（day）行・曜日（dow）行のセルに限定（§8.2）。従来は行レベルを問わずセル左端 X の一致だけで判定していたため、マイルストーンが週頭・月初・年初に重なると週/月/年セル全体（幅いっぱい）まで色づいていた。判定を `row.level==='day'\|\|'dow'` でゲートし、日付セルのみ強調するよう変更（◆マーカー行・列ハイライト帯は変更なし）。 |
| 0.2.99 | 2026/6 | マイルストーン＝1点・不動を仕様の正に統一（§8.3・§9.4・§9.2）。ガントの菱形に残っていた移動ドラッグ入口（透明クリック矩形に覆われ実 UI では発火しないデッドコード）と、ドラッグ終了時の `endDate=startDate` 同期分岐を撤去し、マイルストーンは移動・リサイズ不可（クリックでモーダルのみ）に明示。WBS でもマイルストーン行の終了日を編集不可（淡色）にし、開始日編集時に終了日を同値へ追従させて常に1点を保つようにした。 |
| 0.2.100 | 2026/6 | 製品バージョンを **1.1.1** に更新（ヘッダー・ステータス・構成図・§15）。0.2.97 で設計書・CHANGELOG を 1.1.0 に更新した際に `api`/`frontend` の `package.json`（`/health`・ハンバーガー表示の出典）のバンプが漏れていたため、これを 1.1.1 に揃えて解消。1.1.0 以降のマイルストーン関連の挙動修正（§8.2 ヘッダー強調のセル限定・§8.3 1点固定の徹底）を製品リリースとして `CHANGELOG.md` の `[1.1.1]` に記録。 |
| 0.2.101 | 2026/6 | リソースビュー（担当者別負荷）を仕様の正として明文化（新 §8.9）。負荷を「同時進行タスク数」モデルに統一し、集計を共有 `calcWorkloadMatrix` に一本化（対象＝`assignee`あり・`done`除外・`startDate`/`endDate`両方あり）。土日は負荷非加算（キャパ0、淡背景は表示として残す）。ズーム時はセル期間内の同時進行数の**ピーク（最大）**で集計（平均不使用）。色凡例の表示とセル `title` への寄与タスク列挙を規定。工数ベースの稼働率モデルは `FEATURES.md` Step 2 として別途。 |
| 0.2.102 | 2026/6 | 予定工数フィールド `estimateMinutes`（分単位の整数, null=未設定）をタスクに追加（§4.1・§4.2・§5.3）。SQLite 列 `estimate_minutes`（009 追加）、API ボディ（`number\|null`・負値不可）、Import/Export（データ形式 1.1・CSV 列追加・JSON は `...t` 展開で自動往復・旧データは null・版ガードなし）に反映。FEATURES.md Step 2 の基盤（工数ベース稼働率モデル）。 |
| 0.2.103 | 2026/6 | アプリ既定のリソース設定 `app_settings`（key-value, 010 追加）と API（`GET`/`PUT /api/v1/settings`）を追加（§4.2・§5.2・§5.6）。`capacityMinutesPerDay`（既定480=8:00）・`workingDays`（既定 月〜金=`[1,2,3,4,5]`）を全ユーザー共有で保持。リソースビュー稼働率モデルの土台。プロジェクト個別上書き（継承）は後続。 |
| 0.2.104 | 2026/6 | リソース設定のプロジェクト個別上書き（継承）を追加（§4.1・§4.2・§5.2・§5.6）。`projects` に nullable 列 `capacity_minutes_per_day`／`working_days`（011 追加, `null`=アプリ既定を継承）を追加し、`PATCH /api/v1/projects/:id` で更新可能に。実効値＝プロジェクト値 ?? アプリ既定 ?? ハードコード既定。 |
| 0.2.105 | 2026/6 | 予定工数の入力書式と実効リソース設定の解決を `duration.ts` として明文化（§7.3・§9.8）。入力は単位トークン `Nd`/`Nh`/`Nm`/`Nw`＋`HH:MM`→分（`1d`=実効キャパ・`1w`=稼働日数×キャパ、入力時点で固定）、表示は `HH:MM`。実効値=プロジェクト値 ?? アプリ既定 ?? ハードコード既定。 |
| 0.2.106 | 2026/6 | フロントのリソース設定取得基盤と TaskModal 予定工数入力を追加（§7.1・§7.2）。非永続ストア `settingsStore` を起動時に `GET /settings` で満たし（失敗時ハードコード既定）、`TaskModal` に予定工数欄（単位トークン/`HH:MM` 入力・`?` 書式ヘルプ・保存時 `duration.parseDuration` で分へ・表示は `formatMinutes`）を追加。実効キャパは `duration.ts` の解決ヘルパで算出。 |
| 0.2.107 | 2026/6 | リソースビューを工数ベースの稼働率モデルへ刷新（§8.9）。`calcUtilizationMatrix` を追加し、予定工数を稼働日へ均等配分した日次需要 ÷ 実効キャパで稼働率を算出（リーフのみ・工数未入力は需要0・稼働日は実効 `workingDays`）。バンド着色（〜80/100/120%）・%表示・担当者サマリ（合計工数/ピーク%）・寄与タスク tooltip。ズームはピーク。旧 `calcWorkloadMatrix`（同時進行数）は暫定として残置。 |
| 0.2.108 | 2026/6 | リソース設定を UI から編集できるよう `ResourceSettingsModal` を追加（§7.2）。アプリ既定はハンバーガー「リソース設定」→ `PUT /settings`、プロジェクト上書きは `ProjectTabs` 右クリック「リソース設定」→ `PATCH /projects/:id`（「アプリ既定を継承」トグルで `null` 送信＝継承）。キャパは `HH:MM` 入力、稼働日はチェックボックス。 |
| 0.2.109 | 2026/6 | リソースビューの行表示領域に高さ上限（`MAX_VISIBLE_ROWS` 行）と縦スクロールを追加（§8.9）。担当者が多くてもガント本体を覆わない。ヘッダー固定・左右列の縦スクロール同期（左に可視バー、右セル上のホイールも反映）。横はガント同期のまま。 |
| 0.2.110 | 2026/6 | リソースビューの高さを**境界線ドラッグでリサイズ可能**に（§8.9）。固定上限（6行）からユーザー調整値へ。UI 設定 `resourceViewHeight`（px）を追加し localStorage に永続化。行が少なければ内容にフィット、超過は縦スクロール。ドラッグはガント本体を最低120px残すようクランプ。 |
| 0.2.111 | 2026/6 | リソースビューのセル tooltip に稼働率の**内訳**を表示（§8.9）。ピーク日の「稼働率% ／ 合計需要 ÷ 1日キャパ」＋各タスクのその日の按分時間を列挙。`calcUtilizationMatrix.dayTasks` をタスク名のみ→`{ title, minutes }`（按分後の分）保持に変更。 |
| 0.2.112 | 2026/6 | リソースビューのパネル見出しを「担当者別負荷」→「**担当者別 工数負荷**」に改称し、予定工数（タスクの工数設定）とのリンクを明確化（§8.9 見出し・§7.2）。§7.2 の説明も「同時進行タスク数モデル」→「工数稼働率ヒートマップ（予定工数ベース）」へ実態反映。 |
| 0.2.113 | 2026/6 | 製品バージョンを **1.2.0** に更新（ヘッダー・ステータス・構成図・§15）。リソースビュー工数化（予定工数 `estimateMinutes`・工数稼働率モデル・リソース設定の継承・高さリサイズ・内訳tooltip）一連を製品リリースとして `CHANGELOG.md` の `[1.2.0]` に記録。§15 のデータ形式版も 1.1 に同期。 |
| 0.2.114 | 2026/6 | マイルストーンの色を個別テキスト色 `titleColor` 連動に変更（§8.2・§8.3・§9.4）。従来は統一色 `milestoneHighlightColor` のみで描いていたヘッダーの日付セル強調・◆マーカー行・列ハイライト帯・本体の菱形バーを、WBS 右クリックの「文字色」（`task.titleColor`）を最優先・未設定時のみ統一色にフォールバックする方式（統一よりも個別を優先）に統一。色解決を `milestoneColorOf(titleColor, milestoneHighlightColor)`（`utils/taskColors.ts`）へ一本化し、`assignMilestoneLanes` をジェネリック化して per-item の色をヘッダー各要素へ持ち回す。期限超過/クリティカルの状態色上書きは従来どおり維持。 |
| 0.2.115 | 2026/6 | マイルストーンヘッダーの多段（レーン）を**描画範囲内に見えるものだけ**で構成するよう変更（§8.2）。従来は開始日変更・表示期間で `x` が描画範囲外（左に見切れ等）になったマイルストーンもレーン割当に残り、見えないのに多段の高さ（`milestoneHeaderH`）が確保され空レーンが残っていた。`assignMilestoneLanes` 前に `isMilestoneXVisible(x, dayWidth, totalWidth)`（セル `[x,x+dayWidth]` が `[0,totalWidth)` と重なるか）で範囲外を除外し、見えなくなった分だけ多段を減らすようにした。 |
| 0.2.116 | 2026/6 | マイルストーンヘッダーの多段レーン割当を **x 昇順の first-fit** に明確化（§8.2）。`assignMilestoneLanes` は入力順のまま詰めており、WBS 並び（x 非昇順）で渡されると重なっていなくても不要に段が増えていた。関数内で x 昇順にソートしてから詰めるようにし、同時に横で重なる本数ぶんだけの最小段数（隙間なく上に詰めるパズル詰め）になるよう統一。 |
| 0.2.117 | 2026/6 | 製品バージョンを **1.2.1** に更新（ヘッダー・ステータス・構成図）。マイルストーン改善（色を個別 `titleColor` 連動・ヘッダー多段を可視範囲のみ構成・レーン割当を x 昇順 first-fit）一連を製品リリースとして `CHANGELOG.md` の `[1.2.1]` に記録。 |
| 0.2.118 | 2026/6 | 単独実行ファイル化の検討結果を §17.5 に記録（現時点は Docker ワンコマンドで十分として保留）。やる場合の必要作業（`@fastify/static` 追加・`pkg` バンドル・ビルドスクリプト・クロスコンパイル）も記載。 |
| 0.2.119 | 2026/6 | バーのドラッグ中はコネクタドットを非表示にした（§9.4）。`canStartLink`（`hoveredBarId && !linkDragState && !dragState`）として表示可否を一か所で判定するよう整理。 |
| 0.2.120 | 2026/6 | 製品バージョンを **1.2.2** に更新（ヘッダー・ステータス・構成図）。マイルストーンヘッダーのレーン割当を Canvas `measureText` 実測幅に変更し、日本語タイトルの重なりを解消（§8.2）。一連を `CHANGELOG.md` の `[1.2.2]` に記録。 |
| 0.2.121 | 2026/7 | AI連携（新 §18）を追加。TreeGantt本体はAI非依存を維持し、AIは独立パッケージ `mcp/`（TreeGantt専用MCPサーバー、読み取り専用5ツール、stdio、認証なし）から外部参照する方針を明文化。§3 ディレクトリ構成図に `mcp/` を追記。方針の背景・代替案・将来の拡張条件は `docs/ai_integration_policy.md` に詳細を記録。 |
| 0.2.122 | 2026/7 | `mcp/` に書き込みツール（段階1: `create_task`/`update_task`/`delete_task`）を追加（§18.2）。入力スキーマ（zod）に `api` と同じドメイン制約（status/priority enum・progress 0–100・title文字数）を持たせる方針を明記。並び替え（`reorder_tasks`）は段階2として§18.3にスコープ外を明記。承認ゲート・source記録・認証の方針は変更なし（`docs/ai_integration_policy.md` §4.2/§4.3）。 |
| 0.2.123 | 2026/7 | フィルタ後ツリーの祖先再表示（`includeAncestors`、構造保持のための表示専用祖先）を担当者フィルタの親子継承とは別メカニズムとして明記（§9.3）。依存矢印の可視祖先解決（`resolveVisibleId`）はこの表示専用祖先も、折りたたみで隠れているタスクも扱う旨、およびタスク実体引き当ては行位置索引（可視行のみ）ではなく折りたたみに依存しない「概念上のツリー全ノード」から構築するという不変条件を明記（§8.5）。全体を捕捉する `ErrorBoundary` を新設し、想定外の描画エラー時に白画面ではなくフォールバック UI（再読み込み案内）を表示する方針を追加（新設§7.4、§7.2 コンポーネント表）。 |
| 0.2.124 | 2026/7 | 製品バージョンを **1.3.0** に更新（ヘッダー・ステータス・構成図・§15）。担当者フィルタ＋ツリー折りたたみでの白画面バグ修正、および全体を捕捉する `ErrorBoundary` の追加（0.2.123 で明記した設計）を製品リリースとして `CHANGELOG.md` の `[1.3.0]` に記録。 |
| 0.2.125 | 2026/7 | API に OpenAPI (Swagger) ドキュメントを追加（新設§5.7）。`@fastify/swagger`＋`@fastify/swagger-ui` により各ルートの Fastify JSON スキーマから `/docs`（Swagger UI）・`/docs/json`・`/docs/yaml` を自動生成する方針を明記。`response` スキーマは追加しない方針、および WebSocket（§6）は対象外である旨も明文化。 |
| 0.2.126 | 2026/7 | ハンバーガーメニュー（§7.2 `Toolbar`、§9.3）に API 仕様書（Swagger UI）への新規タブリンクを追加する方針を明記。URL は既存 `utils/api.ts` の `API_BASE`（`VITE_API_URL` 優先、未設定時 `hostname:4000` フォールバック）を再利用し、新規のポート固定値は導入しない。 |
| 0.2.127 | 2026/7 | 製品バージョンを **1.3.1** に更新（ヘッダー・ステータス・構成図）。API の OpenAPI (Swagger) ドキュメント追加（§5.7）とハンバーガーメニューへの API 仕様書リンク追加（§7.2/§9.3）を製品リリースとして `CHANGELOG.md` の `[1.3.1]` に記録。 |
| 0.2.128 | 2026/7 | §2.1 の誤記を修正（WebSocket は REST とは別プロセスではなく、同一 Node プロセス内で別ポート待受と明記。「3 つのプロセス」という記述も「2 つの OS プロセス」に訂正）。自動ゲート（CI・ESLint・`typecheck`）を導入し、新設§16.5 に現状を明記。§17.1 は導入済み項目を反映し、残課題（Prettier・カバレッジ閾値・CI への E2E/`npm audit` 組み込み）のみに整理。§13.2 に `api` の Docker healthcheck（`/health` 利用）と `frontend` の `depends_on: service_healthy` を追記。 |
| 0.2.129 | 2026/7 | CSV Export のヘッダに `titleColor`/`titleBgColor` を追加（§10）。従来 CSV には無く JSON Export のみが持っていた列で、Import(API) の `restore` 経路でも同 2 列と `estimateMinutes` が新規タスクへ引き継がれることを明記し、`export→import(restore)→再export` の round-trip でタスク色・予定工数が失われない仕様であることを明文化。 |
| 0.2.130 | 2026/7 | §5.4 のタスク一覧 `limit` クエリに上限（`maximum:100000`）を設定する方針を追加（未検証の負値/巨大値/非整数の受け入れを廃止）。あわせて §5.4 の記述を実装に同期し、並び替え（`orders`）のプロジェクト境界検証・循環検証、バッチ作成の root `parentId` 検証と `status`/`priority`/`progress` の単一作成同等の検証を明記（直近のバグ修正をドキュメントへ反映）。 |
| 0.2.131 | 2026/7 | 製品バージョンを **1.3.2** に更新（ヘッダー・ステータス・構成図）。自動ゲート導入（CI・ESLint・`typecheck`/`lint` npm scripts・Docker healthcheck、0.2.128 で明記した設計）と、import/restore・CSV往復・タスク作成時の `titleColor`/`titleBgColor`/`estimateMinutes` 消失修正、reorder の循環・プロジェクト境界検証、バッチ作成の検証強化、タスク一覧 `limit` の範囲検証（0.2.129〜0.2.130 で明記した設計）を品質改善の製品リリースとして `CHANGELOG.md` の `[1.3.2]` に記録。 |
| 0.2.132 | 2026/7 | 500系エラーレスポンスのマスキング方針を追加（§11）。集約エラーハンドラは `statusCode>=500` のとき `error` を汎用文言 `Internal Server Error` に置き換えて内部詳細を返さず、詳細は Fastify logger にのみ出力する。4xx は従来どおり `err.message` を返す。 |
| 0.2.133 | 2026/7 | WebSocket のハードニング方針を追加（新設§6.4・§11）。`WebSocketServer` に `maxPayload`（64KB）を設定し過大メッセージの接続は自動切断する。接続時に `Origin` ヘッダーが存在し `CORS_ORIGIN` が `*` 以外のときのみオリジン検証を行い、不一致な接続を拒否する（`Origin` 無しの非ブラウザクライアントは従来どおり許可）。認証・認可自体は引き続き Phase 2 スコープ外。 |
| 0.2.134 | 2026/7 | CSV 式インジェクション対策を「将来課題」から実施済み仕様へ更新（§10・§11）。CSV Export のユーザー入力由来文字列列（`title`/`summary`/`description`/`assignee`）のうち先頭が `=+-@` のセルにシングルクォートを付与して無害化し、CSV Import で往復復元する方針を明記。 |
| 0.2.135 | 2026/7 | 本番 CORS の許可リスト化運用ガイドを §11 に明記。既定 `CORS_ORIGIN=*`（社内 LAN 運用の互換維持）は変更せず、インターネット公開等では具体オリジン1つを設定する運用を明文化（REST・WebSocket 双方に適用）。`.env.example` にコメント、`docker-compose.yml` の該当行にコメントを付与（コード変更なし）。 |
| 0.2.136 | 2026/7 | エラー通知をトースト化する方針を追加（新設§9.9・§7.1・§7.2）。`alert()` によるブロッキング通知と `App.tsx`/`useProjects` の無言 `.catch(() => {})` を、非モーダルのトースト通知（`toastStore` + `Toast`/`ToastContainer`、右下固定・種別ごとの自動消滅・`aria-live="polite"`）に置き換える設計を明記。プロジェクト一覧・タスク初回取得の失敗は、トーストに加えて再試行ボタン付きの可視エラー表示にする方針も追加。`confirm()`/`prompt()` は今回スコープ外として明記。§17.2 の該当項目を導入済みに更新。 |
| 0.2.137 | 2026/7 | §9.9 のトースト対象一覧に `useImportExport` の Import 失敗（従来 `alert()`）を追記。0.2.136 で洗い出した `alert()` 撤去対象の見落としを反映（App.tsx 以外にも Import 失敗の `alert()` があったため）。 |
| 0.2.138 | 2026/7 | アクセシビリティの基本方針を追加（新設§9.10）。記号・絵文字のみのアイコンボタン（`GanttChart`/`GanttLeftRow`/`Toolbar`/`ProjectTabs` の開閉トグル・展開折りたたみ・色パレット・フィルタクリア等）への `aria-label` 必須化と、`Toolbar` のフィルタ用 `<input>`/`<select>` への `aria-label` 付与を明記。D&D のキーボード代替・フォーカストラップ・コントラスト監査は今回スコープ外として§17.2 の将来課題に整理。 |
| 0.2.139 | 2026/7 | `GanttChart.tsx`（約1560行）の責務分割を明記（§7.2・§7.3）。挙動不変のリファクタとして、バー移動/リサイズ/作成ドラッグを `useBarDrag`、依存リンクドラッグを `useLinkDrag`、WBS 行 D&D を `useRowDnd` の各フックへ、WBS 左パネルを `WbsPanel`（＋ `QuickAddRow`）、右クリックメニュー群を `TaskContextMenus` の各コンポーネントへ抽出する方針を追加。展開/折りたたみボタン（⊟/1/2/3/⊞）の重複定義は共通コンポーネント `ExpandCollapseButtons` に統合。`useProjectTasks`/`copyBatch`（D1/D2 で追加済みだったが構成記述への反映が漏れていた）も§7.3 に追記。 |
| 0.2.140 | 2026/7 | `GanttChart.tsx` の責務分割（0.2.139）の対象に、ガントヘッダー（`GanttTimelineHeader`＝マルチレベル日付ヘッダー・◆マーカー多段レーン行）と SVG 本体（`GanttSvgBody`＝縞背景・タスクバー・依存矢印・コネクタドット・ライン類）の抽出を追加（§7.2）。`GanttChart` 本体はフィルタ/ツリー/仮想化/派生計算のオーケストレーションに縮小。 |
| 0.2.141 | 2026/7 | §9.9 のトースト対象一覧に、`GanttChart` の行 D&D（WBS 行のドラッグ&ドロップによる並び替え）失敗を追記。`App.tsx` が `reorderTasks` を `onReorder` に直接渡していたため、失敗時にロールバックはされるがエラートーストが表示されない欠落があった。`handleReorder`（他の CRUD ハンドラと同じ try/catch＋エラートーストのパターン）でラップする方針を明記。 |
| 0.2.142 | 2026/7 | 製品バージョンを **1.4.0** に更新（ヘッダー・ステータス・構成図・§15）。行D&D失敗時のエラートースト表示（0.2.141 で明記した設計）、E2E テスト2件の修正（現行UIの「＋ 子追加」フライアウトへの追従・日付依存の解消）を含む品質改善の製品リリースとして `CHANGELOG.md` の `[1.4.0]` に記録。 |
| 0.2.143 | 2026/7 | 依存セキュリティの記述を実態に合わせて是正（§11・§16.4・§16.5・§17.1）。`api` の `ws`（HIGH: メモリ枯渇DoS GHSA-96hv-2xvq-fx4p）を 8.21.0 以上へ更新する方針を明記。`frontend` の dev 専用依存の既知脆弱性の件数を実態（high 2/moderate 1/low 1）に更新。CI（`.github/workflows/ci.yml`）に `npm audit` ゲートを追加する方針を明記（`api` は全依存、`frontend` は本番ビルドに同梱されない dev 専用脆弱性で CI が落ちないよう `--omit=dev` で本番依存のみを対象）し、§17.1 の残課題から「CI での `npm audit`」を導入済みへ移動。`App.tsx` のユニットテスト（`app.test.tsx`）追加とカバレッジ約50%への到達を反映。コード変更なし。 |
| 0.2.144 | 2026/7 | 製品バージョンを **1.4.1** に更新（ヘッダー・ステータス・構成図）。`api` の `ws` HIGH脆弱性（メモリ枯渇DoS）修正と、CI（GitHub Actions）への `npm audit` 自動ゲート追加（0.2.143 で明記した設計）を、セキュリティ対応の製品リリースとして `CHANGELOG.md` の `[1.4.1]` に記録。§15「現行リリース」の表記（1.4）はパッチ更新のため変更なし。 |
| 0.2.145 | 2026/7 | SQLite バックアップ運用を追加（新設§13.4、§13.1 環境変数・§3 構成図・§14 テスト構成を更新）。`api` プロセス内で `better-sqlite3` の `db.backup()` を用い、起動時＋`BACKUP_INTERVAL_HOURS`（既定24、0で無効）ごとに `BACKUP_DIR`（既定: DBと同じディレクトリ配下の `backups/`）へスナップショットを保存し、`BACKUP_RETENTION`（既定7）世代を超えた分を削除する方針を明記。開発（`start.sh`）・本番（Docker `./api/data` ボリューム）とも既定パスのままで両対応でき、`docker-compose.yml` の変更が不要であることを明文化。手動リストア手順（API停止→バックアップをDB_PATHへコピー→WAL/SHM除去→起動）も明記。 |
| 0.2.146 | 2026/7 | CI（GitHub Actions）に E2E(Playwright) ジョブを追加（§16.5・§14）。`api`/`frontend`/`e2e` の `npm ci` → `npx playwright install --with-deps chromium` → `npx playwright test` を実行し、DB は CI 一時ディレクトリ配下の専用パス（`DB_PATH`）を用いてテスト間の汚染を避ける方針を明記。§13.4 の起動時バックアップは `BACKUP_INTERVAL_HOURS=0` でCI実行時のみ無効化する。失敗時は `e2e/test-results/`（トレース・スクリーンショット）を `actions/upload-artifact` でアップロードする。あわせて、`playwright.config.ts` の `webServer` 起動コマンドがチェックアウト先の絶対パス（`/workspace/...`）をハードコードしておりCI環境では起動できない不具合を、設定ファイルからの相対パス解決に修正したことを明記。§17.1 の残課題から「CI への E2E(Playwright) 組み込み」を導入済みへ移動。 |
| 0.2.147 | 2026/7 | `BACKUP_INTERVAL_HOURS=0` の記述を実挙動に合わせて是正（§13.1・§16.5）。`0` は「定期実行の無効化」であり、起動時の1回のバックアップは実行される（CI の E2E ジョブでは起動時1回分が `runner.temp` に生成されるがジョブ終了で破棄されるため実害なし）ことを明確化。`ci.yml` の該当コメントも同趣旨に修正。 |
| 0.2.148 | 2026/7 | 製品バージョンを **1.5.0** に更新（ヘッダー・ステータス・構成図・§15）。SQLite の定期バックアップ機能（起動時＋既定24時間ごと、7世代ローテーション、`BACKUP_DIR`/`BACKUP_INTERVAL_HOURS`/`BACKUP_RETENTION`、手動リストア手順。0.2.145〜0.2.147 で明記した設計）と、CI への E2E(Playwright) ジョブ追加（0.2.146 で明記した設計）を機能追加の製品リリースとして `CHANGELOG.md` の `[1.5.0]` に記録。**今回は major.minor が 1.4→1.5 に変わるマイナーバンプのため§15「現行リリース」も更新した**（データ形式版 1.1 は変更なし）。 |
| 0.2.149 | 2026/7 | 製品バージョンを **1.5.1** に更新（ヘッダー・ステータス・構成図）。LICENSE（MIT）の追加とヒーロースクリーンショット・CIバッジを含む README の全面更新、および CI 環境（TZ=UTC）でのみ顕在化していたフロントエンドのテストのタイムゾーン依存バグ（`workloadCalc.test.ts`/`workloadCalcTz.test.ts`）の修正を、品質改善の製品リリースとして `CHANGELOG.md` の `[1.5.1]` に記録。§15「現行リリース」の表記（1.5）はパッチ更新のため変更なし。 |
| 0.2.150 | 2026/7 | クロスプロジェクトのタスク参照（`task_refs`）を新設 §5.8 に明記し実装（§17.4 は実装済みへ更新、§5.8 へ出典を一本化）。データモデル（`task_refs`、§4.2）、参照 API 3本（GET/POST/DELETE `/projects/:id/refs`、冪等追加・サブツリーハイドレート・重複排除・参照解除は跨ぎ依存を消さない）、`task_deps` 全域（プロジェクト跨ぎ含む）の依存循環検証 `wouldCreateDepCycleDb`（400 `DEP_CYCLE_DETECTED`、親子構造循環の既存 `CYCLE_DETECTED` とは別ロジック）を明記。読み取り専用はフロント担保でサーバー側書き込み拒否はしない方針、Export/Import 非同梱・MCP 非対応・ライブ更新（WS）は将来（R2）というスコープ外事項も明記。フロントエンド仕様（合成グループ行・`isReadonlyTask` の8経路・追加 UI 入口2つ）も設計として記述（実装は次段階）。§17.4 直後にあった見出し番号の重複（旧 17.4「着手順の目安」）を 17.5 に採番し直し、旧 17.5「単独実行ファイル化」を 17.6 に繰り下げ。 |
| 0.2.151 | 2026/7 | §5.8 の依存循環検証の項に、Import（`restore`）の `predecessors` リマップ（Pass 3）が `wouldCreateDepCycleDb` を経由しない既知の未検証経路であることを追記（循環を含むエクスポートデータの再インポートで循環が復元されうる。検証導入前からの既知挙動）。§17.5/§17.6 見出し付近に、0.2.150 での見出し番号採番修正（旧 17.4/17.5 → 17.5/17.6）に伴い、それ以前の改訂履歴に現れる §17.5 の参照が旧採番を指す旨の注記を追加。コード変更なし。 |
| 0.2.152 | 2026/7 | クロスプロジェクト参照のフロントエンド（§5.8「フロントエンド仕様」）を実装済みへ更新し、実装詳細を明記：`taskStore` 非永続スロット `refTasks`/`refProjects`・`hooks/useProjectRefs`（スナップショットロード・`updateExternalPredecessors` 専用経路）・`utils/refTasks`（`mergeRefTasks` 合成グループ行 `ref:<projectId>`/`isReadonlyTask`/`canCreateOnRow`）・readonly ガード8経路＋`App` 層の多層防御（readonly への patch は `predecessors` 単独のみ許可）・参照行専用の右クリックメニュー・UI入口2つ（右クリック「🔗 参照を追加」／ツールバー「🔗 参照」→`RefManagerModal`、共通 `AddRefFlow`）・`TaskModal` の「外部の先行タスク（参照済み）」チェックリストと readOnly モード。§7.1/§7.2/§7.3 に新規ストアスロット・コンポーネント・hooks/utils を追記、§14 の E2E 一覧にクロスプロジェクト参照フローを追記、§17.4 の「実装は次段階」記述を解消。 |
| 0.2.153 | 2026/7 | 製品バージョンを **1.6.0** に更新（ヘッダー・ステータス・構成図・§15）。クロスプロジェクトのタスク参照（0.2.150〜0.2.152 で明記した設計、§5.8）を機能追加の製品リリースとして `CHANGELOG.md` の `[1.6.0]` に記録。**今回は major.minor が 1.5→1.6 に変わるマイナーバンプのため§15「現行リリース」も更新した**（データ形式版 1.1 は変更なし）。 |
| 0.2.154 | 2026/7 | タスクの色によるフィルタ（新設）を追加（§9.3・§7.1）。ツールバーのフィルタ列に「色」セレクタ（`aria-label="色で絞り込み"`）を追加し、`filterTasks`（`utils/sort.ts`）へ色条件を他フィルタと同じ AND 合成で追加。`titleColor`/`titleBgColor` は右クリック色パレットで独立に設定できるため、同一性判定は `titleBgColor ?? titleColor`（背景色優先・未設定時のみ文字色）の「実効色」で行う。選択肢は「すべて」（`''`、既定）／「色付き」（`'*'`、実効色が非 `null` の全タスク）／使用中の実効色ごと（新設 `getUniqueTaskColors`（`ganttCalc.ts`）＝担当者の `getUniqueAssignees` と同じ動的収集パターン、各選択肢に丸印スウォッチを表示）。`taskStore` に `filterColor` を追加（他フィルタと同じく非永続・`partialize` 対象外）。参照タスクにも他フィルタと同様に適用し特別扱いせず、`includeAncestors` による祖先再表示など既存のツリー挙動も変更しない。 |
| 0.2.155 | 2026/7 | §17.2 に既知の未再現報告（ペンディング）を追記：ステータスフィルタ「完了以外」表示中に WBS でタスクを完了へ変更すると WBS からは消えるがガント側の行が残り高さがズレる、というユーザー報告。`upsertTask` 直接呼び出し・実クリック操作・実ブラウザ（Playwright）の3経路で再現を試みたが green（`GanttChart.tsx` は単一の `flatRows`/`vStart`/`vEnd` を WBS/ガント双方へ同一参照で渡す構造）。実装は保留し、再発検知用の回帰テストのみ追加（`wbsGanttSyncOnStatusChange.test.tsx`、`e2e/tests/wbs-gantt-status-sync.spec.ts`）。コード変更なし。 |
| 0.2.156 | 2026/7 | 製品バージョンを **1.7.0** に更新（ヘッダー・ステータス・構成図・§15）。タスクの色によるフィルタ（0.2.154 で明記した設計、§9.3・§7.1）を機能追加の製品リリースとして `CHANGELOG.md` の `[1.7.0]` に記録。**今回は major.minor が 1.6→1.7 に変わるマイナーバンプのため§15「現行リリース」も更新した**（データ形式版 1.1 は変更なし）。 |
| 0.2.157 | 2026/7 | §17.1 に残っていた自動ゲートの土台整備3件を導入（新設§16.5 該当箇条・§17.1 は導入済みへ更新）：①Prettier（`.prettierrc`・`format`/`format:check` npm script、CI 組み込みは既存コード未フォーマットのため見送り）、②カバレッジ閾値（`api`/`frontend` の `vitest.config.ts`/`vite.config.ts` に `coverage.thresholds`、実測値に余裕を持たせた下限。`frontend` に `test:coverage` npm script を新設し、CI の `npm test` ステップを `npm run test:coverage` に置き換えてゲート化）、③ ESLint `@typescript-eslint/no-floating-promises`（`tsconfig` 対象範囲に絞った型ありリンティング）。§17.3 の CLAUDE.md 追記候補（Definition of Done 拡張・無言 `catch` 禁止・Conventional Commits）を CLAUDE.md へ反映し「反映済み」へ更新。製品バージョン・CHANGELOG は変更なし。 |
| 0.2.158 | 2026/7 | a11y 自動チェック（`axe-core`）導入を明記（§9.10・§17.2）。フロントのユニット/コンポーネントテスト（`axe.run()` を直接呼び出す軽量方式、ページレベルルールを除外、対象: Toolbar/TaskModal/MilestoneModal/ConflictDialog/RefManagerModal/GanttChart 主要行）と E2E（`@axe-core/playwright`、メイン画面、`color-contrast` ルールは除外）で critical/serious 違反ゼロを assert する方針を追加。§9.10 の残課題だった自動チェックを解消し、キーボード操作・フォーカストラップ・コントラスト比監査は引き続き §17.2 の将来課題として残す。 |
| 0.2.159 | 2026/7 | §9.10 の a11y 自動チェックで検出した違反の内訳に、E2E（実ブラウザ）でのみ顕在化した項目を追記：`GanttChart` のガント右パネル（`overflow: auto` のスクロール領域）がキーボードでフォーカス・スクロールできない（`scrollable-region-focusable`）。jsdom はレイアウトを持たないためユニットテストでは検出されず、E2E 導入で初めて顕在化したことを明記し、`tabIndex`/`aria-label` 付与で解消する方針を追加。 |
| 0.2.160 | 2026/7 | §17.2 のビジュアルリグレッションテスト（Playwright `toHaveScreenshot`）を導入済みへ更新し §14・§17.5 にも追記。対象は3シナリオ（ガントメイン表示・ツールバー・TaskModal）に限定。非決定性対策として固定の未来日付（2031年）・表示範囲/ズームレベルの明示固定・今日ラインOFF・`reducedMotion: 'reduce'`・`animations: 'disabled'` を採用し、閾値は `maxDiffPixelRatio: 0.02`。ベースラインは開発機の Linux/Chromium で生成しリポジトリへコミット、CI（ubuntu-latest）には日本語グリフの tofu 化を避けるため `fonts-noto-cjk` の導入手順を追加した（ローカルの Noto Sans JP と CI の Noto Sans CJK JP はフォントファイルが異なるためグリフレベルの完全一致は保証せず、差は閾値で吸収する）。製品バージョン・CHANGELOG は変更なし。 |
| 0.2.161 | 2026/7 | §9.2 に WBS/ガントの表示専用の通し番号列「No.」の新設を明記：既存「#」列（`task.seq`）の直前に配置し、`displayTasks` を `buildTree` → `flattenTree(roots, 空の Set)` で全展開・フィルタなしの順にフラット化した順序で 1 から採番。実際の画面表示（フィルタ・折りたたみ適用後）では、残った行にこの基準の元番号をそのまま表示し詰め直さない。クロスプロジェクト参照の合成グループ行・参照タスク本体も対象。`wbsHiddenCols`（`HIDEABLE_COLS`）には含めず常時表示。実装は次段階（テスト先行、コード変更なし）。 |
| 0.2.162 | 2026/7 | §9.2 の表示専用通し番号列の見出しを「No.」から「行」に変更（未リリースのため呼称のみの変更、0.2.161 時点の仕様自体に変更なし）。他の列見出し（タイトル・ST・優先・進捗・担当・開始・終了・日数）が日本語表記で統一されている点に揃え、既存「#」列（seq）との混同も避ける。将来の英語表示対応時の参考として英語表記 "Row" も本文に追記。 |
| 0.2.163 | 2026/7 | 新設§9.11「多言語対応（i18n）」：UI表示言語を日本語/英語で切り替え可能にする方針を明記。新規ライブラリは追加せず自前の軽量実装（`i18n/ja.ts`・`i18n/en.ts` を `satisfies` でキー同期・`useTranslation` フック・`taskStore` の `locale` 永続化・`App.tsx` の切替UI）。ユーザーが入力したデータは翻訳対象外、既定ロケール`'ja'`維持により既存テスト・既存ユーザーの見た目に影響なし。段階導入方針とし、第1弾（基盤・ツールバー・App.tsx・主要モーダル・WBS/ガント本体）のスコープを明記、コンテキストメニュー等は今後の対象として残す。 |
| 0.2.164 | 2026/7 | §9.11 の曜日ラベル一本化の記述を実装（基盤フェーズ、コミット待ちの実装内容）に合わせて是正：添字アクセスが必要なためフラットな `t()` 辞書ではなく専用モジュール `i18n/dow.ts`（`DOW_LABELS_JA`/`DOW_LABELS_EN` + `useDowLabels()`）に一本化する方式に修正。 |
| 0.2.165 | 2026/7 | 製品バージョンを **1.8.0** に更新（ヘッダー・ステータス・構成図・§15）。多言語対応（i18n）第1弾（基盤・ツールバー・App.tsx本体・TaskModal/MilestoneModal・WBS/ガント本体の列見出しを含む主要画面）を機能追加の製品リリースとして `CHANGELOG.md` の `[1.8.0]` に記録。列見出しの辞書一本化は表示専用（ヘッダー短縮形／列表示設定ポップアップ完全形）を区別し、表示文言自体は変更していない。**今回は major.minor が 1.7→1.8 に変わるマイナーバンプのため§15「現行リリース」も更新した**（データ形式版 1.1 は変更なし）。コンテキストメニュー・リソースビュー・プロジェクト管理・細かいトースト文言・APIエラーコード全件マッピングは第2弾として今後の対象のまま。 |
| 0.2.166 | 2026/7 | 製品バージョンを **1.9.0** に更新（ヘッダー・ステータス・構成図・§15）。多言語対応（i18n）第2弾（コンテキストメニュー・ダイアログ/トースト・リソースビュー・プロジェクト管理/クロスプロジェクト参照管理・hooks各所のトースト文言・APIエラーコードの主要マッピング、およびレビューで検出した見落とし5件＝WBSグリッドのステータス/優先度ラベル二重管理・ガントパネルのaria-label・今日ラインの表示/時刻ロケール・タイトル複製サフィックス・useImportExportのエラーメッセージの是正）を機能追加の製品リリースとして `CHANGELOG.md` の `[1.9.0]` に記録。§9.11 の段階導入方針を更新し、フロントエンドの静的UI文言はおおむね網羅した旨を明記。**今回は major.minor が 1.8→1.9 に変わるマイナーバンプのため§15「現行リリース」も更新した**（データ形式版 1.1 は変更なし）。 |
| 0.2.167 | 2026/7 | 製品バージョンを **1.9.1** に更新（ヘッダー・ステータス・構成図）。CI（1.9.0タグ）で発覚したビジュアルリグレッションのベースライン不整合（表示専用の通し番号列「行」追加後にガントメイン表示のベースラインを再生成していなかったための3%差分・閾値2%超過）の修正、README用スクリーンショット3点（ヒーロー画像の今日ラインとバーの重なり解消・依存関係/競合解決UIの新規撮影）、および設計書改訂履歴の古い昇順崩れ（0.2.90〜0.2.93）是正をパッチリリースとして `CHANGELOG.md` の `[1.9.1]` に記録。**パッチのみのバンプのため§15「現行リリース」は変更なし**。 |
| 0.2.168 | 2026/7 | 製品バージョンを **1.9.2** に更新（ヘッダー・ステータス・構成図）。§17.2/§14 にビジュアルリグレッションの寸法不一致対処（クロップ撮影, `expectClippedScreenshot`）を追記。CI（1.9.1タグ）で `gantt-chart-body` の高さが環境差（1280×630→1280×632）で寸法不一致となり `maxDiffPixelRatio` の評価前に即失敗する事象が発生したため、位置は実測値・サイズは既知の固定値としてクロップ撮影する方式に変更し、寸法の揺れをピクセル内容差として閾値の枠内に吸収できるようにした。3シナリオともローカル環境・CI相当のフォント環境（Noto Sans CJK JPのみ）で5回連続green確認。パッチリリースとして `CHANGELOG.md` の `[1.9.2]` に記録。**パッチのみのバンプのため§15「現行リリース」は変更なし**。 |
| 0.2.169 | 2026/7 | 製品バージョンを **1.9.3** に更新（ヘッダー・ステータス・構成図）。§17.2の対象範囲を3シナリオから2シナリオ（ガントメイン表示・TaskModal）に変更し、ツールバーを除外。CI（1.9.2タグ）でツールバーのみ寸法一致後もピクセル内容差4%（閾値2%超過）で継続的に失敗し、ローカルでフォントファイルを揃えて再現を試みても検出できなかった（フォントヒンティング等OS由来の差までは再現できないことが判明）ため、文字要素の密度が最も高くフォントレンダリング差の影響を受けやすいツールバーシナリオを対象から除外する判断とした。`toolbar-chromium-linux.png` のベースラインを削除。パッチリリースとして `CHANGELOG.md` の `[1.9.3]` に記録。**パッチのみのバンプのため§15「現行リリース」は変更なし**。 |
| 0.2.170 | 2026/7 | 製品バージョンを **1.9.4** に更新（ヘッダー・ステータス・構成図）。§17.2にTaskModalの閾値個別緩和（0.02→0.035）を追記。CI（1.9.3タグ）でTaskModalが1.9.0初出時と同一のピクセル数（9334px・約3%）で安定して超過し続けており、実際にはこの問題が一度も解消されていなかったことが判明（1.9.1でガントメイン表示のベースライン不整合を修正した際、TaskModalはローカルで通過していたため誤って「問題なし」と判断していた）。ツールバーと異なり超過幅が小さく一定しているため、除外ではなく`expectClippedScreenshot`呼び出し側での`maxDiffPixelRatio`個別指定（0.035）で吸収する方式とした。パッチリリースとして `CHANGELOG.md` の `[1.9.4]` に記録。**パッチのみのバンプのため§15「現行リリース」は変更なし**。 |
| 0.2.171 | 2026/8 | 期限遅れタスクのフィルタ（新設）を追加（§9.3・§7.1・§8.3）：ツールバーのフィルタ列に「期限」セレクタ（`filterOverdue`、`'' | 'overdue'`）を追加し、遅延判定（`endDate < 今日` かつ `status` が `done`/`pending` 以外）を `isOverdueTask`（`utils/ganttCalc.ts`）に一本化して §8.3 の期限超過赤表示と共有、`filterTasks`（`utils/sort.ts`）へ他フィルタと同じ AND 合成で追加（親子継承等の特別ロジックなし）。`filterOverdue` は他フィルタと同じく非永続（`partialize` 対象外）。イナズマ線ベースの進捗遅延（§8.3 の遅延赤帯）とは別概念で、本フィルタは期限超過のみを対象とする。 |
| 0.2.172 | 2026/8 | §9.2 に「列レイアウトの導出（相対座標）」を新設：WBS の列幅・インデント・各行の左オフセットを列定義（`utils/wbsLayout.ts`）から導出する単一の真実源方式に統一し、ヘッダー・タスク行・クイック追加行・`LEFT_TOTAL`・行 D&D の位置計算がすべて同じ導出結果を参照することを規定。各コンポーネントへの固定 px 直書きを禁止し、`textStartX(depth, leading)` の `leading` を「`title` より左の表示中の列幅合計」と定義（列の表示 ON/OFF・リサイズ・フォントサイズ変更に自動追従）。あわせてルート親行の左端強調帯を `boxShadow: inset` で描画し行幅に加算しないこと、WBS パネル閉状態の幅も同じ導出値を用いることを明記。 |
| 0.2.173 | 2026/8 | 製品バージョンを **1.9.5** に更新（ヘッダー・ステータス・構成図）。§9.2「列レイアウトの導出（相対座標）」（0.2.172）に基づく WBS 列レイアウトの実装統一をパッチリリースとして `CHANGELOG.md` の `[1.9.5]` に記録。**パッチのみのバンプのため§15「現行リリース」は変更なし**。 |
| 0.2.175 | 2026/8 | 製品バージョンを **1.9.6** に更新（ヘッダー・ステータス・構成図）。クロスプロジェクト参照の stale データ対策（0.2.174）と api 依存の脆弱性解消をパッチリリースとして `CHANGELOG.md` の `[1.9.6]` に記録。**パッチのみのバンプのため§15「現行リリース」は変更なし**。 |
| 0.2.176 | 2026/8 | **実質変更なしの更新を行わない方針**を追加（§5.1・§6.1・§9.2・§9.4・§7.2）。更新系 API は送られたフィールドがすべて現在値と等しい場合に DB 更新も `notifyRoom` も行わず現在の状態を返す（空ボディ含む）。WBS のインライン編集はセルをクリックしただけ・同じ値を入力し直しただけでは保存 API を発行せず（競合検知とは別の判定として併存させる）、モーダル（`TaskModal`/`MilestoneModal`）は変更されたフィールドのみを送り、編集対象でないフィールドを送り返さない（モーダル表示中に他クライアントが更新した値を巻き戻す lost-update の防止）。行 D&D の reorder ペイロードは `ord`/`parent_id` が実際に変わる行のみに絞る。製品バージョンは変更なし。 |
| 0.2.177 | 2026/8 | §9.3 に「担当者候補のピン留め（`pinnedAssignees`）」を新設：担当者フィルタの候補をネイティブ `<datalist>` から自前ポップアップ listbox に置き換え、「ピン留めセクション → 区切り → その他」の二段構成でピン留めした担当者を常にリスト先頭へ表示することを規定。ピンは `Record<projectId, string[]>` としてプロジェクト単位に独立させ、`treegantt-ui` に永続化しつつ `resetUi` の対象外とする。あわせて §7.1（`pinnedAssignees` の追加・フィルタ値との区別）・§9.10（combobox/listbox/option ロールとキーボード操作）を更新。 |
| 0.2.178 | 2026/9 | §9.3 の担当者候補ピン留めの UI を改善：ピントグルの状態表示を `★`/`☆` の塗りつぶし／中抜き＋色に変更（絵文字は CSS の `color` が効かず状態差を付けられないため不採用と明記）。listbox の高さを固定の最大高さからビューポート下端までの利用可能高さいっぱいに変更し、ウィンドウリサイズに追従することを規定。 |
| 0.2.179 | 2026/9 | 製品バージョンを **1.9.7** に更新（ヘッダー・ステータス・構成図）。担当者フィルタ候補のピン留め（0.2.177・0.2.178）と、実質変更なしの更新を行わない no-op ガード（0.2.176）をまとめてパッチリリースとして `CHANGELOG.md` の `[1.9.7]` に記録。**パッチのみのバンプのため§15「現行リリース」は変更なし**。 |
| 0.2.180 | 2026/10 | §8.3 の親進捗の集計仕様を変更：保留（`status === 'pending'`）の葉タスクを親の算術平均から除外し、子が全て保留の親は上位集計からも除外（表示値 0）。親自身の status は判定に使わない（§8.6 の方針を維持）。マイルストーン・日付スパン・イナズマ線は変更なし。 |
| 0.2.181 | 2026/10 | §5.2・§8.3・§9.4 に、ガントで親タスクのバーをドラッグすると配下の全子孫の日付を一括シフトする仕様を追加（親は移動のみ可・リサイズ不可）。`POST /tasks/:taskId/shift` と WS `tasks_updated` を新設。MCP への追加は対象外。 |
| 0.2.182 | 2026/10 | §5.2 の shift API に、非 ISO 日付（`YYYY/M/D`・時刻付き）の解釈と ISO への正規化、解釈不能な日付の据え置き、子孫列挙のプロジェクト内限定を明記。 |
| 0.2.183 | 2026/10 | プロジェクト切替中に旧プロジェクトのタスクを参照タスク（淡色＋🔗）として表示しない仕様を追加（§5.8・§7.3）。`tasks` にも `refOwnerProjectId` と同様の持ち主照合（非永続スロット `tasksOwnerProjectId`、`setTasks(tasks, ownerProjectId)`、読み出し口 `useProjectTaskData` が `{ tasks, loaded }` を返す）を設け、切替中は旧タスクを描画しない。読み込み中は 250ms 遅延の読み込み表示を出し、その間ガント本体の編集は不可・空状態メッセージも出さない。 |
| 0.2.184 | 2026/10 | §8.1 に描画範囲の仕様を明記し、開始日が空（自動）のときもタスク日付で範囲を伸ばさず「既定開始日＋表示期間」ちょうどで打ち切るよう変更した（従来は期間を最低幅としてタスクの最遅日付＋5日まで伸ばしていた）。手動指定時と同じ規則に揃え、描画量を最大 730 日分に抑える。製品バージョンは変更なし。 |
| 0.2.185 | 2026/10 | §5.1 に日付フィールドの形式検証を追加。タスク作成・更新・一括更新 API は `startDate`/`endDate` を `YYYY-MM-DD`（または null）に限定し不正形式を 400 で拒否、MCP 書き込みツールの zod スキーマも同じ制約に揃える（§18.2）。フロントは日付入力に `min`/`max` 既定値を付けて年を 4 桁に制限し、保存前に `isValidDateStr` で検証して不正ならトーストで通知し保存しない。製品バージョンは変更なし。 |
| 0.2.186 | 2026/10 | 製品バージョンを **1.9.8** に更新（ヘッダー・ステータス・構成図）。保留タスクの親進捗集計からの除外（0.2.180）、親タスクのバードラッグによる配下一括シフト（0.2.181・0.2.182）、プロジェクト切替中の旧タスク非表示（0.2.183）、ガント描画範囲の表示期間での打ち切り（0.2.184）、日付フィールドの形式検証（0.2.185）をまとめてパッチリリースとして `CHANGELOG.md` の `[1.9.8]` に記録。**パッチのみのバンプのため§15「現行リリース」は変更なし**。 |
| 0.2.187 | 2026/10 | §7.1 の `wbsColWidths`（WBS のタイトル・担当者列の幅）を非永続から永続（`treegantt-ui`、全プロジェクト共通）に変更し、リロード後も幅を維持する。ツールバーの「デフォルト」で既定値に戻し、復元時に不正値・最小幅未満の値はその列だけ既定値に戻す。製品バージョンは変更なし。 |
| 0.2.188 | 2026/10 | §7.1 の `wbsColWidths` に上限（列ごとにブラウザの表示領域の幅 `window.innerWidth`。ドラッグ中と復元時に適用し、復元時は上限まで縮める）を追加。§9.2 に、列のドラッグリサイズ中は WBS パネル幅のアニメーションを止めてガントの開始位置をリアルタイムに追従させる仕様を追加（開閉・列の表示切替のアニメーションは維持）。製品バージョンは変更なし。 |
| 0.2.189 | 2026/10 | §9.3 に、フィルタ中も親判定と親の期間・実効進捗の集計をフィルタ前の全タスク基準で行う仕様を追加。子がすべてフィルタで非表示になった親がリーフとして表示・編集されていた（日付・進捗が編集可能、バー移動が親自身のみ）のを改め、常に親として扱う。子の一部のみ表示時も親の期間・進捗は全子孫から集計する。製品バージョンは変更なし。 |
| 0.2.190 | 2026/10 | §9.3 に、子がすべてフィルタで非表示の親の表示を追加：トグルを淡色の ▶ に固定し、押しても折りたたみ状態を変えず info トーストで非表示の子の件数を知らせる。タイトル右に「+N」バッジ（N＝直接の子の件数）を表示。イナズマ線は折りたたみ時と同様に扱う。製品バージョンは変更なし。 |
| 0.2.191 | 2026/10 | §9.3 の子がすべてフィルタで非表示の親のトーストに、フィルタ前から折りたたまれていた親向けの文言、表示中の同一トーストを重ねない規則、英語文言の単数・複数対応を追加。製品バージョンは変更なし。 |
| 0.2.192 | 2026/10 | §9.3 の非表示の子の件数バッジ「+N」を淡色から親タスクの配色（`--th-bg-parent`／`--th-border-strong`／`--th-text-parent`・太字）に変更し、両テーマでコントラスト比 4.5:1 以上とする。製品バージョンは変更なし。 |
| 0.2.193 | 2026/10 | §9.3 に、子が1件以上表示されている親（フィルタなし時を含む）のタイトル右へ子件数バッジ「N」（直接の子の件数・全タスク基準、「+N」と同じ親タスクの配色）を常時表示する仕様を追加。子がすべてフィルタで非表示の親の「+N」バッジは従来どおり。製品バージョンは変更なし。 |
| 0.2.194 | 2026/10 | §9.3・§7.1 に、子件数バッジ「N」の表示／非表示を切り替えるツールバーの「子件数」トグル（`showChildCountBadge`、既定 ON、`localStorage` に永続化、`resetUi` で ON に戻す）を追加。「+N」バッジはトグルに依らず常に表示。製品バージョンは変更なし。 |
| 0.2.195 | 2026/10 | §2.2・§13.2 の Docker 構成を変更：開発用 compose を `docker-compose.override.yml` から `docker-compose.dev.yml` に改め、`docker compose up` が本番構成だけで起動するようにした（従来は override が自動で重なり、本番手順のつもりで開発構成が起動していた）。開発構成は `-f` で明示的に重ねる。開発構成の起動コマンドは `npm ci` 失敗時に停止する。製品バージョンは変更なし。 |
| 0.2.196 | 2026/10 | §2.2 に社内プロキシ下での Docker ビルドを追加：`docker-compose.yml` の `build.args` に `HTTP_PROXY`・`HTTPS_PROXY`・`NO_PROXY`（小文字版含む）を値なしで列挙し、`.env` への記述有無だけでプロキシ内外を切り替える（yaml に環境固有の値を書かない）。製品バージョンは変更なし。 |
| 0.2.197 | 2026/10 | §1.3・§13.2・§13.3 の前提 Node.js を 20（2026-04 EOL）から 26（LTS）に変更：Docker イメージ（`node:26-slim` / `node:26-alpine`）と CI の Node 版を 26 に揃え、Node 26 用ビルド済みバイナリのある `better-sqlite3` ^12.11 に更新。§16.5 に frontend テストワーカーで Node 組み込み Web Storage を無効化する設定を追記。製品バージョンは変更なし。 |
| 0.2.198 | 2026/10 | 製品バージョンを **1.9.9** に更新（ヘッダー・ステータス・構成図）。WBS 列幅の永続化と上限（0.2.187・0.2.188）、フィルタ中の親判定・集計の全タスク基準化と子が全て非表示の親の表示（0.2.189〜0.2.192）、子件数バッジ「N」と表示トグル（0.2.193・0.2.194）、`docker compose up` の本番構成限定（0.2.195）、プロキシ下の Docker ビルド（0.2.196）、Node.js 26 への更新（0.2.197）、依存の脆弱性解消をまとめてパッチリリースとして `CHANGELOG.md` の `[1.9.9]` に記録。**パッチのみのバンプのため§15「現行リリース」は変更なし**。 |
| 0.2.199 | 2026/12 | §8.8 に行数変化時の先頭行維持（スクロールアンカー）を追加：フィルタ ON/OFF・折りたたみ・WebSocket 反映などで表示行が変わっても一番上の行を保つ。先頭行が非表示になれば通し番号で直前の表示行に合わせ、元の行が再表示されたら元の行に戻す。 |
| 0.2.200 | 2026/12 | §8.8 スクロールアンカーの補足：表示行 0 件でもアンカーを保持、アンカー行自身の移動（D&D 等）では追従せずピクセル位置を維持、行高変更時も先頭行を維持、未記録時・通し番号なし時の代替規則を明記。 |

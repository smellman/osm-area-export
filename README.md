# osm-area-export

OpenStreetMap の行政区域（都道府県・市区町村・政令市の区・町・丁目）を選ぶか、
地図上に範囲を描いて、その範囲のポリゴン、または範囲内の地物（タグで絞り込み）を
GeoJSON でダウンロードする
Cloudflare Workers アプリです。エクスポートの条件はユーザーごとに D1 に保存され、
あとから同じ条件で再ダウンロードできます（その時点の最新の OSM データで作り直します）。

- Hono（Workers 上で SSR + JSON API）、TypeScript（サーバー・ブラウザとも）
- ログイン: `@hono/oauth-providers/openstreetmap`（OAuth 2.0 + PKCE、スコープ `read_prefs`）
- 保存先: Cloudflare D1。セッションは署名付き JWT の Cookie
- 範囲の一覧: Overpass API（`admin_level` 4=都道府県、7=市区町村、8=政令市の区、9=町・大字、10=丁目）
  - 町・丁目の境界は OSM に入っている地域だけです（例: 新宿区は町 94・丁目 80、横浜市中区は町 2・丁目 0）
- 町の境界がない区域では、町名の点（`place=neighbourhood` など）を一覧にし、選ぶとその場所へ移動して描画を始めます
- 地図で描いた範囲: 多角形（3〜500 点）。Overpass の `poly:` で絞り込み
- 名前検索と境界の表示: Nominatim
- 地物の取得: Overpass API → `osmtogeojson`
- 地図: MapLibre GL JS + tile.openstreetmap.jp の OpenMapTiles スタイル

## セットアップ

```sh
asdf install            # .tool-versions の Node.js 26 と pnpm
pnpm install
cp .dev.vars.example .dev.vars   # 値を埋める（下記）
pnpm db:migrate:local
pnpm dev                # http://127.0.0.1:8787
```

1. <https://www.openstreetmap.org/oauth2/applications> で OAuth2 アプリを登録する
   - Redirect URI: `http://127.0.0.1:8787/auth/osm`（本番用は別アプリで `https://<domain>/auth/osm`）
   - openstreetmap.org は `http://` のリダイレクト URI を `127.0.0.1` と `[::1]` にしか認めません。
     `http://localhost:...` は「HTTPS/SSL URI でなければなりません」で弾かれます
   - 権限: 「ユーザー設定を読み取る」(`read_prefs`) だけ
2. `.dev.vars` に `OPENSTREETMAP_ID` / `OPENSTREETMAP_SECRET` / `SESSION_SECRET`（`openssl rand -base64 48`）を書く


## デプロイ

```sh
pnpm exec wrangler d1 create osm-area-export   # 出力された database_id を wrangler.jsonc の DB の項目に書く
# （このコマンドは wrangler.jsonc に別の項目を自動で追記することがある。追記されたら消して、DB の項目 1 つにまとめる）
pnpm db:migrate:remote
pnpm exec wrangler secret put OPENSTREETMAP_ID
pnpm exec wrangler secret put OPENSTREETMAP_SECRET
pnpm exec wrangler secret put SESSION_SECRET
pnpm deploy
```

`wrangler.jsonc` の `CONTACT_USER_AGENT`（連絡先 URL）を本番用に変えてください。地図のスタイルは `MAP_STYLE_URL` で変えられます。

## スクリプト

| コマンド | 内容 |
| --- | --- |
| `pnpm dev` | ブラウザ用 TS をビルドしてローカルで起動 |
| `pnpm typecheck` | サーバーとブラウザの型チェック |
| `pnpm test` | ユニットテスト（クエリ生成・入力検証・GeoJSON 変換） |
| `pnpm cf-typegen` | `wrangler.jsonc` からバインディングの型を再生成 |

## API

すべてログインが必要です。

| メソッド | パス | 内容 |
| --- | --- | --- |
| GET | `/api/areas/children?parent=<relationId>&level=<n>` | 子の行政区域（parent 省略時は日本、level は 4・7〜10） |
| GET | `/api/areas/search?q=` | 行政区域の名前検索 |
| GET | `/api/areas/places?parent=<relationId>` | 区域内の町名の点（最大 2000 件） |
| GET | `/api/areas/:relationId/boundary` | 簡略化した境界（地図表示用） |
| GET / POST | `/api/exports` | 保存済みの条件の一覧 / 保存 |
| DELETE | `/api/exports/:id` | 削除 |
| GET | `/api/exports/:id/download` | 条件を実行して GeoJSON を返す（1 ユーザー 5 回/分） |

出力の FeatureCollection には `attribution`、`license`、`osm_base`（データ時点）、`generated_at` が付きます。

保存するパラメータの `area` は、行政区域なら `{ "kind": "relation", "relationId", "name" }`、
描いた範囲なら `{ "kind": "polygon", "name", "coordinates": [[経度, 緯度], ...] }` です。

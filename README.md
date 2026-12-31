# osm-area-export

OpenStreetMap の行政区域（都道府県・市区町村・政令市の区・町・丁目）を選ぶか、
地図上に範囲を描いて、その範囲のポリゴン、または範囲内の地物（タグで絞り込み）を
GeoJSON でダウンロードする
Cloudflare Workers アプリです。エクスポートの条件はユーザーごとに D1 に保存され、
あとから同じ条件で再ダウンロードできます（その時点の最新の OSM データで作り直します）。

- Hono（Workers 上で SSR + JSON API）、TypeScript（サーバー・ブラウザとも）
- ログイン: `@hono/oauth-providers/openstreetmap`（OAuth 2.0 + PKCE、スコープ `read_prefs`）
- 保存先: Cloudflare D1。セッションは署名付き JWT の Cookie
- 範囲の一覧: Geofabrik の日本データから事前に作った静的ファイル（`admin_level` 4=都道府県、7=市区町村、8=政令市の区、9=町・大字、10=丁目）
  - 町・丁目の境界は OSM に入っている地域だけです（例: 新宿区は町 94・丁目 80、横浜市中区は町 2・丁目 0）
- 町の境界がない区域では、町名の点（`place=neighbourhood` など）を一覧にし、選ぶとその場所へ移動して描画を始めます
- 地図で描いた範囲: 多角形（3〜500 点）。Overpass の `poly:` で絞り込み
- 名前検索と境界の表示: Nominatim
- 地物の取得: Overpass API → `osmtogeojson`
- 地図: MapLibre GL JS + tile.openstreetmap.jp の OpenMapTiles スタイル

### Overpass と Nominatim はブラウザから呼ぶ

overpass-api.de は Cloudflare Workers の送信元 IP からの接続を受け付けません（Workers から呼ぶと
Cloudflare の 521 になります）。そのため、Overpass と Nominatim への問い合わせ、GeoJSON への変換は
すべて利用者のブラウザで行い、Workers はログインと条件の保存だけを担当します。

- Overpass への問い合わせは、ブラウザ内で 1 件ずつ順に送ります（IP ごとの同時実行数の制限があるため）
- ブラウザからは User-Agent を指定できないので、Referer でアプリを識別してもらいます。
  `Referrer-Policy` は `strict-origin-when-cross-origin` にしています
- Overpass の応答は 100 MB までです。大きな範囲はブラウザが重くなります

### 区域の一覧は事前に作る

都道府県〜丁目の一覧と町名の点は、Geofabrik の日本データ（`japan-latest.osm.pbf`）から
`pnpm data:prepare` で作り、`public/data/v1/` に静的ファイルとして置きます。画面は選んだ地域の
ファイルだけを読みます。

- `areas/root.json`: 都道府県の一覧
- `areas/<都道府県の relation ID>.json`: その都道府県の市区町村・区・町・丁目（約 2.5 万件を 47 ファイルに分割）
- `places/<市区町村または区の relation ID>.json`: その中の町名の点（全国で約 22 万件）

各区域がどの区域の中にあるかは、区域の内部の 1 点が、どの上位の区域の多角形に入るかで決めています。
D1 にしなかったのは、無料プランの書き込み上限（1 日 10 万行）を、毎月の入れ替えで超えてしまうためです。

## セットアップ

```sh
asdf install            # .tool-versions の Node.js 24（Workers Builds と同じ版）。pnpm は package.json の packageManager で固定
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


### 区域データ

`osmium`（`brew install osmium-tool`）が必要です。

| コマンド | 内容 |
| --- | --- |
| `pnpm data:download` | Geofabrik から日本データを `data/osm/` に落とす。MD5 を確認し、最新なら落とさない |
| `pnpm data:build` | `public/data/v1/` を作り直す（数 GB のメモリを使います） |
| `pnpm data:prepare` | 上の 2 つを続けて実行 |
| `pnpm data:check` | データがあるか確認（`pnpm build` の中で実行） |

`public/data/v1/`（約 22 MB、gzip で約 5 MB）はコミットします。GitHub からデプロイするときに
データを作り直さずに済むようにするためです。同じデータからは同じファイルができるので（作成日時は
入れていません）、更新時の差分は変わった区域のファイルだけです。ダウンロードした `data/` は Git に入れません。

行政区域はほとんど変わらないので、月 1 回程度 `pnpm data:prepare` → コミット → デプロイ で十分です。

## デプロイ

```sh
pnpm exec wrangler d1 create osm-area-export   # 出力された database_id を wrangler.jsonc の DB の項目に書く
# （このコマンドは wrangler.jsonc に別の項目を自動で追記することがある。追記されたら消して、DB の項目 1 つにまとめる）
pnpm db:migrate:remote
pnpm exec wrangler secret put OPENSTREETMAP_ID
pnpm exec wrangler secret put OPENSTREETMAP_SECRET
pnpm exec wrangler secret put SESSION_SECRET
pnpm build
pnpm run deploy
```

ビルドとデプロイは別のコマンドです。`pnpm build` は区域データの確認と画面の JS・CSS のビルド、
`pnpm run deploy` は `wrangler deploy` だけを行います（`wrangler.jsonc` に `build` の設定はありません）。
GitHub 連携の Workers Builds では、ビルドコマンドに `pnpm build`、デプロイコマンドに `pnpm run deploy` を
設定します。`pnpm deploy` は pnpm 自体のコマンドと名前が重なるので、`run` を付けて呼んでください。

地図のスタイルは `wrangler.jsonc` の `MAP_STYLE_URL` で変えられます。

## スクリプト

| コマンド | 内容 |
| --- | --- |
| `pnpm dev` | ブラウザ用 TS を監視ビルドしながらローカルで起動（`dev:client` と `dev:server` を並行実行） |
| `pnpm build` | 区域データの確認と、ブラウザ用 JS・CSS のビルド |
| `pnpm run deploy` | `wrangler deploy` だけ（先に `pnpm build` が必要） |
| `pnpm typecheck` | サーバーとブラウザの型チェック |
| `pnpm test` | ユニットテスト（クエリ生成・入力検証・GeoJSON 変換） |
| `pnpm cf-typegen` | `wrangler.jsonc` からバインディングの型を再生成 |

## API

すべてログインが必要です。

| メソッド | パス | 内容 |
| --- | --- | --- |
| GET / POST | `/api/exports` | 保存済みの条件の一覧 / 保存 |
| DELETE | `/api/exports/:id` | 削除 |
| POST | `/api/exports/:id/downloaded` | ダウンロードした日時を記録する |

出力の FeatureCollection には `attribution`、`license`、`osm_base`（データ時点）、`generated_at` が付きます。

保存するパラメータの `area` は、行政区域なら `{ "kind": "relation", "relationId", "name" }`、
描いた範囲なら `{ "kind": "polygon", "name", "coordinates": [[経度, 緯度], ...] }` です。

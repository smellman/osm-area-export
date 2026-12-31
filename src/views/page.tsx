import type { FC } from 'hono/jsx';
import type { SessionUser } from '../types';

/** Endpoints the browser uses directly (Overpass and Nominatim are queried from the client). */
export type ClientConfig = { mapStyleUrl: string; overpassUrl: string; nominatimUrl: string };

type Props = { user: SessionUser | null; config: ClientConfig };

export const Page: FC<Props> = ({ user, config }) => (
  <html lang="ja">
    <head>
      <meta charset="utf-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1" />
      <title>OSM Area Export</title>
      <link rel="stylesheet" href="/style.css" />
      {user && <link rel="stylesheet" href="/app.css" />}
      {user && <script type="module" src="/app.js" />}
    </head>
    <body>
      <header>
        <h1>OSM Area Export</h1>
        {user ? (
          <form method="post" action="/auth/logout" class="account">
            <span>{user.displayName}</span>
            <button type="submit">ログアウト</button>
          </form>
        ) : null}
      </header>
      {user ? <App config={config} /> : <SignIn />}
      <footer>
        Data © <a href="https://www.openstreetmap.org/copyright">OpenStreetMap contributors</a>, ODbL
      </footer>
    </body>
  </html>
);

const SignIn: FC = () => (
  <main class="signin">
    <p>OpenStreetMap の行政区域（都道府県・市区町村など）を選び、その範囲のデータを GeoJSON でダウンロードできます。</p>
    <p>
      <a class="button" href="/auth/osm">
        OpenStreetMap でログイン
      </a>
    </p>
  </main>
);

const App: FC<{ config: ClientConfig }> = ({ config }) => (
  <main
    class="app"
    data-map-style-url={config.mapStyleUrl}
    data-overpass-url={config.overpassUrl}
    data-nominatim-url={config.nominatimUrl}
  >
    <section class="panel">
      <h2>1. 範囲を選ぶ</h2>
      <label>
        都道府県
        <select id="pref" disabled>
          <option value="">読み込み中…</option>
        </select>
      </label>
      <label>
        市区町村
        <select id="city" disabled>
          <option value="">（都道府県全体）</option>
        </select>
      </label>
      <label>
        区（政令指定都市）
        <select id="ward" disabled>
          <option value="">（市全体）</option>
        </select>
      </label>
      <label>
        町・大字
        <select id="town" disabled>
          <option value="">（全体）</option>
        </select>
      </label>
      <label>
        丁目
        <select id="chome" disabled>
          <option value="">（町全体）</option>
        </select>
      </label>
      <div id="place-picker" class="place-picker" hidden>
        <label>
          町名から探す
          <input id="place-filter" type="search" placeholder="名前で絞り込み（例: 都賀）" autocomplete="off" />
        </label>
        <select id="place" aria-label="町名">
          <option value="">選択してください</option>
        </select>
      </div>
      <p class="hint">
        町・丁目は OSM に境界が入っている地域だけ選べます。ない地域は「町名から探す」でその場所へ移動し、地図で範囲を描いてください。
      </p>
      <form id="search-form" class="row">
        <input id="search-q" type="search" placeholder="名前で検索（例: 横浜市）" />
        <button type="submit">検索</button>
      </form>
      <ul id="search-results" class="results" />
      <div class="draw">
        <button type="button" id="draw-start">地図で範囲を描く</button>
        <span id="draw-tools" hidden>
          <button type="button" id="draw-undo">1 点戻す</button>
          <button type="button" id="draw-finish" disabled>
            描き終える
          </button>
          <button type="button" id="draw-cancel">やめる</button>
        </span>
        <p id="draw-help" class="hint" hidden>
          地図をクリックして頂点を置き、3 点以上で「描き終える」を押します。
        </p>
      </div>
      <p>
        選択中: <strong id="selected-name">なし</strong>
      </p>

      <h2>2. 内容を決めて保存</h2>
      <form id="export-form">
        <label>
          名前
          <input id="export-name" required maxlength={100} />
        </label>
        <fieldset>
          <legend>出力内容</legend>
          <label>
            <input type="radio" name="mode" value="boundary" checked /> 範囲のポリゴン
          </label>
          <label>
            <input type="radio" name="mode" value="features" /> 範囲内の地物
          </label>
        </fieldset>
        <fieldset id="feature-options" disabled>
          <legend>地物の条件</legend>
          <label>
            タグ（1 行に 1 つ、どれかに一致。<code>key=value</code> または <code>key</code>）
            <textarea id="filters" rows={4} placeholder={'amenity=school\nshop=convenience'} />
          </label>
          <label>
            <input type="checkbox" name="type" value="node" checked /> node
          </label>
          <label>
            <input type="checkbox" name="type" value="way" checked /> way
          </label>
          <label>
            <input type="checkbox" name="type" value="relation" checked /> relation
          </label>
        </fieldset>
        <button type="submit" id="save" disabled>
          保存してダウンロード
        </button>
      </form>
      <p id="message" role="status" />

      <h2>3. 保存したエクスポート</h2>
      <ul id="exports" class="exports" />
    </section>
    <div id="map" />
  </main>
);

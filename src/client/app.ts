import type { Feature, FeatureCollection, Geometry, Position } from 'geojson';
import * as maplibregl from 'maplibre-gl';
import type { GeoJSONSource, LngLatBoundsLike, MapMouseEvent } from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import {
  JAPAN_RELATION_ID,
  descendantsAt,
  placesPath,
  prefecturePath,
  rootPath,
  toPlace,
  type ChildArea,
  type Place,
  type PlacesFile,
  type PrefectureFile,
  type RootFile,
} from '../lib/area-data';
import { lookupBoundary, searchAreas, type AreaCandidate } from '../lib/nominatim';
import { runOverpass, type OverpassResponse } from '../lib/overpass';
import { runExport } from '../lib/run-export';

type LngLat = [number, number];
type RelationArea = { kind: 'relation'; relationId: number; name: string };
type PolygonArea = { kind: 'polygon'; name: string; coordinates: LngLat[] };
type Area = RelationArea | PolygonArea;
type TagFilter = { key: string; value?: string };
type ExportParams = {
  area: Area;
  mode: 'boundary' | 'features';
  filters: TagFilter[];
  elementTypes: ('node' | 'way' | 'relation')[];
};
type SavedExport = {
  id: string;
  name: string;
  params: ExportParams;
  createdAt: string;
  lastDownloadedAt: string | null;
};

const MAX_POLYGON_VERTICES = 500;
const DRAWN_AREA_NAME = '描いた範囲';
const EMPTY: FeatureCollection = { type: 'FeatureCollection', features: [] };

function $<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`#${id} not found`);
  return el as T;
}

const prefSelect = $<HTMLSelectElement>('pref');
const citySelect = $<HTMLSelectElement>('city');
const wardSelect = $<HTMLSelectElement>('ward');
const townSelect = $<HTMLSelectElement>('town');
const chomeSelect = $<HTMLSelectElement>('chome');
const placePicker = $<HTMLDivElement>('place-picker');
const placeFilter = $<HTMLInputElement>('place-filter');
const placeSelect = $<HTMLSelectElement>('place');
const selectedName = $<HTMLElement>('selected-name');
const drawStart = $<HTMLButtonElement>('draw-start');
const drawTools = $<HTMLElement>('draw-tools');
const drawUndo = $<HTMLButtonElement>('draw-undo');
const drawFinish = $<HTMLButtonElement>('draw-finish');
const drawCancel = $<HTMLButtonElement>('draw-cancel');
const drawHelp = $<HTMLElement>('draw-help');
const exportForm = $<HTMLFormElement>('export-form');
const exportName = $<HTMLInputElement>('export-name');
const featureOptions = $<HTMLFieldSetElement>('feature-options');
const saveButton = $<HTMLButtonElement>('save');
const message = $<HTMLElement>('message');
const exportsList = $<HTMLUListElement>('exports');

let selected: Area | null = null;

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, { ...init, headers: { 'Content-Type': 'application/json', ...init?.headers } });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: unknown };
    throw new Error(typeof body.error === 'string' ? body.error : `${res.status} ${res.statusText}`);
  }
  return (res.status === 204 ? undefined : await res.json()) as T;
}

// ---- OSM services, queried from the browser ----

const appElement = document.querySelector<HTMLElement>('main.app');
const config = {
  mapStyleUrl: appElement?.dataset.mapStyleUrl,
  overpassUrl: appElement?.dataset.overpassUrl,
  nominatimUrl: appElement?.dataset.nominatimUrl,
};
if (!config.mapStyleUrl || !config.overpassUrl || !config.nominatimUrl) {
  throw new Error('main.app needs data-map-style-url, data-overpass-url and data-nominatim-url');
}
const overpassConfig = { url: config.overpassUrl };
const nominatimConfig = { baseUrl: config.nominatimUrl };

/**
 * Overpass gives each IP only a couple of query slots; downloading several saved
 * exports in a row would collect 429s. Run queries one at a time.
 */
let overpassQueue: Promise<unknown> = Promise.resolve();
function queryOverpass(query: string): Promise<OverpassResponse> {
  const result = overpassQueue.then(() => runOverpass(query, overpassConfig));
  overpassQueue = result.catch(() => undefined);
  return result;
}

// ---- prebuilt area lists (public/data, made by `pnpm data:prepare`) ----

/** Most place points listed at once; a whole city can have thousands, so the filter narrows them. */
const MAX_PLACES = 2000;

async function getJson<T>(path: string): Promise<T | null> {
  const res = await fetch(path);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`${path}: ${res.status}`);
  return (await res.json()) as T;
}

let rootFile: Promise<RootFile | null> | null = null;
const prefectureFiles = new Map<number, Promise<PrefectureFile | null>>();
/** The prefecture whose file answers questions about cities, wards and towns. */
let currentPrefecture: number | null = null;

function loadPrefecture(id: number): Promise<PrefectureFile | null> {
  let file = prefectureFiles.get(id);
  if (!file) {
    file = getJson<PrefectureFile>(prefecturePath(id));
    // Let a failed load be retried on the next pick.
    file.catch(() => prefectureFiles.delete(id));
    prefectureFiles.set(id, file);
  }
  return file;
}

async function childAreas(parent: number, level: number): Promise<ChildArea[]> {
  if (level === 4) {
    rootFile ??= getJson<RootFile>(rootPath());
    const root = await rootFile;
    if (!root) throw new Error('区域データがありません。`pnpm data:prepare` を実行してください');
    return root.prefectures.map(([relationId, , , name, nameEn]) => ({ relationId, name, nameEn }));
  }
  if (level === 7) currentPrefecture = parent;
  if (currentPrefecture === null) return [];
  const file = await loadPrefecture(currentPrefecture);
  return file ? descendantsAt(file, parent, level) : [];
}

async function placePoints(parent: number): Promise<Place[]> {
  const file = await getJson<PlacesFile>(placesPath(parent));
  return (file?.places ?? []).map(toPlace);
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function say(text: string, isError = false): void {
  message.textContent = text;
  message.classList.toggle('error', isError);
}

// ---- map ----

// MapLibre runs tile parsing in a module worker; build:client copies it next to app.js.
maplibregl.setWorkerUrl('/maplibre-gl-worker.mjs');
const mapElement = $<HTMLDivElement>('map');
const map = new maplibregl.Map({ container: mapElement, style: config.mapStyleUrl, center: [137.5, 37.5], zoom: 4 });
map.addControl(new maplibregl.NavigationControl(), 'top-right');
const mapReady = new Promise<void>((resolve) => map.on('load', () => resolve()));

const AREA_COLOR = '#e4572e';
const DRAW_COLOR = '#1f6feb';

mapReady.then(() => {
  // The selected area (relation boundary or finished drawing).
  map.addSource('area', { type: 'geojson', data: EMPTY });
  map.addLayer({ id: 'area-fill', type: 'fill', source: 'area', paint: { 'fill-color': AREA_COLOR, 'fill-opacity': 0.15 } });
  map.addLayer({ id: 'area-line', type: 'line', source: 'area', paint: { 'line-color': AREA_COLOR, 'line-width': 2 } });

  // The polygon being drawn.
  map.addSource('draw', { type: 'geojson', data: EMPTY });
  map.addLayer({
    id: 'draw-fill',
    type: 'fill',
    source: 'draw',
    filter: ['==', ['geometry-type'], 'Polygon'],
    paint: { 'fill-color': DRAW_COLOR, 'fill-opacity': 0.1 },
  });
  map.addLayer({
    id: 'draw-line',
    type: 'line',
    source: 'draw',
    filter: ['!=', ['geometry-type'], 'Point'],
    paint: { 'line-color': DRAW_COLOR, 'line-width': 2, 'line-dasharray': [2, 1] },
  });
  map.addLayer({
    id: 'draw-points',
    type: 'circle',
    source: 'draw',
    filter: ['==', ['geometry-type'], 'Point'],
    paint: { 'circle-radius': 4, 'circle-color': '#fff', 'circle-stroke-color': DRAW_COLOR, 'circle-stroke-width': 2 },
  });
});

function bbox(geometry: Geometry): LngLatBoundsLike | null {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  const visit = (c: unknown): void => {
    if (Array.isArray(c) && typeof c[0] === 'number') {
      const [x, y] = c as Position;
      if (x === undefined || y === undefined) return;
      minX = Math.min(minX, x);
      minY = Math.min(minY, y);
      maxX = Math.max(maxX, x);
      maxY = Math.max(maxY, y);
    } else if (Array.isArray(c)) {
      c.forEach(visit);
    }
  };
  if (geometry.type === 'GeometryCollection') {
    geometry.geometries.forEach((g) => visit('coordinates' in g ? g.coordinates : []));
  } else {
    visit(geometry.coordinates);
  }
  return Number.isFinite(minX) ? [[minX, minY], [maxX, maxY]] : null;
}

function polygonFeature(coordinates: LngLat[]): Feature {
  const first = coordinates[0];
  const ring = first ? [...coordinates, first] : [];
  return { type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates: [ring] } };
}

/**
 * Bumped by every request to move the map. A slow boundary lookup must not pull the
 * view back after the user has already moved on (e.g. jumped to a place).
 */
let viewRequest = 0;

async function showArea(area: Area): Promise<void> {
  const request = ++viewRequest;
  let feature: Feature;
  if (area.kind === 'relation') {
    const geometry = await lookupBoundary(area.relationId, nominatimConfig);
    if (!geometry) throw new Error('境界が見つかりません');
    feature = { type: 'Feature', properties: { relationId: area.relationId }, geometry };
  } else {
    feature = polygonFeature(area.coordinates);
  }
  await mapReady;
  map.getSource<GeoJSONSource>('area')?.setData(feature);
  const bounds = feature.geometry ? bbox(feature.geometry) : null;
  if (bounds && request === viewRequest) map.fitBounds(bounds, { padding: 40 });
}

// ---- selected area ----

function selectArea(area: Area | null): void {
  selected = area;
  saveButton.disabled = !area;
  if (!area) {
    selectedName.textContent = 'なし';
    return;
  }
  selectedName.textContent =
    area.kind === 'polygon' ? `${area.name}（${area.coordinates.length} 点）` : area.name;
  if (!exportName.value || exportName.dataset.auto === '1') {
    exportName.value = area.name;
    exportName.dataset.auto = '1';
  }
  showArea(area).catch((e: unknown) => say(`範囲を表示できません: ${errorText(e)}`, true));
}

exportName.addEventListener('input', () => {
  exportName.dataset.auto = '0';
});

// ---- administrative area pickers ----

/**
 * The pickers, from the top. Each one lists children of the deepest area chosen above it.
 * Wards (8) exist only in designated cities, and towns (9) / chome (10) only where
 * mappers added them, so an empty list is normal.
 */
const PICKERS = [
  { select: prefSelect, level: 4, placeholder: '選択してください', emptyText: '（データなし）' },
  { select: citySelect, level: 7, placeholder: '（都道府県全体）', emptyText: '（データなし）' },
  { select: wardSelect, level: 8, placeholder: '（市全体）', emptyText: '（区なし）' },
  { select: townSelect, level: 9, placeholder: '（全体）', emptyText: '（OSM に町の境界なし）' },
  { select: chomeSelect, level: 10, placeholder: '（町全体）', emptyText: '（OSM に丁目の境界なし）' },
] as const;

function optionArea(select: HTMLSelectElement): RelationArea | null {
  const opt = select.selectedOptions[0];
  return opt && opt.value ? { kind: 'relation', relationId: Number(opt.value), name: opt.text } : null;
}

/** The deepest area chosen in pickers 0..index. */
function deepestChosen(index: number): RelationArea | null {
  for (let i = index; i >= 0; i--) {
    const picker = PICKERS[i];
    const area = picker ? optionArea(picker.select) : null;
    if (area) return area;
  }
  return null;
}

function resetPicker(index: number, text?: string): void {
  const picker = PICKERS[index];
  if (!picker) return;
  if (picker.select === townSelect) hidePlaces();
  picker.select.dataset.request = String(Number(picker.select.dataset.request ?? 0) + 1);
  picker.select.replaceChildren(new Option(text ?? picker.placeholder, ''));
  picker.select.disabled = true;
}

async function loadPicker(index: number, parent: number): Promise<void> {
  const picker = PICKERS[index];
  if (!picker) return;
  const { select, level, placeholder, emptyText } = picker;
  resetPicker(index, '読み込み中…');
  // Ignore a response that arrives after the user has already chosen something else.
  const request = select.dataset.request;
  try {
    const areas = await childAreas(parent, level);
    if (select.dataset.request !== request) return;
    if (select === townSelect) {
      // No town boundaries here: offer the named place points instead, to draw around.
      if (areas.length === 0) void loadPlaces(parent);
      else hidePlaces();
    }
    if (areas.length === 0) {
      select.replaceChildren(new Option(emptyText, ''));
      return;
    }
    select.replaceChildren(
      new Option(placeholder, ''),
      ...areas.map((a) => new Option(a.name, String(a.relationId))),
    );
    select.disabled = false;
  } catch (e) {
    if (select.dataset.request !== request) return;
    select.replaceChildren(new Option(placeholder, ''));
    say(`一覧を取得できません: ${errorText(e)}`, true);
  }
}

PICKERS.forEach(({ select }, index) => {
  select.addEventListener('change', () => {
    for (let i = index + 1; i < PICKERS.length; i++) resetPicker(i);
    const area = deepestChosen(index);
    selectArea(area);
    const own = optionArea(select);
    if (!area) return;

    if (select === citySelect) {
      // A city may have wards, towns directly, or both.
      if (own) {
        void loadPicker(2, own.relationId);
        void loadPicker(3, own.relationId);
      }
    } else if (select === wardSelect) {
      // Towns of the chosen ward, or of the whole city again when the ward is cleared.
      void loadPicker(3, area.relationId);
    } else if (own) {
      void loadPicker(index + 1, own.relationId);
    }
  });
});

$<HTMLFormElement>('search-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const q = $<HTMLInputElement>('search-q').value.trim();
  const list = $<HTMLUListElement>('search-results');
  if (!q) return;
  list.replaceChildren();
  try {
    const results: AreaCandidate[] = await searchAreas(q, nominatimConfig);
    if (results.length === 0) {
      list.append(Object.assign(document.createElement('li'), { textContent: '見つかりません' }));
    }
    for (const r of results) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = r.displayName;
      button.addEventListener('click', () => selectArea({ kind: 'relation', relationId: r.relationId, name: r.name }));
      const li = document.createElement('li');
      li.append(button);
      list.append(li);
    }
  } catch (e) {
    say(`検索できません: ${errorText(e)}`, true);
  }
});

// ---- place points (where OSM has no town boundaries) ----

let places: Place[] = [];
let placeMarker: maplibregl.Marker | null = null;
/** Name for the next drawn area, taken from the place the user jumped to. */
let drawnAreaName = DRAWN_AREA_NAME;

function hidePlaces(): void {
  placeSelect.dataset.request = String(Number(placeSelect.dataset.request ?? 0) + 1);
  places = [];
  placePicker.hidden = true;
  placeFilter.value = '';
  placeFilter.disabled = true;
  placeSelect.replaceChildren(new Option('選択してください', ''));
  placeMarker?.remove();
  placeMarker = null;
}

async function loadPlaces(parent: number): Promise<void> {
  hidePlaces();
  const request = placeSelect.dataset.request;
  placePicker.hidden = false;
  placeSelect.disabled = true;
  placeSelect.replaceChildren(new Option('読み込み中…', ''));
  try {
    const loaded = await placePoints(parent);
    if (placeSelect.dataset.request !== request) return;
    places = loaded;
    if (places.length === 0) {
      placeSelect.replaceChildren(new Option('（町名の点もなし）', ''));
      return;
    }
    placeFilter.disabled = false;
    renderPlaces();
  } catch (e) {
    if (placeSelect.dataset.request !== request) return;
    placePicker.hidden = true;
    say(`町名の一覧を取得できません: ${errorText(e)}`, true);
  }
}

/** Folds width and case so that ｔｏｇａ, Toga and toga, or full- and half-width digits, match. */
function normalizeName(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/\s+/g, '');
}

/** Fills the place select with the places whose name contains the filter text. */
function renderPlaces(): void {
  const query = normalizeName(placeFilter.value);
  const matches = places.flatMap((p, i) => (query === '' || normalizeName(p.name).includes(query) ? [i] : []));
  const shown = matches.slice(0, MAX_PLACES);
  let label: string;
  if (matches.length === 0) label = '（一致する町名なし）';
  else if (shown.length < matches.length) label = `選択してください（${matches.length} 件中 先頭 ${shown.length} 件。名前で絞り込めます）`;
  else if (query !== '') label = `選択してください（${matches.length} 件一致）`;
  else label = '選択してください';
  placeSelect.replaceChildren(new Option(label, ''), ...shown.map((i) => new Option(places[i]?.name ?? '', String(i))));
  placeSelect.disabled = matches.length === 0;
}

placeFilter.addEventListener('input', renderPlaces);

placeSelect.addEventListener('change', () => {
  const place = places[Number(placeSelect.value)];
  if (!placeSelect.value || !place) return;
  placeMarker?.remove();
  placeMarker = new maplibregl.Marker({ color: DRAW_COLOR })
    .setLngLat([place.lng, place.lat])
    // Stay open while the user clicks the map to place vertices.
    .setPopup(new maplibregl.Popup({ offset: 25, closeOnClick: false }).setText(place.name))
    .addTo(map);
  placeMarker.togglePopup();
  viewRequest++;
  map.flyTo({ center: [place.lng, place.lat], zoom: 16 });
  // The point is only a location; start drawing so the user can outline the town.
  setDrawing(true);
  drawnAreaName = `${place.name}付近`;
  say(`「${place.name}」の位置に移動しました。地図をクリックして範囲を描いてください。`);
});

// ---- drawing an area on the map ----

let drawing = false;
let vertices: LngLat[] = [];

function renderDrawing(): void {
  const features: Feature[] = vertices.map((v) => ({
    type: 'Feature',
    properties: {},
    geometry: { type: 'Point', coordinates: v },
  }));
  if (vertices.length === 2) {
    features.push({ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: vertices } });
  } else if (vertices.length >= 3) {
    features.push(polygonFeature(vertices));
  }
  map.getSource<GeoJSONSource>('draw')?.setData({ type: 'FeatureCollection', features });
  drawFinish.disabled = vertices.length < 3;
  drawUndo.disabled = vertices.length === 0;
}

function setDrawing(on: boolean): void {
  drawing = on;
  vertices = [];
  drawStart.hidden = on;
  drawTools.hidden = !on;
  drawHelp.hidden = !on;
  mapElement.classList.toggle('drawing', on);
  // A double click would add two vertices and zoom; keep clicks for vertices only.
  if (on) map.doubleClickZoom.disable();
  else map.doubleClickZoom.enable();
  renderDrawing();
}

map.on('click', (ev: MapMouseEvent) => {
  if (!drawing) return;
  if (vertices.length >= MAX_POLYGON_VERTICES) {
    say(`頂点は ${MAX_POLYGON_VERTICES} 点までです`, true);
    return;
  }
  vertices.push([Number(ev.lngLat.lng.toFixed(7)), Number(ev.lngLat.lat.toFixed(7))]);
  renderDrawing();
});

drawStart.addEventListener('click', () => {
  setDrawing(true);
  drawnAreaName = DRAWN_AREA_NAME;
  say('');
});

drawUndo.addEventListener('click', () => {
  vertices.pop();
  renderDrawing();
});

drawCancel.addEventListener('click', () => setDrawing(false));

drawFinish.addEventListener('click', () => {
  if (vertices.length < 3) return;
  const area: PolygonArea = { kind: 'polygon', name: drawnAreaName, coordinates: [...vertices] };
  setDrawing(false);
  // The drawn area replaces any administrative area chosen in the pickers.
  if (drawnAreaName === DRAWN_AREA_NAME) {
    // A free drawing replaces any administrative area chosen in the pickers.
    for (const { select } of PICKERS) select.selectedIndex = 0;
    for (let i = 1; i < PICKERS.length; i++) resetPicker(i);
  }
  // Drawn from a place point: keep the pickers, so the user can pick the next town nearby.
  placeMarker?.remove();
  placeMarker = null;
  selectArea(area);
  say('');
});

// ---- export form ----

for (const radio of exportForm.querySelectorAll<HTMLInputElement>('input[name=mode]')) {
  radio.addEventListener('change', () => {
    featureOptions.disabled = radio.value !== 'features' || !radio.checked;
  });
}

function parseFilters(text: string): TagFilter[] {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const i = line.indexOf('=');
      return i < 0 ? { key: line } : { key: line.slice(0, i).trim(), value: line.slice(i + 1).trim() || undefined };
    });
}

exportForm.addEventListener('submit', async (ev) => {
  ev.preventDefault();
  if (!selected) return;
  const mode = (exportForm.querySelector<HTMLInputElement>('input[name=mode]:checked')?.value ??
    'boundary') as ExportParams['mode'];
  const params: ExportParams = {
    area: selected,
    mode,
    filters: mode === 'features' ? parseFilters($<HTMLTextAreaElement>('filters').value) : [],
    elementTypes: [...exportForm.querySelectorAll<HTMLInputElement>('input[name=type]:checked')].map(
      (el) => el.value as ExportParams['elementTypes'][number],
    ),
  };
  saveButton.disabled = true;
  try {
    const saved = await api<SavedExport>('/api/exports', {
      method: 'POST',
      body: JSON.stringify({ name: exportName.value, params }),
    });
    await refreshExports();
    await download(saved);
  } catch (e) {
    say(`保存できません: ${errorText(e)}`, true);
  } finally {
    saveButton.disabled = !selected;
  }
});

// ---- saved exports ----

async function download(item: SavedExport): Promise<void> {
  say(`「${item.name}」を取得中…（大きな範囲は数分かかります）`);
  let geojson;
  try {
    geojson = await runExport(item.params, queryOverpass);
  } catch (e) {
    say(`ダウンロードできません: ${errorText(e)}`, true);
    return;
  }
  const blob = new Blob([JSON.stringify(geojson)], { type: 'application/geo+json' });
  const url = URL.createObjectURL(blob);
  const a = Object.assign(document.createElement('a'), { href: url, download: `${item.name}.geojson` });
  a.click();
  URL.revokeObjectURL(url);
  say(`「${item.name}」をダウンロードしました（${geojson.features.length} 件）`);
  try {
    await api(`/api/exports/${item.id}/downloaded`, { method: 'POST' });
    await refreshExports();
  } catch (e) {
    // The file is saved; only the "last downloaded" date failed to update.
    console.warn('could not record the download', e);
  }
}

function describe(p: ExportParams): string {
  const areaText = p.area.kind === 'polygon' ? `${p.area.name}（${p.area.coordinates.length} 点）` : p.area.name;
  if (p.mode === 'boundary') return `${areaText} / 範囲ポリゴン`;
  const tags = p.filters.map((f) => (f.value ? `${f.key}=${f.value}` : f.key)).join(', ');
  return `${areaText} / ${tags} (${p.elementTypes.join(', ')})`;
}

function button(text: string, onClick: () => void, className = ''): HTMLButtonElement {
  const el = Object.assign(document.createElement('button'), { type: 'button', textContent: text, className });
  el.addEventListener('click', onClick);
  return el;
}

async function refreshExports(): Promise<void> {
  const items = await api<SavedExport[]>('/api/exports');
  exportsList.replaceChildren(
    ...items.map((item) => {
      const li = document.createElement('li');
      const title = Object.assign(document.createElement('strong'), { textContent: item.name });
      const detail = Object.assign(document.createElement('div'), {
        className: 'detail',
        textContent: describe(item.params),
      });
      const dates = Object.assign(document.createElement('div'), {
        className: 'detail',
        textContent:
          `作成 ${new Date(item.createdAt).toLocaleString()}` +
          (item.lastDownloadedAt ? ` / 最終DL ${new Date(item.lastDownloadedAt).toLocaleString()}` : ''),
      });
      li.append(
        title,
        detail,
        dates,
        button('再ダウンロード', () => void download(item)),
        button('地図で表示', () => {
          showArea(item.params.area).catch((e: unknown) => say(`範囲を表示できません: ${errorText(e)}`, true));
        }),
        button(
          '削除',
          async () => {
            if (!confirm(`「${item.name}」を削除しますか？`)) return;
            await api(`/api/exports/${item.id}`, { method: 'DELETE' });
            await refreshExports();
          },
          'danger',
        ),
      );
      return li;
    }),
  );
}

void loadPicker(0, JAPAN_RELATION_ID);
refreshExports().catch((e: unknown) => say(`保存済みの一覧を取得できません: ${errorText(e)}`, true));

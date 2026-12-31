// Builds the static area data under public/data/v1 from Geofabrik's Japan extract:
//   1. osmium keeps administrative boundaries and named place points, and exports them as GeoJSON
//   2. every area and point is assigned to the deepest area containing it
//   3. one JSON file per prefecture (its areas) and per municipality/ward (its place points)
// Run `pnpm data:download` first. Takes a few minutes and a few GB of memory.
import { execFileSync } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import Flatbush from 'flatbush';
import {
  AREA_DATA_BASE,
  JAPAN_RELATION_ID,
  type AreaRow,
  type PlaceRow,
  type PlacesFile,
  type PrefectureFile,
  type RootFile,
} from '../../src/lib/area-data.ts';
import { OUTPUT_DIR, PBF_PATH, WORK_DIR } from './config.ts';
import { bbox, containsPoint, interiorPoint, toMultiPolygon, type BBox, type MultiPolygon } from './geometry.ts';

/** 都道府県, 市区町村, 政令市の区, 町・大字, 丁目 */
const ADMIN_LEVELS = [4, 7, 8, 9, 10];
const PLACE_TYPES = ['suburb', 'quarter', 'neighbourhood', 'village', 'hamlet', 'locality', 'isolated_dwelling'];
/** Place points are listed per municipality (7) and per ward (8). */
const PLACE_FILE_LEVELS = [7, 8];

const FILTERED_PATH = path.join(WORK_DIR, 'admin-and-places.osm.pbf');
const GEOJSON_PATH = path.join(WORK_DIR, 'admin-and-places.geojsonseq');

type Tags = Record<string, string>;

type Area = {
  id: number;
  level: number;
  tags: Tags;
  geometry: MultiPolygon;
  bbox: BBox;
  parent: number | null;
  sortKey: string;
};

type PlacePoint = { id: number; tags: Tags; lng: number; lat: number; area: number | null };

function osmium(args: string[]): string {
  return execFileSync('osmium', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
}

function extractWithOsmium(): void {
  console.log('osmium: filtering boundaries and places …');
  osmium([
    'tags-filter',
    PBF_PATH,
    'r/boundary=administrative',
    `n/place=${PLACE_TYPES.join(',')}`,
    '-o',
    FILTERED_PATH,
    '--overwrite',
  ]);
  console.log('osmium: exporting GeoJSON …');
  osmium([
    'export',
    FILTERED_PATH,
    '-f',
    'geojsonseq',
    '--add-unique-id=type_id',
    '--geometry-types=point,polygon',
    '-o',
    GEOJSON_PATH,
    '--overwrite',
  ]);
}

function osmBaseTimestamp(): string | null {
  const value = osmium(['fileinfo', '-g', 'header.option.osmosis_replication_timestamp', PBF_PATH]).trim();
  return value || null;
}

/** Display order: prefectures by ISO 3166-2, municipalities by local government code, then by reading. */
function sortKeyOf(tags: Tags): string {
  return tags['ISO3166-2'] ?? tags.ref ?? tags['name:ja-Hira'] ?? tags.name ?? '';
}

/** In Japan "name" is the official name (東京都); name:ja is sometimes shortened (東京). */
function nameOf(tags: Tags): string | undefined {
  return tags.name ?? tags['name:ja'];
}

async function readFeatures(): Promise<{ areas: Area[]; places: PlacePoint[] }> {
  const areas: Area[] = [];
  const places: PlacePoint[] = [];
  const lines = createInterface({ input: createReadStream(GEOJSON_PATH), crlfDelay: Infinity });
  for await (const raw of lines) {
    // GeoJSON Text Sequences prefix each record with an ASCII record separator.
    const line = raw.replace(/^\x1e/, '').trim();
    if (!line) continue;
    const feature = JSON.parse(line) as {
      id?: string;
      properties: Tags;
      geometry: { type: string; coordinates: unknown };
    };
    const id = feature.id ?? '';
    const tags = feature.properties;

    // osmium names areas "a<n>": n = 2 × relation id + 1, or 2 × way id for closed ways.
    // The app selects areas by relation id (Overpass map_to_area), so ways are skipped.
    const areaNumber = id.startsWith('a') ? Number(id.slice(1)) : NaN;
    if (areaNumber % 2 === 1 && tags.boundary === 'administrative') {
      const level = Number(tags.admin_level);
      if (!ADMIN_LEVELS.includes(level) || !nameOf(tags)) continue;
      const geometry = toMultiPolygon(feature.geometry);
      if (!geometry) continue;
      areas.push({
        id: (areaNumber - 1) / 2,
        level,
        tags,
        geometry,
        bbox: bbox(geometry),
        parent: null,
        sortKey: sortKeyOf(tags),
      });
    } else if (id.startsWith('n') && feature.geometry.type === 'Point' && tags.name) {
      const [lng, lat] = feature.geometry.coordinates as [number, number];
      places.push({ id: Number(id.slice(1)), tags, lng, lat, area: null });
    }
  }
  return { areas, places };
}

/** Spatial index over areas, to find the ones whose bbox contains a point. */
function indexAreas(areas: Area[]): Flatbush {
  const index = new Flatbush(areas.length);
  for (const a of areas) index.add(...a.bbox);
  index.finish();
  return index;
}

/** The deepest area above `belowLevel` that contains the point. */
function deepestContaining(index: Flatbush, areas: Area[], x: number, y: number, belowLevel: number): Area | null {
  let best: Area | null = null;
  for (const i of index.search(x, y, x, y)) {
    const a = areas[i];
    if (!a || a.level >= belowLevel || (best && a.level <= best.level)) continue;
    if (containsPoint(a.geometry, x, y)) best = a;
  }
  return best;
}

function assignParents(areas: Area[], index: Flatbush): void {
  let unplaced = 0;
  for (const a of areas) {
    if (a.level === 4) {
      a.parent = JAPAN_RELATION_ID;
      continue;
    }
    const p = interiorPoint(a.geometry);
    const parent = p ? deepestContaining(index, areas, p[0], p[1], a.level) : null;
    if (parent) a.parent = parent.id;
    else unplaced++;
  }
  console.log(`areas without a parent (dropped): ${unplaced}`);
}

function assignPlaces(places: PlacePoint[], areas: Area[], index: Flatbush): void {
  for (const pl of places) {
    pl.area = deepestContaining(index, areas, pl.lng, pl.lat, Infinity)?.id ?? null;
  }
}

async function writeJson(file: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(value));
}

async function main(): Promise<void> {
  await mkdir(WORK_DIR, { recursive: true });
  extractWithOsmium();
  const osmBase = osmBaseTimestamp();

  console.log('reading GeoJSON …');
  const { areas: allAreas, places } = await readFeatures();
  // The extract also covers a little of neighbouring countries; keep Japan's prefectures only.
  const areas = allAreas.filter((a) => a.level !== 4 || (a.tags['ISO3166-2'] ?? '').startsWith('JP-'));
  console.log(`areas: ${areas.length}, place points: ${places.length}`);

  const index = indexAreas(areas);
  console.log('assigning areas to parents …');
  assignParents(areas, index);
  console.log('assigning place points to areas …');
  assignPlaces(places, areas, index);

  // Keep only areas whose chain reaches a prefecture.
  const byId = new Map(areas.map((a) => [a.id, a]));
  const prefectureOf = (a: Area): Area | null => {
    for (let cur: Area | undefined = a; cur; cur = cur.parent ? byId.get(cur.parent) : undefined) {
      if (cur.level === 4) return cur;
    }
    return null;
  };

  const collator = new Intl.Collator('ja', { numeric: true });
  const ordered = [...areas].sort((x, y) => collator.compare(x.sortKey, y.sortKey) || x.id - y.id);
  const row = (a: Area): AreaRow => [a.id, a.level, a.parent ?? 0, nameOf(a.tags) ?? String(a.id), a.tags['name:en'] ?? null];

  const outBase = path.join(OUTPUT_DIR, AREA_DATA_BASE.replace(/^\/data\/?/, ''));
  await rm(outBase, { recursive: true, force: true });

  const prefectures = ordered.filter((a) => a.level === 4);
  const root: RootFile = { osmBase, prefectures: prefectures.map(row) };
  await writeJson(path.join(outBase, 'areas', 'root.json'), root);

  const areasByPrefecture = new Map<number, Area[]>();
  for (const a of ordered) {
    if (a.level === 4) continue;
    const pref = prefectureOf(a);
    if (!pref) continue;
    const list = areasByPrefecture.get(pref.id) ?? [];
    list.push(a);
    areasByPrefecture.set(pref.id, list);
  }
  for (const pref of prefectures) {
    const file: PrefectureFile = { prefecture: row(pref), areas: (areasByPrefecture.get(pref.id) ?? []).map(row) };
    await writeJson(path.join(outBase, 'areas', `${pref.id}.json`), file);
  }

  // Place points go to every municipality and ward that contains them.
  const placeOrder = [...places].sort(
    (x, y) =>
      collator.compare(x.tags['name:ja-Hira'] ?? x.tags.name ?? '', y.tags['name:ja-Hira'] ?? y.tags.name ?? '') ||
      x.id - y.id,
  );
  const placesByArea = new Map<number, PlaceRow[]>();
  for (const pl of placeOrder) {
    for (let cur = pl.area ? byId.get(pl.area) : undefined; cur; cur = cur.parent ? byId.get(cur.parent) : undefined) {
      if (!PLACE_FILE_LEVELS.includes(cur.level)) continue;
      const list = placesByArea.get(cur.id) ?? [];
      list.push([pl.id, pl.tags.name ?? '', pl.tags.place ?? '', pl.lng, pl.lat]);
      placesByArea.set(cur.id, list);
    }
  }
  for (const [areaId, list] of placesByArea) {
    const file: PlacesFile = { areaId, places: list };
    await writeJson(path.join(outBase, 'places', `${areaId}.json`), file);
  }

  const counts = Object.fromEntries(ADMIN_LEVELS.map((l) => [`level${l}`, areas.filter((a) => a.level === l).length]));
  console.log('written to', outBase);
  console.log({ ...counts, prefectureFiles: prefectures.length, placeFiles: placesByArea.size, osmBase });
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});

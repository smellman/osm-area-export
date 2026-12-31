// Format of the prebuilt area data (scripts/data/build.ts writes it, the browser reads it).
// Served as static files under /data/v1/; one file per prefecture keeps each request small.

/** Japan; parent of the prefectures. */
export const JAPAN_RELATION_ID = 382313;

export const AREA_DATA_BASE = '/data/v1';

/** [relationId, adminLevel, parentRelationId, name, nameEn] */
export type AreaRow = [id: number, level: number, parent: number, name: string, nameEn: string | null];
/** [nodeId, name, place, lng, lat] */
export type PlaceRow = [id: number, name: string, place: string, lng: number, lat: number];

// The files are committed, so their content must only change when the data does:
// no build timestamps, and the OSM data date lives in root.json alone.

/** /data/v1/areas/root.json */
export type RootFile = {
  /** OSM data timestamp of the Geofabrik extract. */
  osmBase: string | null;
  prefectures: AreaRow[];
};
/** /data/v1/areas/<prefectureId>.json: every area below the prefecture, in display order. */
export type PrefectureFile = { prefecture: AreaRow; areas: AreaRow[] };
/** /data/v1/places/<areaId>.json: named place points in a municipality or ward, in display order. */
export type PlacesFile = { areaId: number; places: PlaceRow[] };

export const rootPath = () => `${AREA_DATA_BASE}/areas/root.json`;
export const prefecturePath = (id: number) => `${AREA_DATA_BASE}/areas/${id}.json`;
export const placesPath = (id: number) => `${AREA_DATA_BASE}/places/${id}.json`;

export type ChildArea = { relationId: number; name: string; nameEn: string | null };
export type Place = { id: number; name: string; place: string; lng: number; lat: number };

/**
 * Areas at `level` anywhere below `ancestor` (not only direct children): towns of a
 * designated city sit under its wards, but picking the city should still list them.
 */
export function descendantsAt(file: PrefectureFile, ancestor: number, level: number): ChildArea[] {
  const parentOf = new Map<number, number>(file.areas.map(([id, , parent]) => [id, parent]));
  const isBelow = (id: number): boolean => {
    for (let p = parentOf.get(id); p !== undefined; p = parentOf.get(p)) {
      if (p === ancestor) return true;
    }
    return false;
  };
  return file.areas
    .filter(([id, lvl]) => lvl === level && isBelow(id))
    .map(([relationId, , , name, nameEn]) => ({ relationId, name, nameEn }));
}

export function toPlace([id, name, place, lng, lat]: PlaceRow): Place {
  return { id, name, place, lng, lat };
}

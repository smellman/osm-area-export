import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '../..');

/** Geofabrik's Japan extract. Updated daily; we refresh it about once a month. */
export const PBF_URL = 'https://download.geofabrik.de/asia/japan-latest.osm.pbf';

/** Downloads and intermediate files. Git-ignored; several GB. */
export const WORK_DIR = path.join(ROOT, 'data', 'osm');
export const PBF_PATH = path.join(WORK_DIR, 'japan-latest.osm.pbf');

/** Generated JSON, served by Workers static assets at /data/. Git-ignored; rebuild with `pnpm data:prepare`. */
export const OUTPUT_DIR = path.join(ROOT, 'public', 'data');

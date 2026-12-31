// Stops a deploy when the prebuilt area data is missing (public/data is git-ignored).
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { RootFile } from '../../src/lib/area-data.ts';
import { OUTPUT_DIR } from './config.ts';

const rootFile = path.join(OUTPUT_DIR, 'v1', 'areas', 'root.json');

try {
  const root = JSON.parse(await readFile(rootFile, 'utf8')) as RootFile;
  console.log(`area data: ${root.prefectures.length} prefectures, OSM data as of ${root.osmBase ?? 'unknown'}`);
} catch {
  console.error(`Area data not found (${rootFile}). Run \`pnpm data:prepare\` before deploying.`);
  process.exit(1);
}

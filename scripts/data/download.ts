// Downloads Geofabrik's Japan extract, verifying it against the published MD5.
// Skips the download when the local copy already matches the latest extract.
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { PBF_PATH, PBF_URL, WORK_DIR } from './config.ts';

const MD5_PATH = `${PBF_PATH}.md5`;

async function fileMd5(file: string): Promise<string> {
  const hash = createHash('md5');
  await pipeline(createReadStream(file), hash);
  return hash.digest('hex');
}

async function exists(file: string): Promise<boolean> {
  return stat(file).then(
    () => true,
    () => false,
  );
}

async function main(): Promise<void> {
  await mkdir(WORK_DIR, { recursive: true });

  const md5Res = await fetch(`${PBF_URL}.md5`);
  if (!md5Res.ok) throw new Error(`Could not fetch ${PBF_URL}.md5: ${md5Res.status}`);
  const expected = (await md5Res.text()).trim().split(/\s+/)[0];
  if (!expected || !/^[0-9a-f]{32}$/.test(expected)) throw new Error('Unexpected .md5 file content');

  if ((await exists(PBF_PATH)) && (await readFile(MD5_PATH, 'utf8').catch(() => '')).trim() === expected) {
    console.log(`Up to date: ${PBF_PATH}`);
    return;
  }

  console.log(`Downloading ${PBF_URL} …`);
  const res = await fetch(PBF_URL);
  if (!res.ok || !res.body) throw new Error(`Download failed: ${res.status}`);
  const total = Number(res.headers.get('Content-Length')) || 0;
  let received = 0;
  let lastReport = 0;
  const body = Readable.fromWeb(res.body);
  body.on('data', (chunk: Buffer) => {
    received += chunk.length;
    if (Date.now() - lastReport > 5000) {
      lastReport = Date.now();
      const pct = total ? ` (${((received / total) * 100).toFixed(1)}%)` : '';
      console.log(`  ${(received / 1024 / 1024).toFixed(0)} MB${pct}`);
    }
  });
  const partPath = `${PBF_PATH}.part`;
  await pipeline(body, createWriteStream(partPath));

  const actual = await fileMd5(partPath);
  if (actual !== expected) throw new Error(`MD5 mismatch: expected ${expected}, got ${actual}`);
  await rename(partPath, PBF_PATH);
  await writeFile(MD5_PATH, `${expected}\n`);
  console.log(`Saved ${PBF_PATH} (${(received / 1024 / 1024).toFixed(0)} MB, MD5 ok)`);
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});

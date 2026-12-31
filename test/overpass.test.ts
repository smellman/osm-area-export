import { describe, expect, it } from 'vitest';
import { exportParamsSchema } from '../src/lib/export-params';
import {
  buildExportQuery,
  polygonToGeoJSON,
  quoteQL,
  toGeoJSON,
  type OverpassResponse,
} from '../src/lib/overpass';
import { descendantsAt, type PrefectureFile } from '../src/lib/area-data';
import { runExport } from '../src/lib/run-export';

const TRIANGLE = {
  kind: 'polygon' as const,
  name: '描いた範囲',
  coordinates: [
    [139, 35],
    [139.1, 35],
    [139.1, 35.1],
  ] as [number, number][],
};

describe('quoteQL', () => {
  it('escapes quotes and backslashes so input cannot break out of the string', () => {
    expect(quoteQL('a"];out;(node')).toBe('"a\\"];out;(node"');
    expect(quoteQL('back\\slash')).toBe('"back\\\\slash"');
    expect(quoteQL('line\nbreak')).toBe('"line\\nbreak"');
  });
});

describe('exportParamsSchema', () => {
  it('accepts a boundary export and fills defaults', () => {
    const p = exportParamsSchema.parse({
      area: { kind: 'relation', relationId: 1543125, name: '東京都' },
      mode: 'boundary',
    });
    expect(p.filters).toEqual([]);
    expect(p.elementTypes).toEqual(['node', 'way', 'relation']);
  });

  it('requires a filter in features mode', () => {
    const r = exportParamsSchema.safeParse({ area: { kind: 'relation', relationId: 1, name: 'x' }, mode: 'features' });
    expect(r.success).toBe(false);
  });

  it('rejects tag keys with QL syntax', () => {
    const r = exportParamsSchema.safeParse({
      area: { kind: 'relation', relationId: 1, name: 'x' },
      mode: 'features',
      filters: [{ key: 'amenity"]' }],
    });
    expect(r.success).toBe(false);
  });

  it('upgrades params saved before drawn areas existed', () => {
    const p = exportParamsSchema.parse({ relationId: 42, areaName: '中区', mode: 'boundary' });
    expect(p.area).toEqual({ kind: 'relation', relationId: 42, name: '中区' });
  });

  it('stores a closed polygon ring open', () => {
    const p = exportParamsSchema.parse({ area: { ...TRIANGLE, coordinates: [...TRIANGLE.coordinates, [139, 35]] }, mode: 'boundary' });
    expect(p.area.kind === 'polygon' && p.area.coordinates).toHaveLength(3);
  });

  it('rejects polygons with fewer than 3 points or invalid coordinates', () => {
    expect(exportParamsSchema.safeParse({ area: { ...TRIANGLE, coordinates: [[139, 35], [139.1, 35]] }, mode: 'boundary' }).success).toBe(false);
    expect(exportParamsSchema.safeParse({ area: { ...TRIANGLE, coordinates: [[139, 95], [139.1, 35], [139, 35.1]] }, mode: 'boundary' }).success).toBe(false);
  });
});

describe('buildExportQuery', () => {
  it('builds a boundary query', () => {
    const q = buildExportQuery(
      exportParamsSchema.parse({ area: { kind: 'relation', relationId: 42, name: 'x' }, mode: 'boundary' }),
    );
    expect(q).toContain('rel(42);');
    expect(q).toContain('out body;');
  });

  it('builds a union of tag filters per element type within the area', () => {
    const q = buildExportQuery(
      exportParamsSchema.parse({
        area: { kind: 'relation', relationId: 2689487, name: '神奈川県' },
        mode: 'features',
        filters: [{ key: 'amenity', value: 'school' }, { key: 'shop' }],
        elementTypes: ['node', 'way'],
      }),
    );
    expect(q).toContain('rel(2689487);map_to_area->.searchArea;');
    expect(q).toContain('node["amenity"="school"](area.searchArea);');
    expect(q).toContain('way["shop"](area.searchArea);');
    expect(q).not.toContain('relation[');
  });

  it('filters a drawn polygon with poly:"lat lon ..."', () => {
    const q = buildExportQuery(
      exportParamsSchema.parse({ area: TRIANGLE, mode: 'features', filters: [{ key: 'amenity', value: 'cafe' }], elementTypes: ['node'] }),
    );
    expect(q).not.toContain('map_to_area');
    expect(q).toContain('node["amenity"="cafe"](poly:"35.0000000 139.0000000 35.0000000 139.1000000 35.1000000 139.1000000");');
  });
});

describe('polygonToGeoJSON', () => {
  it('returns the drawn polygon as a closed ring', () => {
    const p = exportParamsSchema.parse({ area: TRIANGLE, mode: 'boundary' });
    if (p.area.kind !== 'polygon') throw new Error('expected polygon');
    const fc = polygonToGeoJSON(p.area);
    const geometry = fc.features[0]?.geometry;
    expect(geometry?.type).toBe('Polygon');
    expect(geometry?.type === 'Polygon' && geometry.coordinates[0]).toEqual([...TRIANGLE.coordinates, [139, 35]]);
  });
});

describe('toGeoJSON', () => {
  it('converts a closed way to a polygon and adds attribution', () => {
    const data: OverpassResponse = {
      osm3s: { timestamp_osm_base: '2026-12-31T00:00:00Z' },
      elements: [
        { type: 'node', id: 1, lat: 35, lon: 139 },
        { type: 'node', id: 2, lat: 35, lon: 139.1 },
        { type: 'node', id: 3, lat: 35.1, lon: 139.1 },
        { type: 'way', id: 10, nodes: [1, 2, 3, 1], tags: { building: 'yes', name: 'テスト' } },
      ],
    };
    const fc = toGeoJSON(data, new Date('2026-12-31T12:00:00Z'));
    expect(fc.attribution).toBe('© OpenStreetMap contributors');
    expect(fc.osm_base).toBe('2026-12-31T00:00:00Z');
    expect(fc.features).toHaveLength(1);
    expect(fc.features[0]?.geometry.type).toBe('Polygon');
    expect(fc.features[0]?.properties).toMatchObject({ name: 'テスト', id: 'way/10' });
  });
});

describe('runExport', () => {
  const noQuery = () => Promise.reject(new Error('no query expected'));

  it('returns a drawn polygon boundary without querying Overpass', async () => {
    const fc = await runExport(exportParamsSchema.parse({ area: TRIANGLE, mode: 'boundary' }), noQuery);
    expect(fc.features[0]?.geometry.type).toBe('Polygon');
  });

  it('keeps only the relation itself for a relation boundary', async () => {
    const fc = await runExport(
      exportParamsSchema.parse({ area: { kind: 'relation', relationId: 100, name: 'x' }, mode: 'boundary' }),
      async (): Promise<OverpassResponse> => ({
        elements: [
          { type: 'node', id: 1, lat: 35, lon: 139 },
          { type: 'node', id: 2, lat: 35, lon: 139.1 },
          { type: 'node', id: 3, lat: 35.1, lon: 139.1 },
          { type: 'node', id: 9, lat: 35.05, lon: 139.05, tags: { name: '役所', amenity: 'townhall' } },
          { type: 'way', id: 10, nodes: [1, 2, 3, 1] },
          {
            type: 'relation',
            id: 100,
            tags: { type: 'boundary', boundary: 'administrative', name: 'x' },
            members: [
              { type: 'way', ref: 10, role: 'outer' },
              { type: 'node', ref: 9, role: 'admin_centre' },
            ],
          },
        ],
      }),
    );
    expect(fc.features.map((f) => f.properties?.id)).toEqual(['relation/100']);
  });
});

describe('descendantsAt', () => {
  // 神奈川県 > 横浜市 > 中区 > 山下町, and 鎌倉市 directly under the prefecture.
  const file: PrefectureFile = {
    prefecture: [2689487, 4, 382313, '神奈川県', null],
    areas: [
      [1, 7, 2689487, '横浜市', null],
      [2, 7, 2689487, '鎌倉市', null],
      [3, 8, 1, '中区', null],
      [4, 9, 3, '山下町', null],
    ],
  };

  it('lists direct children', () => {
    expect(descendantsAt(file, 2689487, 7).map((a) => a.name)).toEqual(['横浜市', '鎌倉市']);
  });

  it('lists towns of a designated city through its wards', () => {
    expect(descendantsAt(file, 1, 9).map((a) => a.name)).toEqual(['山下町']);
    expect(descendantsAt(file, 2, 9)).toEqual([]);
  });
});

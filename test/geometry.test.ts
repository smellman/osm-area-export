import { describe, expect, it } from 'vitest';
import { bbox, containsPoint, interiorPoint, toMultiPolygon } from '../scripts/data/geometry';

const square = (x: number, y: number, size: number) => [
  [x, y],
  [x + size, y],
  [x + size, y + size],
  [x, y + size],
  [x, y],
];

describe('containsPoint', () => {
  const donut = toMultiPolygon({ type: 'Polygon', coordinates: [square(0, 0, 10), square(4, 4, 2)] });
  if (!donut) throw new Error('expected polygon');

  it('finds points inside the outer ring', () => {
    expect(containsPoint(donut, 1, 1)).toBe(true);
  });

  it('excludes points in a hole or outside', () => {
    expect(containsPoint(donut, 5, 5)).toBe(false);
    expect(containsPoint(donut, 11, 5)).toBe(false);
  });
});

describe('interiorPoint', () => {
  it('lands inside a U shape whose centroid is outside', () => {
    const u = toMultiPolygon({
      type: 'Polygon',
      coordinates: [[[0, 0], [10, 0], [10, 10], [7, 10], [7, 3], [3, 3], [3, 10], [0, 10], [0, 0]]],
    });
    if (!u) throw new Error('expected polygon');
    const p = interiorPoint(u);
    expect(p).not.toBeNull();
    if (p) expect(containsPoint(u, p[0], p[1])).toBe(true);
  });

  it('uses the largest part of a multipolygon', () => {
    const mp = toMultiPolygon({ type: 'MultiPolygon', coordinates: [[square(100, 0, 1)], [square(0, 0, 10)]] });
    if (!mp) throw new Error('expected multipolygon');
    const p = interiorPoint(mp);
    expect(p?.[0]).toBeLessThan(10);
    expect(bbox(mp)).toEqual([0, 0, 101, 10]);
  });
});

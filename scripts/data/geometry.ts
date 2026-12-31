// Small planar geometry helpers for assigning areas and points to their parent areas.
// Coordinates are [lng, lat] degrees; at the scale of Japanese municipalities a planar
// point-in-polygon test is accurate enough.

/** A ring as a flat [x0, y0, x1, y1, ...] array: far smaller than nested arrays for millions of points. */
export type Ring = Float64Array;
/** Outer ring first, then holes. */
export type Polygon = Ring[];
export type MultiPolygon = Polygon[];
export type BBox = [minX: number, minY: number, maxX: number, maxY: number];

export function toRing(coordinates: number[][]): Ring {
  const ring = new Float64Array(coordinates.length * 2);
  coordinates.forEach(([x, y], i) => {
    ring[i * 2] = x ?? 0;
    ring[i * 2 + 1] = y ?? 0;
  });
  return ring;
}

/** GeoJSON Polygon or MultiPolygon coordinates to our compact form. */
export function toMultiPolygon(geometry: { type: string; coordinates: unknown }): MultiPolygon | null {
  if (geometry.type === 'Polygon') {
    return [(geometry.coordinates as number[][][]).map(toRing)];
  }
  if (geometry.type === 'MultiPolygon') {
    return (geometry.coordinates as number[][][][]).map((polygon) => polygon.map(toRing));
  }
  return null;
}

export function bbox(mp: MultiPolygon): BBox {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const polygon of mp) {
    const outer = polygon[0];
    if (!outer) continue;
    for (let i = 0; i < outer.length; i += 2) {
      const x = outer[i] as number;
      const y = outer[i + 1] as number;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  return [minX, minY, maxX, maxY];
}

/** Even-odd ray casting over one ring. */
function inRing(x: number, y: number, ring: Ring): boolean {
  let inside = false;
  const n = ring.length / 2;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const xi = ring[i * 2] as number;
    const yi = ring[i * 2 + 1] as number;
    const xj = ring[j * 2] as number;
    const yj = ring[j * 2 + 1] as number;
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

export function containsPoint(mp: MultiPolygon, x: number, y: number): boolean {
  for (const polygon of mp) {
    const [outer, ...holes] = polygon;
    if (!outer || !inRing(x, y, outer)) continue;
    if (!holes.some((hole) => inRing(x, y, hole))) return true;
  }
  return false;
}

function ringArea(ring: Ring): number {
  let sum = 0;
  const n = ring.length / 2;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    sum += (ring[j * 2] as number) * (ring[i * 2 + 1] as number) - (ring[i * 2] as number) * (ring[j * 2 + 1] as number);
  }
  return Math.abs(sum) / 2;
}

/**
 * A point guaranteed to lie inside the area (unlike the centroid of a crescent or an
 * archipelago): on the horizontal line through the middle of the largest polygon, the
 * midpoint of the widest stretch that is inside it.
 */
export function interiorPoint(mp: MultiPolygon): [number, number] | null {
  let best: Polygon | undefined;
  let bestArea = -1;
  for (const polygon of mp) {
    const outer = polygon[0];
    if (!outer) continue;
    const area = ringArea(outer);
    if (area > bestArea) {
      bestArea = area;
      best = polygon;
    }
  }
  if (!best?.[0]) return null;
  const [, minY, , maxY] = bbox([best]);

  // Try a few scan lines in case one passes exactly through vertices.
  for (const t of [0.5, 0.37, 0.63, 0.25, 0.75]) {
    const y = minY + (maxY - minY) * t;
    const xs: number[] = [];
    for (const ring of best) {
      const n = ring.length / 2;
      for (let i = 0, j = n - 1; i < n; j = i++) {
        const xi = ring[i * 2] as number;
        const yi = ring[i * 2 + 1] as number;
        const xj = ring[j * 2] as number;
        const yj = ring[j * 2 + 1] as number;
        if (yi > y !== yj > y) xs.push(((xj - xi) * (y - yi)) / (yj - yi) + xi);
      }
    }
    xs.sort((a, b) => a - b);
    let widest = 0;
    let point: [number, number] | null = null;
    for (let k = 0; k + 1 < xs.length; k += 2) {
      const a = xs[k] as number;
      const b = xs[k + 1] as number;
      if (b - a > widest) {
        widest = b - a;
        point = [(a + b) / 2, y];
      }
    }
    if (point && containsPoint([best], point[0], point[1])) return point;
  }
  return null;
}

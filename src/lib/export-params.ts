import { z } from 'zod';

/** OSM tag keys in practice: letters, digits and a few separators (e.g. "addr:city", "name:ja"). */
const TAG_KEY_PATTERN = /^[A-Za-z0-9_:.\-]{1,100}$/;

/** Vertices allowed in a drawn polygon. Overpass puts the whole list into the query. */
export const MAX_POLYGON_VERTICES = 500;

export const ELEMENT_TYPES = ['node', 'way', 'relation'] as const;
export type ElementType = (typeof ELEMENT_TYPES)[number];

export const tagFilterSchema = z.object({
  key: z.string().regex(TAG_KEY_PATTERN, 'invalid tag key'),
  /** Omit to match any value (tag exists). */
  value: z.string().min(1).max(255).optional(),
});

const positionSchema = z.tuple([z.number().min(-180).max(180), z.number().min(-90).max(90)]);

/** An administrative boundary relation: prefecture, municipality, ward, town (町) or chome (丁目). */
export const relationAreaSchema = z.object({
  kind: z.literal('relation'),
  relationId: z.number().int().positive(),
  name: z.string().min(1).max(200),
});

/** A polygon the user drew on the map: one outer ring of [lng, lat], not repeating the first point. */
export const polygonAreaSchema = z.object({
  kind: z.literal('polygon'),
  name: z.string().min(1).max(200),
  coordinates: z
    .array(positionSchema)
    .transform((ring) => {
      const first = ring[0];
      const last = ring[ring.length - 1];
      // Accept a closed ring too, and store it open.
      return ring.length > 1 && first && last && first[0] === last[0] && first[1] === last[1]
        ? ring.slice(0, -1)
        : ring;
    })
    .pipe(z.array(positionSchema).min(3, 'a polygon needs 3 points or more').max(MAX_POLYGON_VERTICES)),
});

export const areaSchema = z.discriminatedUnion('kind', [relationAreaSchema, polygonAreaSchema]);
export type Area = z.infer<typeof areaSchema>;
export type PolygonArea = z.infer<typeof polygonAreaSchema>;

/** Rows saved before drawn areas existed kept the relation at the top level. */
function upgradeLegacyParams(input: unknown): unknown {
  if (typeof input !== 'object' || input === null || 'area' in input || !('relationId' in input)) return input;
  const { relationId, areaName, ...rest } = input as { relationId: unknown; areaName: unknown };
  return { ...rest, area: { kind: 'relation', relationId, name: areaName } };
}

export const exportParamsSchema = z.preprocess(
  upgradeLegacyParams,
  z
    .object({
      area: areaSchema,
      /** "boundary": the area polygon itself. "features": OSM features inside the area. */
      mode: z.enum(['boundary', 'features']),
      /** Features matching any one of these tags are exported (OR). */
      filters: z.array(tagFilterSchema).max(10).default([]),
      elementTypes: z.array(z.enum(ELEMENT_TYPES)).min(1).default([...ELEMENT_TYPES]),
    })
    .refine((p) => p.mode === 'boundary' || p.filters.length > 0, {
      message: 'features mode needs at least one tag filter',
      path: ['filters'],
    }),
);

export type ExportParams = z.infer<typeof exportParamsSchema>;

export const createExportSchema = z.object({
  name: z.string().trim().min(1).max(100),
  params: exportParamsSchema,
});

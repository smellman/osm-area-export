import type { ExportParams } from './export-params';
import {
  buildExportQuery,
  polygonToGeoJSON,
  toGeoJSON,
  type ExportFeatureCollection,
  type OverpassResponse,
} from './overpass';

/** Runs an Overpass query; injected so the browser can queue requests and tests can stub it. */
export type QueryRunner = (query: string) => Promise<OverpassResponse>;

/** Builds the GeoJSON for saved export parameters from current OSM data. */
export async function runExport(params: ExportParams, run: QueryRunner): Promise<ExportFeatureCollection> {
  const { area, mode } = params;
  if (mode === 'boundary' && area.kind === 'polygon') {
    // A drawn polygon is its own boundary; no query needed.
    return polygonToGeoJSON(area);
  }
  const geojson = toGeoJSON(await run(buildExportQuery(params)));
  if (mode === 'boundary' && area.kind === 'relation') {
    // Keep only the area polygon, not member nodes such as admin_centre or label.
    const ownId = `relation/${area.relationId}`;
    geojson.features = geojson.features.filter((f) => f.properties?.id === ownId);
  }
  return geojson;
}

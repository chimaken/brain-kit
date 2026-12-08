// Compatibility entry point: travel retains strict parsing and its existing metric shape.
export { MAX_ROUTE_BYTES } from "@schlessera/brain-geo/internal";
export {
  distanceM,
  parseGpx,
  quantizeRoute,
  routeMetrics,
  routePoint,
  trimRoute,
  writeGpx,
} from "@schlessera/brain-geo";
export type { RoutePoint, RouteGeometry, RouteMetrics } from "@schlessera/brain-geo";

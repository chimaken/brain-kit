export { GeoClient } from "./client.js";
export type { GeocodeCandidate, GeoResult, GeoAttribution } from "./client.js";
export type { GeoError, GeoErrorCode, GeoRuntimeOptions, ServiceSource } from "./io.js";
export type { CalculatedRoute, RoutingResult } from "./routing.js";
export type { PoiQuery, PointOfInterest, PoiResult } from "./poi.js";
export type { OverpassResult } from "./overpass.js";
export { fetchCoastline } from "./coastline.js";
export type {
  CoastlineServiceResult,
  CoastlineLayer,
  CoastlineLayerGeometry,
} from "./coastline.js";
export { staticMap } from "./static-map.js";
export type {
  StaticMapInput,
  StaticMapTrack,
  StaticMapPin,
  StaticMapResult,
  StaticMapReason,
  StaticMapTrackEvidence,
  StaticMapPinEvidence,
  StaticMapLegEvidence,
  StaticMapScale,
} from "./static-map.js";

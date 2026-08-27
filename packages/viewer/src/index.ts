export { parseCaliperGlb, type FaceRange, type ParsedPart } from './glb.js';
export { rampColor, mapValuesToColors } from './colormap.js';
export type { OverlayField, OverlayJson } from './overlay-types.js';
export {
  buildViewerMeshes,
  pickFaceId,
  setSelection,
  applyOverlay,
  applyDeformation,
  type ViewerMeshes,
} from './scene.js';
export { ViewerCore, type ViewerCoreOptions } from './core.js';
export { Viewer, isValidOverlay, isValidInspectData, type ViewerProps } from './Viewer.js';
export { Legend, type LegendProps } from './Legend.js';
export { Inspector, type InspectorProps } from './Inspector.js';
export {
  buildFaceFeatureIndex,
  buildOverview,
  faceDetail,
  deriveFeaturesUrl,
  type InspectData,
  type InspectFace,
  type InspectFeatures,
  type InspectHoleGroup,
  type InspectStep,
  type InspectChamfer,
  type InspectFillet,
  type FaceFeature,
  type OverviewItem,
  type FaceDetail,
} from './inspect.js';

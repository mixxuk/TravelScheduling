import { FAKE_ENCODED_POLYLINE } from '../../load/google/responses';

/** Synthetic encoded geometry; no captured Google content. The e2e and load Google doubles answer every shape with it. */
export const encodedPolyline = FAKE_ENCODED_POLYLINE;
export const shapeResponse = { routes: [{ polyline: { encodedPolyline } }] };
export const noShapeResponse = { routes: [] };

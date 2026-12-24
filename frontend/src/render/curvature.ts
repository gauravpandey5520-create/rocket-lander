import * as THREE from 'three';

/**
 * Planet curvature for the flat simulation frame.
 *
 * The physics uses curvilinear coordinates (x, z = distance along the surface, y = altitude),
 * so the scene is flat. To draw a believable horizon, every vertex is bent onto a sphere of
 * the planet's radius centred under the camera. Near the camera the mapping is the identity,
 * so the ship and the ground beneath it are exactly where the physics says they are.
 */
export const curveUniforms = {
  uCurveCenter: { value: new THREE.Vector3() }, // render-space (x, datum y, z) under the camera
  uPlanetR: { value: 6_371_000 },
};

export const CURVE_GLSL = /* glsl */ `
vec4 curveWorld(vec4 cw) {
  vec2 d = cw.xz - uCurveCenter.xz;
  float s = length(d);
  if (uPlanetR > 0.0 && s > 0.5) {
    float a = min(s / uPlanetR, 3.0);
    float h = cw.y - uCurveCenter.y;
    float sa = sin(a);
    float hs = sin(0.5 * a);
    float horiz = (uPlanetR + h) * sa;
    float vert = h * cos(a) - 2.0 * uPlanetR * hs * hs;
    cw.xz = uCurveCenter.xz + d / s * horiz;
    cw.y = uCurveCenter.y + vert;
  }
  return cw;
}
`;

const PROJECT_CHUNK = /* glsl */ `
vec4 cw = vec4( transformed, 1.0 );
#ifdef USE_BATCHING
  cw = batchingMatrix * cw;
#endif
#ifdef USE_INSTANCING
  cw = instanceMatrix * cw;
#endif
cw = curveWorld( modelMatrix * cw );
vec4 mvPosition = viewMatrix * cw;
gl_Position = projectionMatrix * mvPosition;
`;

/** Patch a built-in material so its vertices follow the planet's curvature. */
export function curved<T extends THREE.Material>(material: T): T {
  material.onBeforeCompile = (shader) => {
    shader.uniforms.uCurveCenter = curveUniforms.uCurveCenter;
    shader.uniforms.uPlanetR = curveUniforms.uPlanetR;
    shader.vertexShader =
      'uniform vec3 uCurveCenter;\nuniform float uPlanetR;\n' +
      CURVE_GLSL +
      shader.vertexShader.replace('#include <project_vertex>', PROJECT_CHUNK);
  };
  material.customProgramCacheKey = () => 'curved';
  return material;
}

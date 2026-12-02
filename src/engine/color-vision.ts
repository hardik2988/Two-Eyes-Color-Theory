import * as THREE from 'three'

/** Approximate full-severity deuteranopia matrix in linear RGB, following Machado et al. */
export const DEUTERANOPIA_MATRIX_ROWS = [
  [0.367322, 0.860646, -0.227968],
  [0.280085, 0.672501, 0.047413],
  [-0.01182, 0.04294, 0.968881],
] as const

export type RGB = readonly [number, number, number]

export function createDeuteranopiaMatrix(): THREE.Matrix3 {
  return new THREE.Matrix3().set(
    ...DEUTERANOPIA_MATRIX_ROWS[0],
    ...DEUTERANOPIA_MATRIX_ROWS[1],
    ...DEUTERANOPIA_MATRIX_ROWS[2],
  )
}

/** CPU reference for unit tests; the shader also floors negative simulated light to zero. */
export function simulateDeuteranopia(rgb: RGB): [number, number, number] {
  const [r, g, b] = rgb
  return DEUTERANOPIA_MATRIX_ROWS.map(row => Math.max(0, row[0] * r + row[1] * g + row[2] * b)) as [
    number,
    number,
    number,
  ]
}

/**
 * Unified final post-processing pass (replaces OutputPass + SMAA + a separate vision pass):
 *  1. Machado deuteranopia simulation in *linear* HDR light (where the matrix is defined),
 *  2. ACES filmic tone mapping,
 *  3. sRGB transfer,
 *  4. a gentle architectural lens vignette.
 * One full-screen draw instead of three keeps fill-rate cost minimal.
 */
export const DEUTERANOPIA_SHADER = {
  uniforms: {
    tDiffuse: { value: null as THREE.Texture | null },
    uStrength: { value: 0 },
    uVisionMatrix: { value: createDeuteranopiaMatrix() },
    uVignetteDarkness: { value: 0.22 },
    uVignetteOffset: { value: 1.2 },
    uExposure: { value: 0.8 },
  },
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main() {
      vUv = uv;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }
  `,
  fragmentShader: /* glsl */ `
    uniform sampler2D tDiffuse;
    uniform float uStrength;
    uniform mat3 uVisionMatrix;
    uniform float uVignetteDarkness;
    uniform float uVignetteOffset;
    uniform float uExposure;
    varying vec2 vUv;

    float sanitizeChannel(float value) {
      if (isnan(value) || isinf(value)) return 0.0;
      return clamp(value, 0.0, 12.0);
    }

    vec3 rrtOdtFit(vec3 v) {
      vec3 a = v * (v + 0.0245786) - 0.000090537;
      vec3 b = v * (0.983729 * v + 0.4329510) + 0.238081;
      return a / b;
    }

    vec3 acesFilmic(vec3 color) {
      const mat3 inMat = mat3(
        vec3(0.59719, 0.07600, 0.02840),
        vec3(0.35458, 0.90834, 0.13383),
        vec3(0.04823, 0.01566, 0.83777)
      );
      const mat3 outMat = mat3(
        vec3(1.60475, -0.10208, -0.00327),
        vec3(-0.53108, 1.10813, -0.07276),
        vec3(-0.07367, -0.00605, 1.07602)
      );
      color *= uExposure / 0.6;
      color = outMat * rrtOdtFit(inMat * color);
      return clamp(color, 0.0, 1.0);
    }

    vec3 linearToSrgb(vec3 v) {
      return mix(pow(v, vec3(0.41666)) * 1.055 - 0.055, v * 12.92, vec3(lessThanEqual(v, vec3(0.0031308))));
    }

    void main() {
      vec4 sampled = texture2D(tDiffuse, vUv);

      // 1. Colour-vision pass in linear light: Machado deuteranopia simulation (Jack vs John)
      vec3 source = vec3(sanitizeChannel(sampled.r), sanitizeChannel(sampled.g), sanitizeChannel(sampled.b));
      vec3 color = source;
      if (uStrength > 0.001) {
        vec3 transformed = uVisionMatrix * source;
        vec3 simulated = vec3(sanitizeChannel(transformed.r), sanitizeChannel(transformed.g), sanitizeChannel(transformed.b));
        color = mix(source, simulated, clamp(uStrength, 0.0, 1.0));
      }

      // 2. Filmic tone mapping + display encoding
      color = linearToSrgb(acesFilmic(color));

      // 3. Subtle architectural lens vignette
      float dist = length(vUv - 0.5);
      float vignette = smoothstep(uVignetteOffset, uVignetteOffset - 0.55, dist);
      color = mix(color * (1.0 - uVignetteDarkness), color, vignette);

      gl_FragColor = vec4(color, 1.0);
    }
  `,
}

import * as THREE from 'three'
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js'
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js'
import { GTAOPass } from 'three/examples/jsm/postprocessing/GTAOPass.js'
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js'
import { ShaderPass } from 'three/examples/jsm/postprocessing/ShaderPass.js'
import { DEUTERANOPIA_SHADER } from './color-vision'
import type { Quality } from './save'

type Preset = {
  pixelRatio: number
  shadows: boolean
  /** The room is static, so the sun shadow map is rendered once and reused: a large map costs no per-frame time. */
  shadowMap: number
  bloom: boolean
  gtao: boolean
  /** Hardware MSAA samples on the HDR scene target (0 = none). Cheaper and sharper than SMAA. */
  msaa: number
}

export const QUALITY_PRESETS: Record<Quality, Preset> = {
  low: { pixelRatio: 1.0, shadows: true, shadowMap: 1024, bloom: false, gtao: false, msaa: 0 },
  medium: { pixelRatio: 1.0, shadows: true, shadowMap: 2048, bloom: false, gtao: false, msaa: 4 },
  high: { pixelRatio: 1.25, shadows: true, shadowMap: 2048, bloom: true, gtao: true, msaa: 4 },
  ultra: { pixelRatio: 1.5, shadows: true, shadowMap: 4096, bloom: true, gtao: true, msaa: 4 },
}

/**
 * EffectComposer resizes every pass to full resolution; AO and bloom are low-frequency effects,
 * so keep them at half resolution (a quarter of the pixels) whenever the composer resizes.
 */
function halveResolution(pass: { setSize(width: number, height: number): void }): void {
  const setSize = pass.setSize.bind(pass)
  pass.setSize = (width: number, height: number) =>
    setSize(Math.max(1, Math.floor(width * 0.5)), Math.max(1, Math.floor(height * 0.5)))
}

/** Pick a starting quality from device hints; defaults to medium on standard laptops for rock-solid 60 fps. */
export function suggestQuality(): Quality {
  if (typeof window === 'undefined') return 'medium'
  const coarse = matchMedia('(pointer: coarse)').matches
  const cores = navigator.hardwareConcurrency ?? 4
  if (coarse || cores < 4) return 'low'
  if (cores < 8) return 'medium'
  return 'high'
}

/**
 * Owns the WebGL renderer, the post-processing chain and resize handling.
 *
 * Pipeline (Medium+): RenderPass into a multisampled half-float HDR target -> optional GTAO ->
 * optional bloom -> ONE final pass doing linear colour-vision simulation, ACES tone mapping,
 * sRGB encoding and vignette. Low renders straight to the canvas.
 */
export class Renderer {
  readonly gl: THREE.WebGLRenderer
  private composer?: EffectComposer
  private bloom?: UnrealBloomPass
  private gtao?: GTAOPass
  private readonly visionPass: ShaderPass
  private visionStrength_ = 0
  private visionTarget = 0
  private preset: Preset
  private scene?: THREE.Scene
  private camera?: THREE.PerspectiveCamera
  private frameCount = 0
  private lastFpsCheck = performance.now()
  private lowFpsCounter = 0
  private currentQuality: Quality
  private onAutoReduce?: (newQuality: Quality) => void
  private readonly size = new THREE.Vector2()

  constructor(readonly canvas: HTMLCanvasElement, quality: Quality) {
    this.currentQuality = quality
    this.preset = QUALITY_PRESETS[quality]
    // Canvas MSAA is off: Medium+ antialias inside the HDR target, Low prioritises raw speed.
    this.gl = new THREE.WebGLRenderer({
      canvas,
      antialias: false,
      stencil: false,
      powerPreference: 'high-performance',
    })
    this.gl.outputColorSpace = THREE.SRGBColorSpace
    this.gl.toneMapping = THREE.ACESFilmicToneMapping
    this.gl.toneMappingExposure = 0.8
    this.gl.shadowMap.type = THREE.PCFShadowMap
    // Everything that casts a shadow is static: redraw the shadow map only when invalidated.
    this.gl.shadowMap.autoUpdate = false
    this.gl.shadowMap.needsUpdate = true

    this.visionPass = new ShaderPass(DEUTERANOPIA_SHADER)
    this.visionPass.uniforms.uExposure.value = this.gl.toneMappingExposure
    this.applyQuality(quality)
    window.addEventListener('resize', () => this.resize())
  }

  get shadowMapSize(): number {
    return this.preset.shadowMap
  }

  get visionStrength(): number {
    return this.visionStrength_
  }

  get visionPassCount(): number {
    return 1
  }

  /** Re-render shadow maps on the next frame (after static geometry or shadow settings change). */
  invalidateShadows(): void {
    this.gl.shadowMap.needsUpdate = true
  }

  setAutoReduceCallback(cb: (newQuality: Quality) => void): void {
    this.onAutoReduce = cb
  }

  setVisionMode(mode: 'jack' | 'john' | 'aria' | 'kai', reducedMotion = false): void {
    this.visionTarget = mode === 'john' || mode === 'kai' ? 1 : 0
    if (reducedMotion) this.visionStrength_ = this.visionTarget
    this.visionPass.uniforms.uStrength.value = this.visionStrength_
  }

  updateVision(dt: number): void {
    const blend = 1 - Math.exp(-14 * Math.max(0, dt))
    this.visionStrength_ += (this.visionTarget - this.visionStrength_) * blend
    if (Math.abs(this.visionTarget - this.visionStrength_) < 0.001) this.visionStrength_ = this.visionTarget
    this.visionPass.uniforms.uStrength.value = this.visionStrength_
  }

  applyQuality(quality: Quality): void {
    this.currentQuality = quality
    this.preset = QUALITY_PRESETS[quality]
    this.gl.shadowMap.enabled = this.preset.shadows
    this.gl.shadowMap.needsUpdate = true
    this.gl.setPixelRatio(Math.min(window.devicePixelRatio || 1, this.preset.pixelRatio))
    this.disposeComposer()
    this.lowFpsCounter = 0
    this.resize()
  }

  private disposeComposer(): void {
    this.bloom?.dispose()
    this.gtao?.dispose()
    if (this.composer) {
      this.composer.renderTarget1.dispose()
      this.composer.renderTarget2.dispose()
      this.composer.dispose()
    }
    this.composer = undefined
    this.bloom = undefined
    this.gtao = undefined
  }

  private ensureComposer(scene: THREE.Scene, camera: THREE.PerspectiveCamera): EffectComposer {
    if (this.composer && this.scene === scene && this.camera === camera) return this.composer
    this.disposeComposer()
    this.scene = scene
    this.camera = camera
    const size = this.gl.getDrawingBufferSize(this.size)
    const w = this.canvas.clientWidth || window.innerWidth
    const h = this.canvas.clientHeight || window.innerHeight
    // Half-float keeps real HDR highlights for tone mapping/bloom (8-bit targets clipped them at 1.0).
    const target = new THREE.WebGLRenderTarget(size.x, size.y, {
      type: THREE.HalfFloatType,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      depthBuffer: true,
      stencilBuffer: false,
      samples: this.preset.msaa,
    })
    this.composer = new EffectComposer(this.gl, target)

    // 1. Scene
    this.composer.addPass(new RenderPass(scene, camera))

    // 2. Half-resolution ground-truth ambient occlusion (High / Ultra)
    if (this.preset.gtao) {
      const gtao = new GTAOPass(scene, camera, Math.max(256, Math.floor(w * 0.5)), Math.max(180, Math.floor(h * 0.5)))
      gtao.output = GTAOPass.OUTPUT.Default
      gtao.blendIntensity = 1.1
      gtao.pdSamples = this.currentQuality === 'ultra' ? 10 : 6
      gtao.pdRings = 2
      gtao.updateGtaoMaterial({
        radius: 0.5,
        distanceFallOff: 1.0,
        scale: 1.1,
        samples: this.currentQuality === 'ultra' ? 16 : 12,
      })
      halveResolution(gtao)
      this.gtao = gtao
      this.composer.addPass(gtao)
    }

    // 3. Gentle optical bloom limited to genuine HDR highlights (sun on glass/brass, cove LEDs)
    if (this.preset.bloom) {
      const bloomSize = new THREE.Vector2(Math.floor(w * 0.5), Math.floor(h * 0.5))
      this.bloom = new UnrealBloomPass(bloomSize, 0.14, 0.35, 1.05)
      halveResolution(this.bloom)
      this.composer.addPass(this.bloom)
    }

    // 4. Single final pass: linear colour-vision + ACES + sRGB + vignette
    this.composer.addPass(this.visionPass)

    this.composer.setPixelRatio(this.gl.getPixelRatio())
    this.composer.setSize(w, h)
    return this.composer
  }

  resize(): void {
    const w = this.canvas.clientWidth || window.innerWidth
    const h = this.canvas.clientHeight || window.innerHeight
    this.gl.setSize(w, h, false)
    if (this.composer) {
      this.composer.setPixelRatio(this.gl.getPixelRatio())
      this.composer.setSize(w, h)
    }
    if (this.camera) {
      this.camera.aspect = w / h
      this.camera.updateProjectionMatrix()
    }
  }

  render(scene: THREE.Scene, camera: THREE.PerspectiveCamera): void {
    const w = this.canvas.clientWidth || window.innerWidth
    const h = this.canvas.clientHeight || window.innerHeight
    if (Math.abs(camera.aspect - w / h) > 1e-3) {
      camera.aspect = w / h
      camera.updateProjectionMatrix()
    }

    // Adaptive performance monitor: step quality down gracefully under sustained load.
    this.frameCount++
    const now = performance.now()
    if (now - this.lastFpsCheck >= 1000) {
      const fps = (this.frameCount * 1000) / (now - this.lastFpsCheck)
      this.frameCount = 0
      this.lastFpsCheck = now
      // Ignore stalls from hidden tabs / long pauses so they never trigger a downgrade.
      if (fps > 5 && fps < 48) {
        this.lowFpsCounter++
        if (this.lowFpsCounter >= 3) {
          this.lowFpsCounter = 0
          if (this.currentQuality === 'ultra') this.onAutoReduce?.('high')
          else if (this.currentQuality === 'high') this.onAutoReduce?.('medium')
          else if (this.currentQuality === 'medium' && fps < 38) this.onAutoReduce?.('low')
        }
      } else {
        this.lowFpsCounter = Math.max(0, this.lowFpsCounter - 1)
      }
    }

    // Low preset with normal vision: draw straight to the canvas (renderer applies ACES + sRGB).
    if (!this.preset.bloom && !this.preset.gtao && this.preset.msaa === 0 && this.visionStrength_ < 0.001) {
      this.gl.render(scene, camera)
      return
    }

    this.ensureComposer(scene, camera).render()
  }
}

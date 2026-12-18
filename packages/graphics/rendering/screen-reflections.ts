import type { Camera } from '@luz/core'
import { Transform } from '@luz/core'
import { Vector2 } from '@luz/math'
import type { PipelineCompiler } from '../compilers/pipeline-compiler'
import type { FrameRenderer } from '../renderer/frame-renderer'
import type { RenderBackend } from '../renderer/render-backend'
import type { RenderModel } from '../renderer/render-model'
import type { RenderPipeline } from '../renderer/render-pipeline'
import { RenderQueue } from '../renderer/render-queue'
import type { RenderTarget } from '../renderer/render-target'
import { ResourceScope } from '../resources/resource-scope'
import type { Texture } from '../types/texture'
import type { UniformValue } from '../types/uniform'
import { SCREEN_REFLECTION_QUALITY, type ScreenReflectionSettings } from './settings'
import { compileBuiltinPipeline, compileReflectionSurface } from './shader-catalog'

interface ReflectionFrame {
  camera: Camera
  depthTexture: Texture
  sceneTexture: Texture
  settings: ScreenReflectionSettings
  specularUniforms: Record<string, UniformValue>
}

interface ReflectionTargets {
  surface: Texture
  response: Texture
  radiance: Texture
  ambient: RenderTarget
  blur?: { texture: Texture; target: RenderTarget }
  trace: RenderTarget
  resolve: RenderTarget
}

export class ScreenReflections {
  private readonly scope: ResourceScope
  private readonly queue = new RenderQueue()

  private frame!: ReflectionFrame
  private targets?: ReflectionTargets
  private surfacePipeline?: RenderPipeline
  private tracePipeline?: RenderPipeline
  private blurPipeline?: RenderPipeline
  private resolvePipeline?: RenderPipeline

  constructor(
    backend: RenderBackend,
    private readonly compiler: PipelineCompiler,
    private readonly renderer: FrameRenderer,
    model: RenderModel
  ) {
    this.scope = new ResourceScope(backend)

    this.queue.batches.push({ transform: Transform.createOrigin(), model })
    this.queue.sortByMaterialThenDepth()
  }

  destroy(): void {
    this.scope.destroy()

    this.targets = undefined
  }

  beginFrame(frame: ReflectionFrame, isEnabled: boolean) {
    if (!isEnabled) {
      if (this.targets) {
        this.destroy()
      }

      return
    }

    this.frame = frame
    this.surfacePipeline ??= compileReflectionSurface(this.compiler)
    this.tracePipeline ??= compileBuiltinPipeline(this.compiler, 'screen-reflection.pipeline.json')
    this.resolvePipeline ??= compileBuiltinPipeline(this.compiler, 'screen-reflection-resolve.pipeline.json')

    const isBlurred = frame.settings.blur > 0

    if (isBlurred) {
      this.blurPipeline ??= compileBuiltinPipeline(this.compiler, 'screen-reflection-blur.pipeline.json')
    }

    const { width, height } = frame.sceneTexture
    const { resolutionScale } = SCREEN_REFLECTION_QUALITY[frame.settings.quality]
    const traceWidth = Math.max(1, Math.ceil(width * resolutionScale))
    const traceHeight = Math.max(1, Math.ceil(height * resolutionScale))

    if (
      this.targets?.trace.width !== traceWidth ||
      this.targets.trace.height !== traceHeight ||
      this.targets.ambient.width !== width ||
      this.targets.ambient.height !== height ||
      Boolean(this.targets.blur) !== isBlurred
    ) {
      this.destroy()

      try {
        this.targets = this.createTargets(traceWidth, traceHeight)
      } catch (error) {
        this.destroy()
        throw error
      }
    }

    return { pipeline: this.surfacePipeline, target: this.targets.ambient }
  }

  private createTargets(traceWidth: number, traceHeight: number): ReflectionTargets {
    const { textures, buffers } = this.scope.backend
    const { sceneTexture, depthTexture } = this.frame
    const { width, height } = sceneTexture
    const surface = textures.create({ width, height, precision: 8, filtering: 'none' })
    const response = textures.create({ width, height, precision: 8, filtering: 'none' })
    const createTraceTexture = () =>
      textures.create({ width: traceWidth, height: traceHeight, precision: 16, filtering: 'none' })
    const radiance = createTraceTexture()
    const blur =
      this.frame.settings.blur > 0
        ? {
            texture: createTraceTexture(),
            target: { width: traceWidth, height: traceHeight, frameBuffer: buffers.create('frameBuffer') }
          }
        : undefined
    const ambient = buffers.create('frameBuffer')
    const trace = buffers.create('frameBuffer')
    const resolve = buffers.create('frameBuffer')

    buffers.attach(ambient, sceneTexture, 0x8ce0)
    buffers.attach(ambient, surface, 0x8ce1)
    buffers.attach(ambient, response, 0x8ce2)
    buffers.attach(ambient, depthTexture, 0x8d00)
    buffers.attach(trace, radiance, 0x8ce0)

    if (blur) {
      buffers.attach(blur.target.frameBuffer, blur.texture, 0x8ce0)
    }

    // The resolve reads the opaque depth and material buffers. Only scene color may be attached.
    buffers.attach(resolve, sceneTexture, 0x8ce0)

    return {
      surface,
      response,
      radiance,
      blur,
      ambient: { width, height, frameBuffer: ambient },
      trace: { width: traceWidth, height: traceHeight, frameBuffer: trace },
      resolve: { width, height, frameBuffer: resolve }
    }
  }

  render(): void {
    const { camera, settings, sceneTexture, depthTexture, specularUniforms } = this.frame
    const { trace, blur, resolve, radiance, surface, response } = this.targets!
    const guides = {
      depthTexture,
      surfaceTexture: surface,
      responseTexture: response,
      maximumRoughness: settings.maximumRoughness
    }

    this.renderer.renderQueue(this.queue, this.tracePipeline!, {
      target: trace,
      camera,
      uniforms: {
        ...guides,
        sceneTexture,
        traceResolution: new Vector2([trace.width, trace.height]),
        reflectionStepCount: SCREEN_REFLECTION_QUALITY[settings.quality].stepCount,
        maximumDistance: settings.maximumDistance,
        fadeDistance: settings.fadeDistance,
        reflectionIntensity: settings.intensity,
        ...specularUniforms
      }
    })

    if (blur) {
      const uniforms = { ...guides, reflectionBlur: settings.blur }

      this.renderer.renderQueue(this.queue, this.blurPipeline!, {
        target: blur.target,
        camera,
        uniforms: { ...uniforms, reflectionTexture: radiance, direction: new Vector2([1, 0]) }
      })
      this.renderer.renderQueue(this.queue, this.blurPipeline!, {
        target: trace,
        camera,
        uniforms: { ...uniforms, reflectionTexture: blur.texture, direction: new Vector2([0, 1]) }
      })
    }

    this.renderer.renderQueue(this.queue, this.resolvePipeline!, {
      target: resolve,
      camera,
      uniforms: { ...guides, reflectionTexture: radiance }
    })
  }
}

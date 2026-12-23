import { type Camera, type Rectangle, Transform } from '@luz/core'
import type { CharcoalStyle } from '@luz/formats'
import { Matrix4, Vector2, Vector4 } from '@luz/math'
import type { PipelineCompiler } from '../compilers/pipeline-compiler'
import type { FrameRenderer } from '../renderer/frame-renderer'
import type { RenderBackend } from '../renderer/render-backend'
import type { RenderBatch } from '../renderer/render-batch'
import type { RenderModel } from '../renderer/render-model'
import type { RenderPipeline } from '../renderer/render-pipeline'
import { RenderQueue } from '../renderer/render-queue'
import type { RenderTarget } from '../renderer/render-target'
import { ResourceScope } from '../resources/resource-scope'
import type { Texture } from '../types/texture'
import { BoundingBoxCalculator } from './bounding-box-calculator'
import { calculateBoundingBoxNormalizedDeviceCoordinateRectangle } from './projected-rectangle'
import { compileBuiltinPipeline } from './shader-catalog'

interface ContourRegion {
  batch: RenderBatch
  style: CharcoalStyle
  scissor: Rectangle
  strokeOrigin: Vector2
  smudgeOffset: number
  haloRadius: number
  detail: number
}

export class CharcoalContours {
  private readonly scope: ResourceScope
  private readonly bounds = new BoundingBoxCalculator()
  private readonly regions: ContourRegion[] = []
  private readonly silhouette = new RenderQueue()
  private readonly composite = new RenderQueue()

  private maskPipeline?: RenderPipeline
  private contourPipeline?: RenderPipeline
  private mask?: { target: RenderTarget; texture: Texture }
  private camera!: Camera
  private target!: RenderTarget
  private sceneDepth!: Texture

  constructor(
    backend: RenderBackend,
    private readonly compiler: PipelineCompiler,
    private readonly renderer: FrameRenderer,
    fullscreen: RenderModel
  ) {
    this.scope = new ResourceScope(backend)

    this.composite.batches.push({ transform: Transform.createOrigin(), model: fullscreen })
  }

  destroy(): void {
    this.scope.destroy()
    this.bounds.clear()

    this.mask = undefined
    this.regions.length = 0
    this.silhouette.batches.length = 0
  }

  beginFrame(camera: Camera, target: RenderTarget, sceneDepth: Texture, batches: RenderBatch[]): void {
    this.regions.length = 0
    this.camera = camera
    this.target = target
    this.sceneDepth = sceneDepth

    let resolution = 0

    for (const batch of batches) {
      for (const name of batch.meshes ?? Object.keys(batch.model.primitives)) {
        const style = batch.model.primitives[name]?.material.stylization

        if (!style || style.contourWidth === 0 || !batch.model.source.isVisible) {
          continue
        }

        const region = this.calculateRegion({ ...batch, meshes: [name] }, style)

        if (region) {
          this.regions.push(region)

          resolution = Math.max(resolution, region.scissor.width, region.scissor.height)
        }
      }
    }

    if (!resolution) {
      if (this.mask) {
        this.destroy()
      }

      return
    }

    this.maskPipeline ??= compileBuiltinPipeline(this.compiler, 'charcoal-mask.pipeline.json')
    this.contourPipeline ??= compileBuiltinPipeline(this.compiler, 'charcoal-contour.pipeline.json')

    // Reuse one depth tile across all meshes. Leave headroom so a footstep cannot resize it every frame.
    const size = Math.min(1024, Math.max(64, 2 ** Math.ceil(Math.log2(resolution))))

    if (!this.mask || this.mask.target.width < size || this.mask.target.width > size * 2) {
      this.scope.destroy()

      this.mask = undefined

      try {
        const { textures, buffers } = this.scope.backend
        const texture = textures.create({
          width: size,
          height: size,
          format: 'depth',
          precision: 24,
          filtering: 'none'
        })
        const frameBuffer = buffers.create('frameBuffer')

        buffers.attach(frameBuffer, texture, 0x8d00)

        this.mask = { texture, target: { width: size, height: size, frameBuffer } }
      } catch (error) {
        this.destroy()
        throw error
      }
    }
  }

  private calculateRegion(batch: RenderBatch, style: CharcoalStyle): ContourRegion | null {
    const bounds = this.bounds.calculate(batch.model.source, batch.transform)

    if (!bounds) {
      return null
    }

    const { projectionMatrix, viewMatrix } = this.camera
    const viewProjection = Matrix4.multiply(projectionMatrix, viewMatrix)
    const rectangle = calculateBoundingBoxNormalizedDeviceCoordinateRectangle(bounds, viewProjection)

    if (!rectangle) {
      return null
    }

    const { width, height } = this.target
    const size =
      0.5 *
      Math.max((rectangle.maximumX - rectangle.minimumX) * width, (rectangle.maximumY - rectangle.minimumY) * height)
    const detail = Math.min(1, Math.max(0, (size - 44) / 220))
    const viewModel = Matrix4.multiply(viewMatrix, batch.transform.modelMatrix)
    const direction = viewModel[0] / Math.max(1e-6, Math.hypot(viewModel[0], viewModel[1], viewModel[2]))

    // Give small subjects a proportionally wider mark without letting the tail outgrow the silhouette.
    const reach = Math.min(32, size * 0.18, 9 + size * 0.047)
    const smudgeOffset = direction * reach * style.contourWidth * style.smudgeStrength
    const haloRadius = style.glowStrength || style.sparkleStrength ? Math.min(30, size * 0.23) : 0
    const margin = Math.ceil(Math.max(haloRadius, style.contourWidth * 3 + Math.abs(smudgeOffset) * 1.3)) + 1
    const x = Math.max(0, Math.floor((rectangle.minimumX + 1) * width * 0.5) - margin)
    const y = Math.max(0, Math.floor((rectangle.minimumY + 1) * height * 0.5) - margin)
    const right = Math.min(width, Math.ceil((rectangle.maximumX + 1) * width * 0.5) + margin)
    const top = Math.min(height, Math.ceil((rectangle.maximumY + 1) * height * 0.5) + margin)
    const scissor = { x, y, width: right - x, height: top - y }

    if (scissor.width <= 0 || scissor.height <= 0) {
      return null
    }

    // A moving limb changes the crop each frame. Anchor the paper to the model instead.
    const origin = viewProjection.transform(new Vector4([...batch.transform.worldTranslation, 1]))
    const strokeOrigin =
      origin.w > 1e-6
        ? new Vector2([(origin.x / origin.w + 1) * width * 0.5, (origin.y / origin.w + 1) * height * 0.5])
        : new Vector2([width * 0.5, height * 0.5])

    return { batch, style, scissor, strokeOrigin, smudgeOffset, haloRadius, detail }
  }

  render(elapsedTime: number): void {
    if (!this.mask || !this.maskPipeline || !this.contourPipeline) {
      return
    }

    const { camera, target, sceneDepth, mask } = this

    for (const { batch, style, scissor, strokeOrigin, smudgeOffset, haloRadius, detail } of this.regions) {
      const longestSide = Math.max(scissor.width, scissor.height)
      const scale = longestSide <= mask.target.width ? 1 : (mask.target.width - 1) / longestSide
      const width = Math.max(1, Math.floor(target.width * scale))
      const height = Math.max(1, Math.floor(target.height * scale))
      const scaleX = width / target.width
      const scaleY = height / target.height
      const x = Math.floor(scissor.x * scaleX)
      const y = Math.floor(scissor.y * scaleY)
      const maskTransform = new Vector4([x, y, scaleX, scaleY])
      const viewport = { x: -x, y: -y, width, height }

      this.silhouette.batches[0] = batch

      this.renderer.renderQueue(this.silhouette, this.maskPipeline, {
        target: { ...mask.target, viewport },
        camera,
        clear: { depth: 1 },
        uniforms: { sceneDepth, maskTransform }
      })
      this.renderer.renderQueue(this.composite, this.contourPipeline, {
        target,
        scissor,
        uniforms: {
          silhouetteDepth: mask.texture,
          maskTransform,
          sceneDepth,
          strokeOrigin,
          smudgeOffset,
          contourWidth: style.contourWidth * (0.88 + 0.12 * detail),
          contourIrregularity: style.contourIrregularity,
          smudgeStrength: style.smudgeStrength,
          contourDetail: detail,
          haloRadius,
          glowStrength: style.glowStrength ?? 0,
          sparkleStrength: style.sparkleStrength ?? 0,
          elapsedTime
        }
      })
    }

    this.silhouette.batches.length = 0
  }
}

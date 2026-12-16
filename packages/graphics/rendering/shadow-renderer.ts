import type { Entity, Light } from '@luz/core'
import { isModel } from '../model'
import type { FrameBuffer } from '../buffers/frame-buffer'
import type { ModelCompiler } from '../compilers/model-compiler'
import { FrameRenderer } from '../renderer/frame-renderer'
import type { LightBatch } from '../renderer/light-batch'
import type { RenderBackend } from '../renderer/render-backend'
import type { RenderPipeline } from '../renderer/render-pipeline'
import type { RenderTarget } from '../renderer/render-target'
import { ResourceScope } from '../resources/resource-scope'
import type { Texture } from '../types/texture'
import { SHADOW_RESOLUTIONS, type ShadowSettings } from './settings'

interface ShadowMap {
  texture: Texture
  target: RenderTarget
  color?: Texture
}

export class ShadowRenderer {
  private readonly scope: ResourceScope
  private readonly renderer: FrameRenderer
  private readonly maps = new Map<Light, ShadowMap>()
  private readonly renderedLights = new Set<Light>()
  private readonly tintMaps = new Map<Light, ShadowMap>()

  private areTintedShadowsEnabled = false
  private resolution: number = SHADOW_RESOLUTIONS.high

  constructor(
    backend: RenderBackend,
    private readonly models: ModelCompiler
  ) {
    this.scope = new ResourceScope(backend)
    this.renderer = new FrameRenderer(backend, (model) => models.requireCompiledModel(model))
  }

  beginFrame(lights: readonly Light[], settings: ShadowSettings): void {
    const activeLights = new Set(settings.isEnabled ? lights : [])

    this.resolution = SHADOW_RESOLUTIONS[settings.quality]
    this.areTintedShadowsEnabled = settings.isEnabled && settings.areTintedShadowsEnabled

    this.renderedLights.clear()

    for (const [light, map] of this.maps) {
      if (!activeLights.has(light) || map.texture.width !== this.resolution) {
        this.destroyMap(map)
        this.maps.delete(light)
      }
    }

    for (const [light, map] of this.tintMaps) {
      if (!this.areTintedShadowsEnabled || !this.maps.has(light)) {
        this.destroyMap(map)
        this.tintMaps.delete(light)
      }
    }
  }

  private destroyMap(map: ShadowMap): void {
    this.scope.backend.buffers.destroy(map.target.frameBuffer!)
    this.scope.backend.textures.destroy(map.texture)

    if (map.color) {
      this.scope.backend.textures.destroy(map.color)
    }
  }

  private createMap(isTinted: boolean): ShadowMap {
    const { textures, buffers } = this.scope.backend
    const size = isTinted ? this.resolution / 2 : this.resolution
    const dimensions = { width: size, height: size }
    const texture = textures.create({ ...dimensions, format: 'depth', precision: 32 })

    let color: Texture | undefined
    let frameBuffer: FrameBuffer | undefined

    try {
      frameBuffer = buffers.create('frameBuffer')

      if (isTinted) {
        color = textures.create({ ...dimensions, precision: 8, filtering: 'none' })

        buffers.attach(frameBuffer, color, 0x8ce0)
      }

      buffers.attach(frameBuffer, texture, 0x8d00)

      return { texture, color, target: { ...dimensions, frameBuffer } }
    } catch (error) {
      if (frameBuffer) {
        buffers.destroy(frameBuffer)
      }

      if (color) {
        textures.destroy(color)
      }

      textures.destroy(texture)
      throw error
    }
  }

  private hasTintedCasters(entities: Entity[]): boolean {
    return entities.some((entity) =>
      Object.values(entity.components).some((component) => {
        if (!isModel(component) || !component.isVisible || !component.isShadowCaster) {
          return false
        }

        const model = this.models.requireCompiledModel(component)

        return Object.values(model.primitives).some(({ material }) => material.canCastTintedShadow)
      })
    )
  }

  private renderMap(batch: LightBatch, pipeline: RenderPipeline, map: ShadowMap): void {
    this.renderer.clear()
    this.renderer.renderFrame(
      { shadowMapping: pipeline },
      { camera: batch.light.shadowCamera, target: map.target, time: 0 },
      [batch],
      [],
      [],
      { isTintedShadowPass: !!map.color, clear: { shadowMapping: { depth: 1 } } }
    )
  }

  render(batch: LightBatch, pipeline: RenderPipeline, tintPipeline?: RenderPipeline) {
    const { light } = batch

    let map = this.maps.get(light)
    let tint = this.tintMaps.get(light)

    if (!map) {
      map = this.createMap(false)

      this.maps.set(light, map)
    }

    if (!this.renderedLights.has(light)) {
      this.renderMap(batch, pipeline, map)

      if (
        this.areTintedShadowsEnabled &&
        tintPipeline &&
        (batch.shadowEntities?.some((entities) => this.hasTintedCasters(entities)) ??
          this.hasTintedCasters(batch.entities))
      ) {
        if (!tint) {
          tint = this.createMap(true)

          this.tintMaps.set(light, tint)
        }

        this.renderMap(batch, tintPipeline, tint)
      } else if (tint) {
        this.destroyMap(tint)
        this.tintMaps.delete(light)

        tint = undefined
      }

      this.renderedLights.add(light)
    }

    return tint?.color
      ? { shadowTexture: map.texture, shadowTintTexture: tint.color, shadowTintDepthTexture: tint.texture }
      : map.texture
  }

  destroy(): void {
    this.scope.destroy()
    this.maps.clear()
    this.tintMaps.clear()
    this.renderedLights.clear()
  }
}

require('ts-node').register({ compilerOptions: { module: 'CommonJS' } })

const { it } = require('node:test')
const assert = require('node:assert/strict')
const { Reflector } = require('@luz/core')
const { createRenderingSettings } = require('@luz/graphics')
const { TargetManager } = require('../../packages/graphics/rendering/target-manager.ts')
const { ReflectionRenderer } = require('../../packages/graphics/rendering/reflection-renderer.ts')
const { VolumetricLighting } = require('../../packages/graphics/rendering/volumetric-effect.ts')
const { createBackend } = require('../fixtures/renderer-backend.cjs')

it('allocates blendable and filterable HDR targets without optional 32-bit float extensions', () => {
  const backend = createBackend()
  const context = { backend, viewport: { width: 64, height: 48 }, renderingSettings: createRenderingSettings() }
  const targets = new TargetManager(context)
  const reflections = new ReflectionRenderer(context)
  const volumetric = new VolumetricLighting(context)

  try {
    for (const width of [64, 80]) {
      context.viewport.width = width

      targets.prepareRenderTargets()
      volumetric.prepareVolumetricTarget()

      const reflection = reflections.createReflectorResources(new Reflector())
      const transmission = reflections.createTransmissionLightingResources()
      const colorTextures = [
        targets.sceneTexture,
        targets.transmissionBackgroundTexture,
        reflection.texture,
        reflection.blurredTexture,
        reflection.volumetricTexture,
        transmission.texture,
        volumetric.volumetricLighting.texture
      ]

      for (const texture of colorTextures) {
        assert.equal(texture.precision, 16, 'HDR color can blend and filter without optional 32-bit extensions')
      }

      assert.equal(targets.depthTexture.precision, 24)
      assert.equal(reflection.volumetricDepthTexture.precision, 32)
      assert.equal(volumetric.volumetricLighting.depthTexture.precision, 32)
      reflections.destroyReflectorResources(reflection)
    }
  } finally {
    targets.destroy()
    reflections.destroy()
    volumetric.destroy()
  }

  assert.equal(backend.allocations.size, 0)
})

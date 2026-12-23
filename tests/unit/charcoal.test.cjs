require('ts-node').register({ compilerOptions: { module: 'CommonJS' } })

const { it } = require('node:test')
const assert = require('node:assert/strict')
const { Transform } = require('@luz/core')
const { Mesh, Model } = require('@luz/graphics')
const { createBackend } = require('../fixtures/renderer-backend.cjs')
const { CharcoalContours } = require('../../packages/graphics/rendering/charcoal-contours.ts')

function setup() {
  const backend = createBackend()
  const passes = []
  const compiler = { compile() {} }
  const renderer = {
    renderQueue(queue, _pipeline, context) {
      passes.push({ ...context, meshes: queue.batches[0].meshes })
    }
  }
  const contours = new CharcoalContours(backend, compiler, renderer, {})
  const transform = Transform.createOrigin()
  const mesh = new Mesh({
    vertices: [-0.08, -0.11, 0, 0, 0, 1, 0, 0, 0.08, -0.11, 0, 0, 0, 1, 1, 0, 0, 0.11, 0, 0, 0, 1, 0.5, 1],
    indices: [0, 1, 2]
  })
  const source = new Model({ meshes: { shape: mesh } })
  const material = {}
  const batch = { transform, model: { source, primitives: { shape: { material } } } }
  const camera = { projectionMatrix: transform.modelMatrix, viewMatrix: transform.modelMatrix }
  const target = { width: 320, height: 320 }
  const depth = {}
  const render = (batches = [batch]) => {
    passes.length = 0

    contours.beginFrame(camera, target, depth, batches)
    contours.render(1.25)
  }

  return { backend, contours, source, batch, material, depth, target, render, passes }
}

it('skips disabled contours, shares a cropped depth tile, and releases it when the subject disappears', () => {
  const { backend, contours, source, batch, material, depth, target, render, passes } = setup()

  render()
  assert.equal(passes.length, 0)
  assert.equal(backend.allocations.size, 0)

  material.stylization = { type: 'charcoal', contourWidth: 0, contourIrregularity: 0.6, smudgeStrength: 0.1 }

  render()
  assert.equal(passes.length, 0)
  assert.equal(backend.allocations.size, 0)

  material.stylization.contourWidth = 1.5

  render([batch, { ...batch, transform: Transform.createOrigin() }])
  assert.equal(passes.length, 4)
  assert.equal(backend.allocations.size, 2)
  assert.deepEqual(passes[0].meshes, ['shape'])
  assert.equal(passes[0].target.width, 64)
  assert.equal(passes[0].uniforms.sceneDepth, depth)
  assert.equal(passes[1].target, target)
  assert.ok(passes[1].scissor.width < target.width)
  assert.equal(passes[1].uniforms.smudgeStrength, 0.1)
  assert.equal(passes[1].uniforms.sceneDepth, depth)
  assert.equal(passes[1].uniforms.contourDetail, 0)
  assert.equal(passes[1].uniforms.silhouetteDepth, passes[3].uniforms.silhouetteDepth)

  const mask = passes[0].target.frameBuffer

  render()
  assert.equal(passes[0].target.frameBuffer, mask)

  target.width = 1500
  target.height = 1500

  render()
  assert.equal(passes[0].target.width, 256)
  assert.equal(backend.allocations.has(mask), false)
  assert.equal(backend.allocations.size, 2)

  source.isVisible = false

  render()
  assert.equal(passes.length, 0)
  assert.equal(backend.allocations.size, 0)
  contours.destroy()
})
it('shares the contour tile for glow and sparkles and skips both when the outline is disabled', () => {
  const { contours, material, render, passes, backend } = setup()
  const style = { type: 'charcoal', contourWidth: 1, contourIrregularity: 0.6, smudgeStrength: 0 }

  material.stylization = style

  render()

  const outline = passes[1]

  assert.equal(outline.uniforms.haloRadius, 0)
  assert.equal(outline.uniforms.glowStrength, 0)
  assert.equal(outline.uniforms.sparkleStrength, 0)

  for (const [glowStrength, sparkleStrength] of [
    [0.4, 0],
    [0, 0.7],
    [0.4, 0.7]
  ]) {
    material.stylization = { ...style, glowStrength, sparkleStrength }

    render()
    assert.equal(passes.length, 2)
    assert.equal(passes[1].uniforms.silhouetteDepth, outline.uniforms.silhouetteDepth)
    assert.equal(passes[1].uniforms.glowStrength, glowStrength)
    assert.equal(passes[1].uniforms.sparkleStrength, sparkleStrength)
    assert.equal(passes[1].uniforms.elapsedTime, 1.25)
    assert.ok(passes[1].uniforms.haloRadius > 0)
    assert.ok(passes[1].scissor.width > outline.scissor.width)
  }

  material.stylization.contourWidth = 0

  render()
  assert.equal(passes.length, 0)
  assert.equal(backend.allocations.size, 0)
  contours.destroy()
})
it('keeps a readable smudge on small silhouettes without losing the edge at higher resolutions', () => {
  const { contours, material, target, render, passes } = setup()

  material.stylization = { type: 'charcoal', contourWidth: 1.6, contourIrregularity: 0.8, smudgeStrength: 0.82 }

  let previousReach = 0

  for (const size of [24, 36, 72, 144, 288, 576]) {
    target.width = target.height = Math.round(size / 0.11)

    render()

    const { smudgeOffset, contourWidth } = passes[1].uniforms

    assert.ok(contourWidth >= 1)
    assert.ok(smudgeOffset > previousReach && smudgeOffset < size / 3)
    assert.ok(smudgeOffset > 4)
    assert.ok(passes[1].scissor.width > size * (0.08 / 0.11) + 2 * smudgeOffset)

    previousReach = smudgeOffset
  }

  contours.destroy()
})
it('anchors dust to the model when the crop changes and reverses the stroke as the model turns', () => {
  const { contours, batch, material, target, render, passes } = setup()
  const transform = Transform.createOrigin()

  target.width = 2000
  target.height = 2000
  material.stylization = { type: 'charcoal', contourWidth: 1.5, contourIrregularity: 0.8, smudgeStrength: 0.82 }
  transform.translation.x = -0.96

  transform.updateTransform()
  render([{ ...batch, transform }])

  const { strokeOrigin, smudgeOffset } = passes[1].uniforms

  assert.equal(passes[1].scissor.x, 0)
  assert.ok(Math.abs(strokeOrigin.x - 40) < 0.001)
  assert.ok(smudgeOffset > 0)

  transform.scale.x = -1

  transform.updateTransform()
  render([{ ...batch, transform }])
  assert.deepEqual(passes[1].uniforms.strokeOrigin, strokeOrigin)
  assert.equal(passes[1].uniforms.smudgeOffset, -smudgeOffset)

  material.stylization.smudgeStrength = 0

  render([{ ...batch, transform }])
  assert.equal(Math.abs(passes[1].uniforms.smudgeOffset), 0)
  contours.destroy()
})
it('cleans up partially created contour targets and can draw again after an attachment error', () => {
  const { backend, contours, material, render, passes } = setup()
  const attach = backend.buffers.attach

  material.stylization = { type: 'charcoal', contourWidth: 2, contourIrregularity: 0.4, smudgeStrength: 0 }
  backend.buffers.attach = () => {
    throw new Error('attachment failed')
  }

  assert.throws(() => render(), /attachment failed/)
  assert.equal(backend.allocations.size, 0)

  backend.buffers.attach = attach

  render()
  assert.equal(passes.length, 2)
  contours.destroy()
  assert.equal(backend.allocations.size, 0)
})

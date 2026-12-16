require('ts-node').register({ compilerOptions: { module: 'CommonJS' } })

const { it } = require('node:test')
const assert = require('node:assert/strict')
const { Model, Mesh, WebGL2RenderBackend } = require('@luz/graphics')

it('binds emission on each draw even when the same material stays cached', () => {
  const draws = []
  const backend = Object.assign(Object.create(WebGL2RenderBackend.prototype), {
    setFrontFace() {},
    uniformProperties: { model: [] },
    uniformCache: {},
    lastMaterialByProgram: new WeakMap(),
    programs: {
      update(_program, { uniforms }) {
        if (uniforms.materialEmissionMultiplier !== undefined) {
          draws.push({ ...uniforms })
        }
      }
    },
    primitives: { render() {} },
    statistics: { renderedPrimitiveCount: 0 }
  })
  const program = {
    uniforms: {
      materialOverrideWeight: {},
      materialEmissionMultiplier: {},
      materialBaseColorOverride: {},
      materialEmissionColorOverride: {},
      materialRoughnessOverride: {},
      materialMetallicOverride: {}
    }
  }
  const meshes = { border: new Mesh({ material: 'Rim' }) }
  const primitives = { border: { material: { uniforms: {} } } }
  const firstModel = new Model({ meshes })
  const secondModel = new Model({ meshes })

  const black = new Float32Array(3)
  const authored = new Float32Array([-1, -1, -1])

  firstModel.materialOverrides.set('Rim', {
    blendWeight: 0.5,
    emissionMultiplier: 4,
    baseColor: black,
    emissionColor: black,
    roughness: 0,
    metallic: 1
  })
  backend.render({ source: firstModel, primitives }, program)
  backend.render({ source: secondModel, primitives }, program)
  firstModel.materialOverrides.set('Rim', { emissionMultiplier: 0 })
  backend.render({ source: firstModel, primitives }, program)
  assert.deepEqual(
    draws.map((draw) => draw.materialOverrideWeight),
    [0.5, 1, 1]
  )
  assert.deepEqual(
    draws.map((draw) => draw.materialEmissionMultiplier),
    [4, 1, 0]
  )
  assert.deepEqual(
    draws.map((draw) => draw.materialBaseColorOverride),
    [black, authored, authored]
  )
  assert.deepEqual(
    draws.map((draw) => draw.materialEmissionColorOverride),
    [black, authored, authored]
  )
  assert.deepEqual(
    draws.map((draw) => draw.materialMetallicOverride),
    [1, -1, -1]
  )
  assert.deepEqual(
    draws.map((draw) => draw.materialRoughnessOverride),
    [0, -1, -1]
  )
})

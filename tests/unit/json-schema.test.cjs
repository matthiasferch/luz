require('ts-node').register({ compilerOptions: { module: 'CommonJS' } })

const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const Ajv = require('ajv')
const { Scene } = require('@luz/scene')
const { RenderPipeline, Material, createDefaultMaterialGraph } = require('@luz/graphics')
const { Body, Biped, Sphere, Cuboid, Ellipsoid, Cylinder, Plane, Ray, Polygon } = require('@luz/physics')
const { Camera, Entity } = require('@luz/core')
const { Vector3 } = require('@luz/math')
const { materialNodeLayouts } = require('@luz/formats')

const workspace = path.resolve(__dirname, '../..')
const schemaDirectory = path.join(workspace, 'packages/formats/schemas')
const assetDirectories = ['rendering', 'debug'].map((directory) =>
  path.join(workspace, 'packages/graphics', directory, 'pipelines')
)

const findJsonFiles = (directory) =>
  fs
    .readdirSync(directory, { withFileTypes: true })
    .flatMap((entry) =>
      entry.isDirectory()
        ? findJsonFiles(path.join(directory, entry.name))
        : entry.name.endsWith('.json')
          ? [path.join(directory, entry.name)]
          : []
    )

const findKeyword = (value, keyword, location = '#') => {
  if (!value || typeof value !== 'object') {
    return []
  }

  return Object.entries(value).flatMap(([key, child]) => [
    ...(key === keyword ? [`${location}/${key}`] : []),
    ...findKeyword(child, keyword, `${location}/${key}`)
  ])
}

describe('JSON schemas', () => {
  const schemaFiles = findJsonFiles(schemaDirectory)
  const schemas = schemaFiles.map((file) => ({ file, schema: JSON.parse(fs.readFileSync(file, 'utf8')) }))
  const ajv = new Ajv({ allErrors: true, jsonPointers: true, schemaId: 'auto' })

  for (const { file, schema } of schemas) {
    ajv.addSchema(schema, path.basename(file))
  }

  it('compiles every Draft 7 schema without newer-draft keywords', () => {
    for (const { file, schema } of schemas) {
      assert.equal(schema.$schema, 'http://json-schema.org/draft-07/schema#', path.basename(file))
      assert.deepEqual(findKeyword(schema, '$defs'), [], `${path.basename(file)} uses the post-Draft-7 $defs keyword`)
      assert.ok(ajv.getSchema(path.basename(file)), `could not compile ${path.basename(file)}`)
    }
  })
  it('round-trips opaque charcoal settings and rejects invalid overrides', async () => {
    const validate = ajv.getSchema('material.schema.json')
    const graph = createDefaultMaterialGraph()
    const stylization = {
      type: 'charcoal',
      grainStrength: 0.35,
      hatchingStrength: 0.65,
      hatchingAngle: -45,
      contourWidth: 1.5,
      contourIrregularity: 0.6,
      smudgeStrength: 0.1
    }

    for (const document of [
      { graph },
      { graph, stylization },
      { graph, stylization: { ...stylization, glowStrength: 0.28 } },
      { graph, stylization: { ...stylization, sparkleStrength: 0.44 } },
      { graph, stylization: { ...stylization, glowStrength: 0, sparkleStrength: 1 } }
    ]) {
      assert.ok(validate(document), ajv.errorsText(validate.errors))

      const material = await Material.deserialize(document)

      assert.deepEqual(material.serialize().stylization, document.stylization)
      assert.equal(validate(material.serialize()), true, ajv.errorsText(validate.errors))
    }

    for (const change of [
      { alphaMode: 'blend' },
      { blendMode: 'transmissive' },
      ...[
        { type: 'paint' },
        { grainStrength: -0.1 },
        { hatchingAngle: 181 },
        { contourWidth: 7 },
        { glowStrength: -0.1 },
        { sparkleStrength: 1.1 },
        { glowStrength: null },
        { excess: 0 }
      ].map((values) => ({ stylization: { ...stylization, ...values } })),
      { stylization: { type: 'charcoal' } }
    ]) {
      const document = { graph, stylization, ...change }

      assert.equal(validate(document), false)

      await assert.rejects(Material.deserialize(document))
    }
  })
  it('round-trips viewport backgrounds and rejects invalid sky settings', async () => {
    const validate = ajv.getSchema('scene.schema.json')
    const environment = {
      sky: 'sky.webp',
      radiance: 'r.ktx',
      irradiance: 'i.ktx',
      projection: 'viewport',
      intensity: 0,
      rotation: 0
    }

    for (const fit of ['cover', 'contain', 'stretch']) {
      const document = { entities: {}, environment: { ...environment, fit } }

      assert.ok(validate(document), ajv.errorsText(validate.errors))

      const scene = await Scene.deserialize(document)

      assert.deepEqual(scene.serialize().environment, document.environment)
    }

    for (const invalid of [{ projection: 'screen' }, { fit: 'tile' }, { intensity: -1 }, { intensity: null }]) {
      const document = { entities: {}, environment: { ...environment, ...invalid } }

      assert.equal(validate(document), false)

      await assert.rejects(Scene.deserialize(document), /environment/i)
    }
  })
  it('round-trips independent atmosphere layers and rejects invalid settings', async () => {
    const validate = ajv.getSchema('scene.schema.json')
    const color = [0.1, 0.2, 0.3]
    const aurora = { color, secondaryColor: color, elevation: -18, rotation: 30, speed: -1, intensity: 2 }
    const stardust = { color, density: 0.2, speed: 0 }
    const heightFog = { color, height: -4, depth: 8, opacity: 0.85, backgroundDistance: 20 }

    const viewportAnchor = { translation: [-1, 2, 0], rotation: [0, 0, 0, 1] }

    for (const atmosphere of [
      { aurora },
      { stardust },
      { heightFog },
      { viewportAnchor },
      { viewportAnchor, aurora, stardust, heightFog }
    ]) {
      const document = { entities: {}, atmosphere }

      assert.ok(validate(document), ajv.errorsText(validate.errors))

      const scene = await Scene.deserialize(document)

      assert.deepEqual(scene.atmosphere, atmosphere)
      assert.deepEqual(scene.serialize().atmosphere, atmosphere)
    }

    for (const atmosphere of [
      { viewportAnchor: { ...viewportAnchor, translation: [1, 2] } },
      { viewportAnchor: { ...viewportAnchor, rotation: [0, 0, 0, 0] } },
      { viewportAnchor: { ...viewportAnchor, scale: [1, 1, 1] } },
      { aurora: { ...aurora, elevation: -91 } },
      { stardust: { ...stardust, color: [2, 1, 1] } },
      { stardust: { ...stardust, density: 1.01 } },
      { heightFog: { ...heightFog, depth: 0 } },
      { heightFog: { ...heightFog, backgroundDistance: -1 } },
      { heightFog: { ...heightFog, unknown: true } },
      { unknown: { color } }
    ]) {
      const document = { entities: {}, atmosphere }

      assert.equal(validate(document), false)

      await assert.rejects(Scene.deserialize(document), /atmosphere/i)
    }
  })
  it('defaults to direct rigid body interaction and preserves the scene setting across reloads', async () => {
    const validate = ajv.getSchema('scene.schema.json')

    assert.equal((await Scene.deserialize({ entities: {} })).isRigidBodyInteractionEnabled, true)

    for (const isRigidBodyInteractionEnabled of [true, false]) {
      const document = { entities: {}, isRigidBodyInteractionEnabled }

      assert.ok(validate(document))

      const scene = await Scene.deserialize(document)

      scene.resetSimulation()
      assert.equal(scene.serialize().isRigidBodyInteractionEnabled, isRigidBodyInteractionEnabled)
    }

    for (const invalidValue of [null, 1, 'false']) {
      const document = { entities: {}, isRigidBodyInteractionEnabled: invalidValue }

      assert.equal(validate(document), false)

      await assert.rejects(Scene.deserialize(document), /isRigidBodyInteractionEnabled/)
    }
  })
  it('round-trips scoped signals and validates scene sets', async () => {
    const validate = ajv.getSchema('scene.schema.json')
    const document = {
      entities: {
        Check: {
          components: {
            body: { type: 'body', motionType: 'static', volume: { type: 'sphere', radius: 0.2 } },
            condition: {
              type: 'mechanism',
              schemaVersion: 4,
              settings: {
                type: 'sensor',
                subtype: 'presence',
                shape: { type: 'box', extents: [1, 1, 1] },
                offset: [0, 0, 0],
                acceptedPaths: ['Check'],
                test: 'overlap',
                minimumCount: 1,
                isReleaseRequired: false,
                isSupportRequired: false,
                activationDelay: 0,
                releaseDelay: 0
              }
            }
          }
        }
      },
      signals: { opened: { entityPath: 'Check', mechanic: 'condition', output: 'active' } },
      sets: { room: { name: 'Room', entities: {} } },
      initialSet: 'room'
    }

    assert.ok(validate(document), JSON.stringify(validate.errors))

    const scene = await Scene.deserialize(document)
    const restored = await Scene.deserialize(scene.serialize())

    assert.equal(restored.activeSet, 'room')
    assert.deepEqual(restored.serialize().signals, document.signals)

    const legacyReference = { entityPath: 'Check', component: 'condition', output: 'active' }
    const invalidScene = { ...document, signals: { opened: legacyReference } }

    assert.equal(validate(invalidScene), false)

    await assert.rejects(Scene.deserialize(invalidScene), /mechanic/)
    scene.stepSimulation()
    scene.resetSimulation()
    assert.deepEqual(restored.serialize().sets, document.sets)
    assert.equal(validate({ ...document, guidance: {} }), false)
    assert.equal(validate({ ...document, completionSignal: 'opened' }), false)
    assert.equal(validate({ ...document, initialSet: '' }), false)

    await assert.rejects(Scene.deserialize({ ...document, initialSet: 'missing' }), /initialSet/)
  })
  it('validates signal-based mechanisms and rejects the previous contract', async () => {
    const validate = ajv.getSchema('scene.schema.json')
    const reference = { entityPath: 'Detector', mechanic: 'sensor', output: 'active' }
    const document = {
      entities: {
        Ball: {
          components: { body: { type: 'body', motionType: 'dynamic', volume: { type: 'sphere', radius: 0.2 } } }
        },
        Detector: {
          components: {
            sensor: {
              type: 'mechanism',
              schemaVersion: 4,
              settings: {
                type: 'sensor',
                subtype: 'presence',
                shape: { type: 'box', extents: [1, 1, 1] },
                offset: [0, 0, 0],
                acceptedPaths: ['Ball'],
                test: 'overlap',
                minimumCount: 1,
                isReleaseRequired: false,
                isSupportRequired: false,
                activationDelay: 0,
                releaseDelay: 0
              }
            },
            condition: {
              type: 'mechanism',
              schemaVersion: 4,
              settings: {
                type: 'condition',
                subtype: 'signal',
                operation: 'not',
                inputs: [reference],
                isLatched: false,
                activationDelay: 0,
                releaseDelay: 0
              }
            }
          }
        }
      },
      signals: { occupied: reference }
    }

    assert.ok(validate(document), ajv.errorsText(validate.errors))

    const scene = await Scene.deserialize(document)
    const serialized = JSON.parse(JSON.stringify(scene.serialize()))

    assert.ok(validate(serialized), ajv.errorsText(validate.errors))
    assert.deepEqual(serialized.signals, document.signals)
    assert.deepEqual((await Scene.deserialize(serialized)).serialize(), serialized)

    for (const mutate of [
      (copy) => {
        copy.entities.Detector.components.sensor.schemaVersion = 1
      },
      (copy) => {
        copy.entities.Detector.components.sensor.schemaVersion = 2
      },
      (copy) => {
        copy.entities.Detector.components.sensor.schemaVersion = 3
      },
      (copy) => {
        copy.entities.Detector.components.condition.settings.type = 'logic'
      },
      (copy) => {
        delete copy.entities.Detector.components.sensor.settings.subtype
      },
      (copy) => {
        copy.entities.Detector.components.sensor.settings.subtype = 'surface'
      },
      (copy) => {
        copy.entities.Detector.components.sensor.settings.type = 'plate'
      },
      (copy) => {
        copy.entities.Detector.components.sensor.settings.regionPath = 'OldRegion'
      },
      (copy) => {
        copy.entities.Detector.components.sensor.settings.minimumCount = 1.5
      },
      (copy) => {
        copy.entities.Detector.components.condition.settings.inputs.push(reference)
      },
      (copy) => {
        copy.signals.occupied.output = 'missing'
      }
    ]) {
      const copy = JSON.parse(JSON.stringify(document))

      mutate(copy)
      assert.equal(validate(copy), false)

      await assert.rejects(Scene.deserialize(copy))
    }
  })
  it('round-trips optional crossing guides and requires the matching occluder', async () => {
    const validate = ajv.getSchema('mechanism.schema.json')
    const { Mechanism } = require('@luz/mechanics')

    const crossing = {
      type: 'crossing',
      subtype: 'perspective',
      fromPath: 'A',
      toPath: 'B',
      approachClearance: 1,
      departureClearance: 0.25,
      snapAngle: 12
    }
    const revealSurface = [
      [0, 0, 0],
      [1, 0, 0],
      [1, 0, 1],
      [0, 0, 1]
    ]
    const occluderPath = 'Support'

    for (const settings of [crossing, { ...crossing, revealSurface, occluderPath }]) {
      const document = { type: 'mechanism', schemaVersion: 4, settings }

      assert.ok(validate(document), ajv.errorsText(validate.errors))
      assert.deepEqual((await Mechanism.deserialize(document)).serialize(), document)
    }

    for (const fields of [
      { approachClearance: -1 },
      { departureClearance: -1 },
      { approachClearance: undefined },
      { departureClearance: undefined },
      { clearance: 1 },
      { revealSurface },
      { occluderPath },
      { revealSurface: revealSurface.slice(1), occluderPath }
    ]) {
      const document = { type: 'mechanism', schemaVersion: 4, settings: { ...crossing, ...fields } }

      assert.equal(validate(document), false)

      await assert.rejects(Mechanism.deserialize(document))
    }
  })
  it('validates clips and terminal audio actuators', () => {
    const sound = ajv.getSchema('sound.schema.json')
    const mechanism = ajv.getSchema('mechanism.schema.json')
    const settings = {
      type: 'actuator',
      subtype: 'audio',
      sound: 'motor',
      source: { entityPath: 'Lift', mechanic: 'motion', output: 'transition' },
      playback: 'whileActive',
      activationDuration: 0.1,
      easing: 'easeIn'
    }
    const valid = (overrides) =>
      mechanism({ type: 'mechanism', schemaVersion: 4, settings: { ...settings, ...overrides } })

    assert.ok(sound({ type: 'sound', clip: '../sounds/motor.mp3', pitch: 1, volume: 0, range: 10, isSpatial: true }))

    for (const overrides of [{ clip: 'unknown.ogg' }, { pitch: 0 }, { volume: -1 }, { range: 0 }, { loop: true }]) {
      assert.equal(sound({ type: 'sound', clip: 'clip.wav', ...overrides }), false)
    }

    assert.ok(valid({}), ajv.errorsText(mechanism.errors))

    for (const overrides of [
      { playback: 'always' },
      { sound: '' },
      { source: { ...settings.source, output: 'paused' } },
      { activationDuration: -1 },
      { activeColor: [0, 0, 0] }
    ]) {
      assert.equal(valid(overrides), false)
    }
  })
  it('keeps tap, ray, optic and receiver validation in sync', async () => {
    const validate = ajv.getSchema('mechanism.schema.json')
    const { Mechanism } = require('@luz/mechanics')

    const offset = [0, 0, 0]
    const direction = [1, 0, 0]
    const ray = { type: 'emitter', subtype: 'ray', offset, direction, range: 5, segmentPaths: ['A'] }
    const mirror = { type: 'optic', subtype: 'mirror', offset, normal: direction, radius: 0.5 }
    const splitter = {
      type: 'optic',
      subtype: 'splitter',
      offset,
      firstDirection: direction,
      secondDirection: [0, 0, 1],
      radius: 0.5
    }
    const receiver = { ...mirror, type: 'sensor', subtype: 'receiver' }
    const tap = { type: 'interaction', subtype: 'tap' }

    const junction = { ...splitter, thirdDirection: [0, 0, -1], acceptanceAngle: 6 }

    for (const settings of [ray, mirror, splitter, junction, receiver, tap]) {
      const document = { type: 'mechanism', schemaVersion: 4, settings }

      assert.ok(validate(document), ajv.errorsText(validate.errors))
      assert.deepEqual((await Mechanism.deserialize(document)).serialize(), document)
    }

    for (const settings of [
      { ...ray, direction: offset },
      { ...ray, range: 0 },
      { ...ray, segmentPaths: ['A', 'A'] },
      { ...ray, segmentPaths: [] },
      { ...mirror, normal: offset },
      { ...splitter, firstDirection: offset },
      { ...splitter, acceptanceAngle: 6 },
      { ...junction, thirdDirection: offset },
      { ...junction, acceptanceAngle: 0 },
      { ...junction, acceptanceAngle: 91 },
      { ...receiver, radius: 0 },
      { ...tap, snapStep: 1 }
    ]) {
      const document = { type: 'mechanism', schemaVersion: 4, settings }

      assert.equal(validate(document), false)

      await assert.rejects(Mechanism.deserialize(document))
    }
  })
  it('validates optional drag controls in the schema and runtime', async () => {
    const validate = ajv.getSchema('mechanism.schema.json')
    const { Mechanism } = require('@luz/mechanics')

    const settings = {
      type: 'interaction',
      subtype: 'drag',
      mode: 'surface',
      surfacePath: 'Floor',
      liftOffset: 0.2,
      liftDuration: 0.4,
      settleDuration: 0.6,
      touchRadius: 44,
      movementAxes: 'z',
      snapStep: 0.25
    }
    const document = { type: 'mechanism', schemaVersion: 4, settings }

    assert.ok(validate(document), ajv.errorsText(validate.errors))
    assert.deepEqual((await Mechanism.deserialize(document)).serialize(), document)

    for (const field of ['liftOffset', 'liftDuration', 'settleDuration', 'touchRadius', 'snapStep']) {
      for (const value of [-1, '2', null, Infinity, NaN]) {
        const invalid = { ...document, settings: { ...settings, [field]: value } }

        if (typeof value !== 'number' || Number.isFinite(value)) {
          assert.equal(validate(invalid), false)
        }

        await assert.rejects(Mechanism.deserialize(invalid))
      }
    }

    const instant = { ...document, settings: { ...settings, liftDuration: 0, settleDuration: 0 } }

    assert.ok(validate(instant), ajv.errorsText(validate.errors))
    assert.deepEqual((await Mechanism.deserialize(instant)).serialize(), instant)

    for (const movementAxes of ['y', 'xy', '', null]) {
      const invalid = { ...document, settings: { ...settings, movementAxes } }

      assert.equal(validate(invalid), false)

      await assert.rejects(Mechanism.deserialize(invalid))
    }
  })
  it('validates plain text message actuators without transition settings', async () => {
    const validate = ajv.getSchema('mechanism.schema.json')
    const { Mechanism } = require('@luz/mechanics')

    const source = { entityPath: 'Exit', mechanic: 'signal', output: 'active' }
    const settings = { type: 'actuator', subtype: 'message', source, text: 'Complete' }

    for (const overrides of [{}, { title: 'Result' }, { source: 'sceneStart' }]) {
      const document = { type: 'mechanism', schemaVersion: 4, settings: { ...settings, ...overrides } }

      assert.ok(validate(document), ajv.errorsText(validate.errors))
      assert.deepEqual((await Mechanism.deserialize(document)).serialize(), document)
    }

    for (const overrides of [
      { text: ' ' },
      { text: 42 },
      { source: 'unknown' },
      { source: null },
      { title: ' ' },
      { activationDuration: 1 },
      { easing: 'linear' }
    ]) {
      const document = { type: 'mechanism', schemaVersion: 4, settings: { ...settings, ...overrides } }

      assert.equal(validate(document), false)

      await assert.rejects(Mechanism.deserialize(document))
    }
  })
  it('validates category/subtype pairs and round-trips every mechanic variant', async () => {
    const validate = ajv.getSchema('mechanism.schema.json')
    const { Mechanism } = require('@luz/mechanics')

    const source = { entityPath: 'Detector', mechanic: 'sensor', output: 'active' }
    const variants = [
      { type: 'support', subtype: 'surface', halfSize: [1, 1], height: 0 },
      { type: 'support', subtype: 'surface', halfSize: [1, 1], offset: [-1, 2], height: 0 },
      { type: 'interaction', subtype: 'drag', mode: 'surface', surfacePath: 'Floor' },
      {
        type: 'sensor',
        subtype: 'presence',
        shape: { type: 'box', extents: [1, 1, 1] },
        offset: [0, 0, 0],
        acceptedPaths: ['Cell'],
        test: 'center',
        minimumCount: 1,
        isReleaseRequired: false,
        isSupportRequired: false,
        activationDelay: 0,
        releaseDelay: 0
      },
      {
        type: 'condition',
        subtype: 'signal',
        operation: 'all',
        inputs: [source],
        isLatched: false,
        activationDelay: 0,
        releaseDelay: 0
      },
      { type: 'actuator', subtype: 'transform', source, offset: [0, 1, 0] },
      {
        type: 'actuator',
        subtype: 'transform',
        source,
        offset: [0, 1, 0],
        yawOffset: -90,
        isYawIncremental: true,
        activationDuration: 0
      },
      { type: 'actuator', subtype: 'transform', source, offset: [0, 1, 0], activationDuration: 2, easing: 'easeInOut' },
      { type: 'actuator', subtype: 'light', source, activeIntensity: 2, activationDuration: 0.25, easing: 'easeIn' },
      {
        type: 'actuator',
        subtype: 'light',
        source,
        activeColor: [1, 0, 0],
        activeRange: 4,
        activeConeAngle: 50,
        activeConeFalloff: 0
      },
      { type: 'actuator', subtype: 'material', source, material: 'Rim', activeEmissionMultiplier: 3 },
      {
        type: 'actuator',
        subtype: 'material',
        source,
        material: 'Rim',
        activationDuration: 1,
        emissionSweep: { color: [0.5, 1, 1], width: 0.02, intensity: 3, center: 0 }
      },
      {
        type: 'actuator',
        subtype: 'material',
        source,
        material: 'Rim',
        activeMetallic: 0,
        activationDuration: 0.5,
        easing: 'easeOut'
      },
      {
        type: 'actuator',
        subtype: 'material',
        source,
        material: 'Rim',
        activeEmissionMultiplier: 4,
        activeBaseColor: [1, 0.5, 0],
        activeEmissionColor: [0, 0, 0],
        activeRoughness: 0,
        activeMetallic: 1
      }
    ]

    for (const settings of variants) {
      const document = { type: 'mechanism', schemaVersion: 4, settings }

      assert.ok(validate(document), ajv.errorsText(validate.errors))
      assert.deepEqual((await Mechanism.deserialize(document)).serialize(), document)

      for (const invalidSettings of [
        { ...settings, activationDuration: -1 },
        { ...settings, easing: 'unknown' },
        { ...settings, speed: 1 },
        ...(settings.subtype === 'light'
          ? [
              { ...settings, activeColor: [0, 0, 1.1] },
              { ...settings, inactiveIntensity: 0 },
              { ...settings, inactiveRange: 5 },
              { ...settings, activeRange: 0 },
              { ...settings, activeConeAngle: 180 },
              { ...settings, activeConeAngle: 0 },
              { ...settings, activeConeFalloff: -1 },
              { ...settings, activeConeFalloff: 180 },
              { ...settings, activeIntensity: -1 }
            ]
          : []),
        ...(settings.subtype === 'material'
          ? [
              { ...settings, material: ' ' },
              {
                ...settings,
                activationDuration: 0,
                emissionSweep: { color: [1, 1, 1], width: 0.1, center: 0, intensity: 1 }
              },
              {
                ...settings,
                activationDuration: 1,
                emissionSweep: { color: [1, 1, 1], width: 0, center: 0, intensity: 1 }
              },
              { ...settings, activeEmissionMultiplier: -1 },
              { ...settings, inactiveEmissionMultiplier: 1 },
              { ...settings, inactiveBaseColor: [0, 0, 0] },
              { ...settings, activeBaseColor: [1, 0] },
              { ...settings, activeEmissionColor: [0, 1.1, 0] },
              { ...settings, activeBaseColor: [-1, 0, 1] },
              { ...settings, activeRoughness: 1.1 },
              { ...settings, activeMetallic: -1 }
            ]
          : []),
        ...(settings.type === 'support' ? [{ ...settings, offset: [1, 2, 3] }] : []),
        { ...settings, subtype: 'unknown' },
        { ...settings, type: settings.type === 'sensor' ? 'support' : 'sensor' },
        { ...settings, [settings.subtype === 'light' ? 'offset' : 'activeIntensity']: 1 }
      ]) {
        const invalidDocument = { ...document, settings: invalidSettings }

        assert.equal(validate(invalidDocument), false, JSON.stringify(invalidSettings))

        await assert.rejects(Mechanism.deserialize(invalidDocument))
      }
    }
  })
  it('accepts mesh boundingBox and rejects the previous bounds property', () => {
    const validate = ajv.getSchema('model.schema.json')
    const boundingBox = { minimum: [-1, -2, -3], maximum: [4, 5, 6] }
    const mesh = { topology: 'triangles', vertices: [], boundingBox }

    assert.equal(validate({ type: 'model', meshes: { shape: mesh } }), true, JSON.stringify(validate.errors))
    assert.equal(
      validate({ type: 'model', meshes: { shape: { topology: 'triangles', vertices: [], bounds: boundingBox } } }),
      false
    )
    assert.ok(validate.errors.some((error) => error.params.additionalProperty === 'bounds'))
  })
  it('validates and round-trips default and configured scene simulation settings', async () => {
    const validate = ajv.getSchema('scene.schema.json')
    const configuredScene = await Scene.deserialize({
      entities: {},
      linearDamping: 0.3,
      angularDamping: 0.4,
      fixedTimeStep: 1 / 120,
      maximumSubsteps: 8,
      synchronizationPolicy: 'retain'
    })

    assert.equal(configuredScene.synchronizationPolicy, 'retain')

    for (const scene of [new Scene(), configuredScene]) {
      const document = JSON.parse(JSON.stringify(scene.serialize()))

      assert.equal(document.synchronizationPolicy, scene.synchronizationPolicy)
      assert.equal('catchUpPolicy' in document, false)
      assert.ok(validate(document), ajv.errorsText(validate.errors))

      const restored = await Scene.deserialize(document)

      assert.deepEqual(restored.serialize(), document)
    }

    for (const settings of [
      { linearDamping: -1 },
      { angularDamping: -1 },
      { fixedTimeStep: 0 },
      { maximumSubsteps: 0 },
      { maximumSubsteps: 1.5 },
      { synchronizationPolicy: 'invalid' }
    ]) {
      const document = { entities: {}, ...settings }

      assert.equal(validate(document), false)

      await assert.rejects(Scene.deserialize(document), /damping|fixed-step/)
    }
  })
  it('validates complete pipeline serialization and rejects unsupported pipeline fields', async () => {
    const validate = ajv.getSchema('pipeline.schema.json')
    const pipeline = await RenderPipeline.deserialize({
      vertexShader: 'scene.vertex.glsl',
      fragmentShader: 'scene.fragment.glsl',
      colorMask: [true, false, true, false]
    })
    const document = JSON.parse(JSON.stringify(pipeline.serialize()))

    assert.ok(validate(document), ajv.errorsText(validate.errors))
    assert.deepEqual((await RenderPipeline.deserialize(document)).serialize(), document)

    for (const property of [
      'clearColor',
      'clearDepth',
      'clearStencil',
      'polygonOffset',
      'polygonOffsetFactor',
      'polygonOffsetUnits',
      'program'
    ]) {
      assert.equal(validate({ ...document, [property]: 1 }), false)
    }

    assert.equal(validate({ ...document, clearStencil: 1.5 }), false)
  })
  it('validates and round-trips free and orbit navigation on cameras', async () => {
    const validate = ajv.getSchema('camera.schema.json')
    const camera = { type: 'camera', fieldOfView: 50, clipPlanes: [0.1, 100] }
    const orbit = {
      mode: 'orbit',
      pivot: [2, 1, -4],
      minimumPitch: -75,
      maximumPitch: 10,
      minimumDistance: 2,
      maximumDistance: 20,
      panLimit: 0.6,
      verticalPanLimit: 0.2
    }

    assert.equal((await Camera.deserialize(camera)).navigation, undefined)

    for (const navigation of [{ mode: 'free' }, orbit]) {
      const document = (await Camera.deserialize({ ...camera, navigation })).serialize()

      assert.ok(validate(document), ajv.errorsText(validate.errors))
      assert.deepEqual(document.navigation, navigation)
    }

    for (const navigation of [
      null,
      { mode: 'unknown' },
      { mode: 'free', pivot: [0, 0, 0] },
      { mode: 'orbit' },
      { ...orbit, pivot: [1, 2] },
      { ...orbit, minimumPitch: -90 },
      { ...orbit, minimumDistance: 0 },
      { ...orbit, panLimit: 1.5 },
      { ...orbit, verticalPanLimit: -1 }
    ]) {
      assert.equal(validate({ ...camera, navigation }), false)

      await assert.rejects(Camera.deserialize({ ...camera, navigation }), /navigation/)
    }

    for (const change of [{ minimumPitch: 15 }, { maximumDistance: 1 }, { pivot: [0, Infinity, 0] }]) {
      await assert.rejects(Camera.deserialize({ ...camera, navigation: { ...orbit, ...change } }), /navigation/)
    }
  })
  it('accepts only the zoom bounds that match the camera projection', async () => {
    const validate = ajv.getSchema('camera.schema.json')
    const camera = { type: 'camera', fieldOfView: 50, clipPlanes: [0.1, 100], orthographicHeight: 10 }
    const common = {
      mode: 'orbit',
      pivot: [0, 0, 0],
      minimumPitch: -26,
      maximumPitch: -26,
      panLimit: 0,
      verticalPanLimit: 0
    }
    const distance = { minimumDistance: 3, maximumDistance: 12 }
    const scale = { minimumOrthographicScale: 10, maximumOrthographicScale: 10 }
    const navigation = { ...common, ...scale }

    for (const settings of [{ mode: 'free' }, navigation, { ...navigation, maximumOrthographicScale: 30 }]) {
      const document = (await Camera.deserialize({ ...camera, navigation: settings })).serialize()

      assert.ok(validate(document), ajv.errorsText(validate.errors))
      assert.deepEqual(document.navigation, settings)
    }

    for (const document of [
      { ...camera, orthographicHeight: 0, navigation },
      { ...camera, navigation: { ...common, ...distance } },
      { ...camera, navigation: { ...navigation, ...distance } },
      { ...camera, navigation: { ...navigation, minimumDistance: 5 } },
      { ...camera, navigation: { ...common, minimumOrthographicScale: 1 } },
      { ...camera, navigation: { ...navigation, minimumOrthographicScale: 0 } }
    ]) {
      assert.equal(validate(document), false)

      await assert.rejects(Camera.deserialize(document), /navigation/)
    }

    for (const maximumOrthographicScale of [9, Infinity, NaN]) {
      await assert.rejects(
        Camera.deserialize({ ...camera, navigation: { ...navigation, maximumOrthographicScale } }),
        /navigation/
      )
    }
  })
  it('validates and round-trips camera target paths without storing runtime references', async () => {
    const validate = ajv.getSchema('camera.schema.json')
    const definition = { type: 'camera', fieldOfView: 50, clipPlanes: [0.1, 100], trackTargetPath: '2/Body~1A/Aim~0' }
    const camera = await Camera.deserialize(definition)

    camera.trackingTarget = new Entity()

    const document = camera.serialize()

    assert.ok(validate(document), ajv.errorsText(validate.errors))
    assert.equal(document.trackTargetPath, definition.trackTargetPath)
    assert.equal(Object.hasOwn(document, 'trackingTarget'), false)
    assert.equal(Object.hasOwn(new Camera().serialize(), 'trackTargetPath'), false)

    for (const trackTargetPath of [null, 1, '', '../Body', '2/Bad~2Name', '1//Body']) {
      const invalidCamera = { ...definition, trackTargetPath }

      assert.equal(validate(invalidCamera), false)

      await assert.rejects(Camera.deserialize(invalidCamera), /trackTargetPath/)
    }
  })
  it('requires explicit body motion types and positive dynamic mass', () => {
    for (const type of ['body', 'biped']) {
      const validate = ajv.getSchema(`${type}.schema.json`)
      const body = { type, volume: { type: 'sphere' } }

      assert.equal(validate(body), false)
      assert.equal(validate({ ...body, motionType: 'auto', mass: 1 }), false)
      assert.equal(validate({ ...body, motionType: 'dynamic', mass: 0 }), false)
      assert.equal(validate({ ...body, motionType: 'dynamic', mass: 1 }), true)
      assert.equal(validate({ ...body, motionType: 'dynamic' }), true)

      for (const motionType of ['static', 'kinematic']) {
        assert.equal(validate({ ...body, motionType, mass: 0 }), true)
        assert.equal(validate({ ...body, motionType, mass: 1 }), true)
      }
    }
  })
  it('validates inherited body settings and collision filters in complete scene round-trips', async () => {
    const scene = new Scene()

    scene.colliders.ground = new Plane()
    scene.colliders.ray = new Ray()
    scene.colliders.polygon = new Polygon({
      vertices: [new Vector3([0, 0, 0]), new Vector3([1, 0, 0]), new Vector3([0, 0, 1])]
    })

    for (const BodyClass of [Body, Biped]) {
      for (const VolumeClass of [Sphere, Cuboid, Ellipsoid, Cylinder]) {
        const body = new BodyClass()
        const entity = new Entity()

        body.volume = new VolumeClass()
        body.volume.collisionGroup = 2
        body.volume.collisionMask = 4
        body.friction = 0.7
        body.restitution = 0.4
        body.isContinuousCollisionEnabled = true
        entity.components.body = body
        scene.entities[`${BodyClass.name}${VolumeClass.name}`] = entity
      }
    }

    const document = JSON.parse(JSON.stringify(scene.serialize()))
    const validate = ajv.getSchema('scene.schema.json')

    assert.ok(validate(document), ajv.errorsText(validate.errors))

    const reloadedScene = await Scene.deserialize(document)

    assert.deepEqual(reloadedScene.serialize(), document)
  })
  it('validates volume discriminators and the dimensions used by their runtime decoders', () => {
    const validate = ajv.getSchema('volume.schema.json')

    for (const definition of [
      {},
      { type: 'unknown' },
      { type: 'sphere', radius: 0 },
      { type: 'sphere', radius: [1, 1, 1] },
      { type: 'cuboid', extents: [1, 1] },
      { type: 'ellipsoid', radius: [1, -1, 1] },
      { type: 'cylinder', axisIndex: 3 }
    ]) {
      assert.equal(validate(definition), false)
    }
  })
  it('keeps material node schema inputs and properties aligned with the shared contract', () => {
    const schema = schemas.find(({ file }) => path.basename(file) === 'material.schema.json').schema
    const variants = schema.definitions.node.oneOf

    assert.equal(variants.length, Object.keys(materialNodeLayouts).length)

    for (const [type, layout] of Object.entries(materialNodeLayouts)) {
      const variant = variants.find((variant) => variant.properties.type.const === type)

      assert.ok(variant)
      assert.deepEqual(Object.keys(variant.properties.inputs.properties), [...layout.inputs])
      assert.deepEqual(Object.keys(variant.properties.properties.properties), Object.keys(layout.properties))
      assert.equal(variant.properties.inputs.additionalProperties, false)
      assert.equal(variant.properties.properties.additionalProperties, false)

      for (const [name, rule] of Object.entries(layout.properties)) {
        assert.deepEqual(
          variant.properties.properties.properties[name],
          Array.isArray(rule) ? { type: 'string', enum: rule } : { type: rule }
        )
      }
    }
  })
  it('requires explicit light types and positive directional shadow dimensions', () => {
    const validate = ajv.getSchema('light.schema.json')
    const light = { type: 'light', range: 6, intensity: 1, color: [1, 1, 1] }

    assert.equal(validate(light), false)
    assert.equal(validate({ ...light, lightType: 'area' }), false)
    assert.equal(validate({ ...light, lightType: 'spot', coneAngle: 90, coneFalloff: 10 }), true)
    assert.equal(validate({ ...light, lightType: 'spot' }), false)
    assert.equal(validate({ ...light, lightType: 'spot', coneAngle: 90 }), false)
    assert.equal(validate({ ...light, lightType: 'spot', coneFalloff: 10 }), false)
    assert.equal(validate({ ...light, lightType: 'point' }), true)
    assert.equal(validate({ ...light, lightType: 'directional', shadowSize: [20, 12] }), true)
    assert.equal(validate({ ...light, lightType: 'directional', shadowSize: [0, 12] }), false)
    assert.equal(validate({ ...light, lightType: 'directional', shadowSize: [20] }), false)

    for (const lightType of ['point', 'directional']) {
      assert.equal(validate({ ...light, lightType, coneAngle: 90 }), false)
      assert.equal(validate({ ...light, lightType, coneFalloff: 10 }), false)
    }
  })
  it('validates every catalogued scene, model and render pipeline', () => {
    for (const file of assetDirectories.flatMap(findJsonFiles)) {
      const document = JSON.parse(fs.readFileSync(file, 'utf8'))

      if (typeof document.$schema !== 'string') {
        continue
      }

      const referencedFile = path.resolve(path.dirname(file), document.$schema)
      const schemaFile =
        path.dirname(referencedFile) === schemaDirectory
          ? path.join(schemaDirectory, path.basename(referencedFile))
          : referencedFile

      assert.ok(fs.existsSync(schemaFile), `${path.relative(workspace, file)} references missing ${document.$schema}`)

      const validate = ajv.getSchema(path.basename(schemaFile))

      assert.ok(validate, `no validator found for ${path.basename(schemaFile)}`)
      assert.ok(
        validate(document),
        `${path.relative(workspace, file)}: ${ajv.errorsText(validate.errors, { separator: '\n' })}`
      )
    }
  })
})

require('ts-node').register({ compilerOptions: { module: 'CommonJS' } })

const { it } = require('node:test')
const assert = require('node:assert/strict')
const { Scene } = require('@luz/scene')
const { EntityLoader } = require('@luz/graphics')

function rooms() {
  return {
    entities: { Deck: {} },
    initialSet: 'a',
    sets: {
      a: { name: 'First', entities: { Box: { translation: [1, 0, 0] } } },
      b: { name: 'Second', entities: { Box: { translation: [2, 0, 0] } } }
    }
  }
}

it('loads only the selected set, resolves relative URLs, and creates fresh local entities on revisits', async () => {
  const data = rooms()

  data.sets.b.entities.Box = { entity: '../assets/box.entity.json' }

  const requests = []
  const loader = new EntityLoader(undefined, async (url) => {
    requests.push(url)

    return { translation: [4, 0, 0] }
  })
  const scene = await loader.loadSceneData(data, 'https://example.org/scenes/main.scene.json')
  const { Deck, Box } = scene.entities

  assert.deepEqual(requests, [])

  Box.translation.x = 8

  await scene.activateSet('b')
  assert.deepEqual(requests, ['https://example.org/assets/box.entity.json'])
  assert.equal(scene.entities.Box.translation.x, 4)
  assert.equal(scene.entities.Deck, Deck)
  assert.deepEqual(Object.keys(scene.serialize().entities), ['Deck'])
  assert.deepEqual(scene.serialize().sets, data.sets)

  const second = scene.entities.Box

  await scene.resetSet()
  assert.notEqual(scene.entities.Box, second)

  await scene.restart()
  assert.equal(scene.activeSet, 'a')
  assert.notEqual(scene.entities.Box, Box)
  assert.equal(scene.entities.Box.translation.x, 1)
})
it('replays shared scene start messages only after a successful game restart', async () => {
  const data = rooms()

  data.entities.Deck.components = {
    greeting: {
      type: 'mechanism',
      schemaVersion: 4,
      settings: { type: 'actuator', subtype: 'message', source: 'sceneStart', text: 'Welcome' }
    }
  }

  const scene = await Scene.deserialize(data)
  const messages = []

  scene.onMessage = ({ text }) => messages.push(text)

  scene.stepSimulation()

  await scene.resetSet()
  scene.stepSimulation()

  await scene.activateSet('b')
  scene.stepSimulation()

  scene.onPrepareSet = async () => {
    throw new Error('Missing stage')
  }

  await assert.rejects(scene.restart(), /Missing stage/)
  scene.stepSimulation()
  assert.deepEqual(messages, ['Welcome'])

  scene.onPrepareSet = undefined

  for (const count of [2, 3]) {
    await scene.restart()
    assert.equal(scene.activeSet, 'a')
    assert.equal(messages.length, count - 1)
    scene.stepSimulation()
    scene.stepSimulation()
    assert.equal(messages.length, count)
  }
})
it('keeps the current set and its resources on a failed or concurrent switch', async () => {
  const scene = await Scene.deserialize(rooms())
  const releases = []
  const changes = []
  const original = scene.entities.Box

  scene.onReleaseSet = (content) => releases.push(Object.keys(content.entities))

  const unsubscribe = scene.subscribeToSets(() => changes.push(scene.activeSet))

  scene.onPrepareSet = async () => {
    throw new Error('missing mesh')
  }

  await assert.rejects(scene.activateSet('b'), /missing mesh/)
  assert.equal(scene.entities.Box, original)
  assert.equal(scene.isChangingSet, false)
  assert.deepEqual(releases, [])
  assert.deepEqual(changes, [])

  scene.onPrepareSet = undefined

  const next = scene.activateSet('b')

  await assert.rejects(scene.activateSet('a'), /in progress/)

  await next
  assert.deepEqual(releases, [['Box']])
  unsubscribe()

  await scene.restart()
  assert.deepEqual(changes, ['b'])
})
it('rejects shared name collisions, invalid cameras and out-of-scope signals', async () => {
  const conflict = rooms()

  conflict.sets.b.entities.Deck = {}

  await assert.rejects(Scene.deserialize(conflict), /conflicts/)

  const invalid = rooms()

  invalid.sets.b.camera = 'Deck'

  const scene = await Scene.deserialize(invalid)

  await assert.rejects(scene.activateSet('b'), /Invalid set camera/)
  assert.equal(scene.activeSet, 'a')

  const data = rooms()

  data.signals = { oops: { entityPath: 'Box', mechanic: 'sensor', output: 'active' } }

  await assert.rejects(Scene.deserialize(data), /Missing active output/)
})

function withSwitch(transition) {
  const data = rooms()
  const source = { entityPath: 'Deck', mechanic: 'sensor', output: 'active' }

  data.entities.Deck.components = {
    body: { type: 'body', motionType: 'static', volume: { type: 'cuboid', extents: [0.2, 0.2, 0.2] } },
    sensor: {
      type: 'mechanism',
      schemaVersion: 4,
      settings: {
        type: 'sensor',
        subtype: 'presence',
        shape: { type: 'box', extents: [1, 1, 1] },
        offset: [0, 0, 0],
        acceptedPaths: ['Deck'],
        test: 'overlap',
        minimumCount: 1,
        isReleaseRequired: false,
        isSupportRequired: false,
        activationDelay: 0,
        releaseDelay: 0
      }
    },
    advance: {
      type: 'mechanism',
      schemaVersion: 4,
      settings: {
        type: 'actuator',
        subtype: 'set',
        source,
        target: 'b',
        transition,
        activationDuration: 2,
        easing: 'easeInOut'
      }
    }
  }
  data.signals = { ready: source }

  return data
}

it('fades once on a rising edge and preserves shared signal state and recording', async () => {
  const scene = await Scene.deserialize(withSwitch('fade'))

  scene.mechanics.setSignalRecording(true)
  scene.stepSimulation()
  assert.equal(scene.isChangingSet, true)
  scene.update(0.25)
  assert.equal(scene.setFade, 0.15625)
  scene.update(0.75)
  assert.equal(scene.setFade, 1)

  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(scene.activeSet, 'b')
  assert.equal(scene.mechanics.getSignal('ready'), true)
  assert.equal(scene.mechanics.inspectSignalHistory().isRecording, true)
  scene.update(1)
  assert.equal(scene.setFade, 0)
  scene.stepSimulation()
  assert.equal(scene.isChangingSet, false)
})
it('switches instantly without a fade and recovers if preparation fails', async () => {
  const scene = await Scene.deserialize(withSwitch('instant'))
  const failures = []

  scene.onPrepareSet = async () => {
    throw new Error('offline')
  }
  scene.onSetError = (error) => failures.push(error.message)

  scene.stepSimulation()

  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(failures, ['offline'])
  assert.equal(scene.isChangingSet, false)
  assert.equal(scene.activeSet, 'a')

  scene.onPrepareSet = undefined

  scene.resetSimulation()
  scene.stepSimulation()

  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(scene.activeSet, 'b')
  assert.equal(scene.setFade, 0)
})

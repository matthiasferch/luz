import { expect } from 'chai'
import { Camera } from '@luz/core'
import { Material, Model } from '@luz/graphics'
import { Mechanism } from '@luz/mechanics'
import { Scene } from '@luz/scene'
import { Matrix4, Quaternion, Vector3 } from '@luz/math'
import type { CrossingMechanic, InteractionMechanic, MechanismSettings, SignalReference, Tuple3 } from '@luz/formats'

type Walk = Extract<InteractionMechanic, { subtype: 'walk' }>

interface RouteOptions {
  walk?: Partial<Walk>
  lower?: Tuple3[]
  upper?: Tuple3[]
  crossing?: Partial<CrossingMechanic> | false
}

function createMechanic(settings: MechanismSettings) {
  return { type: 'mechanism' as const, schemaVersion: 4 as const, settings }
}

function createPath(points: Tuple3[]) {
  return { components: { route: createMechanic({ type: 'path', subtype: 'polyline', points }) } }
}

function createCrossing(fromPath: string, toPath: string, overrides: Partial<CrossingMechanic> = {}) {
  return {
    components: {
      link: createMechanic({
        type: 'crossing',
        subtype: 'perspective',
        fromPath,
        toPath,
        snapAngle: 10,
        approachClearance: 0,
        departureClearance: 0,
        ...overrides
      })
    }
  }
}

const createWalk = async (options: RouteOptions = {}) => {
  const settings: Walk = {
    type: 'interaction',
    subtype: 'walk',
    path: 'Lower',
    speed: 1,
    stepLength: 0.4,
    pickRadius: 0.25,
    markerPath: 'Marker',
    ...options.walk
  }
  const scene = await Scene.deserialize({
    entities: {
      Walker: { components: { walk: createMechanic(settings) } },
      Marker: {},
      Pillar: { components: { mesh: { type: 'model' } } },
      ...(options.crossing === false
        ? {}
        : {
            Bridge: createCrossing('Lower', 'Upper', options.crossing),
            Upper: createPath(
              options.upper ?? [
                [0, 0, -3],
                [2, 0, -3]
              ]
            )
          }),
      Lower: createPath(
        options.lower ?? [
          [-2, 0, 0],
          [0, 0, 0]
        ]
      )
    }
  })
  const camera = new Camera()

  camera.orthographicHeight = 6

  const setView = (yaw: number) => {
    Matrix4.createTransform(
      new Vector3(),
      Quaternion.setFromAxisAngle(Vector3.createUp(), yaw),
      Vector3.createOne(),
      camera.viewMatrix
    ).invert()
    scene.mechanics.updateCrossingView(camera)
  }

  const read = (output: SignalReference['output']) =>
    scene.mechanics.readSignal(
      output === 'aligned' || output === 'crossing'
        ? { entityPath: 'Bridge', mechanic: 'link', output }
        : { entityPath: 'Walker', mechanic: 'walk', output }
    )

  return { scene, camera, setView, read, actor: scene.entities.Walker, mechanics: scene.mechanics }
}

describe('Walk interaction', () => {
  it('uses the slope speed in either direction and carries time across landings', async () => {
    const { camera, mechanics, actor, setView } = await createWalk({
      crossing: false,
      walk: { speed: 2, slopeSpeed: 1 },
      lower: [
        [-2, 0, 0],
        [-1, 0, 0],
        [0.5, 2, 0],
        [2, 2, 0]
      ]
    })

    setView(0)
    expect(mechanics.walkTo(camera, 2 / 3, 2 / 3)).to.equal(true)
    mechanics.update(1)
    expect(actor.translation.x).to.be.closeTo(-0.7, 1e-6)
    expect(actor.translation.y).to.be.closeTo(0.4, 1e-6)
    mechanics.update(2.25)
    expect(actor.translation.xyz).to.deep.equal([1, 2, 0])
    mechanics.update(0.5)
    expect(actor.translation.xyz).to.deep.equal([2, 2, 0])
    expect(mechanics.walkTo(camera, -2 / 3, 0)).to.equal(true)
    mechanics.update(0.75)
    expect(actor.translation.xyz).to.deep.equal([0.5, 2, 0])
    mechanics.update(1.25)
    expect(actor.translation.xyz).to.deep.equal([-0.25, 1, 0])
    mechanics.update(1.75)
    expect(actor.translation.xyz).to.deep.equal([-2, 0, 0])
  })
  it('walks an ordinary path in either projection without crossing controls', async () => {
    const { camera, mechanics, actor, read, setView } = await createWalk({
      crossing: false,
      lower: [
        [-2, 0, -2],
        [2, 0, -10]
      ]
    })

    setView(0)
    expect(mechanics.getCrossingSnap(0, 0)).to.equal(undefined)
    expect(mechanics.walkTo(camera, -1 / 3, 0)).to.equal(true)
    mechanics.update(6)
    expect(actor.translation.xyz).to.deep.equal([-1, 0, -4])

    camera.orthographicHeight = 0
    camera.aspect = 2
    camera.fieldOfView = 60

    expect(mechanics.walkTo(camera, 0, 0)).to.equal(true)
    mechanics.update(6)
    expect(actor.translation.x).to.be.closeTo(0, 1e-6)
    expect(actor.translation.z).to.be.closeTo(-6, 1e-6)
    expect(mechanics.walkTo(camera, Math.sqrt(3) / 10, 0)).to.equal(true)
    mechanics.update(6)
    expect(read('active')).to.equal(true)
    expect(mechanics.isCrossing).to.equal(false)
    expect(mechanics.walkTo(camera, -Math.sqrt(3) / 2, 0)).to.equal(true)
    mechanics.update(10)
    expect(actor.translation.x).to.be.closeTo(-2, 1e-6)
    expect(actor.translation.z).to.be.closeTo(-2, 1e-6)
    expect(read('active')).to.equal(false)
    expect(mechanics.walkTo(camera, 0, 0.4)).to.equal(false)
  })
  it('clips perspective paths at the near and far planes and ignores points behind the eye', async () => {
    const { camera, mechanics, actor, setView } = await createWalk({
      crossing: false,
      lower: [
        [-1, 0, 2],
        [1, 0, -4],
        [10, 0, -10]
      ]
    })

    camera.orthographicHeight = 0

    camera.clipPlanes.set([1, 5])
    setView(0)
    expect(mechanics.walkTo(camera, -0.5, 0)).to.equal(false)
    expect(mechanics.walkTo(camera, 1, 0)).to.equal(false)
    expect(mechanics.walkTo(camera, 0.2, 0)).to.equal(true)
    mechanics.update(10)
    expect(actor.translation.x).to.be.closeTo(0.5, 1e-5)
    expect(actor.translation.z).to.be.closeTo(-2.5, 1e-5)
  })
  it('prefers the nearer depth when two projected paths coincide', async () => {
    const { camera, mechanics, actor, setView } = await createWalk({
      crossing: false,
      lower: [
        [-4, 0, -8],
        [4, 0, -8],
        [1, 0, -2],
        [-1, 0, -2]
      ]
    })

    camera.orthographicHeight = 0

    setView(0)
    expect(mechanics.walkTo(camera, 0, 0)).to.equal(true)
    mechanics.update(30)
    expect(actor.translation.xyz).to.deep.equal([0, 0, -2])
  })
  it('keeps the guide in front through the overlap without widening the snap or opening the route', async () => {
    const crossing: Partial<CrossingMechanic> = {
      occluderPath: 'Pillar',
      revealSurface: [
        [0, -1, 0],
        [-2, -1, 0],
        [-2, 1, 0],
        [0, 1, 0]
      ]
    }
    const { scene, camera, mechanics, read, setView } = await createWalk({
      crossing,
      upper: [
        [0, 0, 3],
        [2, 0, 3]
      ]
    })
    const pillar = scene.entities.Pillar.components.mesh as Model

    const range = (10 * Math.PI) / 180

    expect(pillar).to.be.instanceOf(Model)
    setView(-1.6 * range)
    expect(pillar.revealMask).to.equal(undefined)
    setView(-0.25 * range)
    expect(pillar.revealMask!.depthOffset).to.be.closeTo(1.5, 0.03)

    for (const yaw of [0, 0.5 * range, 2 * range, 3 * range, 2 * range, 0]) {
      setView(yaw)
      expect(read('aligned')).to.equal(yaw === 0)
      expect(pillar.revealMask?.camera).to.equal(camera)
      expect(pillar.revealMask!.depthOffset * Math.cos(yaw)).to.be.greaterThan(3)
      expect(mechanics.getCrossingSnap(yaw, 0) !== undefined).to.equal(Math.abs(yaw) <= range)
    }

    setView(5 * range)
    expect(pillar.revealMask).to.equal(undefined)
    setView(2 * Math.PI)
    expect(read('aligned')).to.equal(true)
    expect(pillar.revealMask!.depthOffset).to.be.greaterThan(3)
    expect(pillar.serialize()).not.to.have.property('revealMask')
    setView(Math.PI)
    expect(pillar.revealMask).to.equal(undefined)
    setView(0)
    mechanics.reset()
    expect(pillar.revealMask).to.equal(undefined)

    camera.orthographicHeight = 0

    setView(0)
    expect(pillar.revealMask).to.equal(undefined)
  })
  it('keeps the walker and marker on their respective path surfaces except during the crossing', async () => {
    const path = 'Tower/Approach'
    const scene = await Scene.deserialize({
      entities: {
        Tower: {
          components: { mesh: { type: 'model' } },
          children: {
            Approach: createPath([
              [-2, 0, 0],
              [0, 0, 0]
            ])
          }
        },
        Landing: createPath([
          [0, 0, 3],
          [2, 0, 3]
        ]),
        Bridge: createCrossing(path, 'Landing', {
          occluderPath: 'Tower',
          approachClearance: 0.5,
          departureClearance: 0.5,
          revealSurface: [
            [0, -1, 0],
            [-2, -1, 0],
            [-2, 1, 0],
            [0, 1, 0]
          ]
        }),
        Walker: {
          components: {
            walk: createMechanic({
              type: 'interaction',
              subtype: 'walk',
              path,
              markerPath: 'Marker',
              speed: 1,
              stepLength: 0.4,
              pickRadius: 0.25
            })
          },
          children: { Figure: { components: { mesh: { type: 'model' } } } }
        },
        Marker: { components: { mesh: { type: 'model' } } }
      }
    })
    const camera = new Camera()
    const { mechanics, entities } = scene
    const tower = entities.Tower.components.mesh as Model
    const figure = entities.Walker.children.Figure.components.mesh as Model
    const marker = entities.Marker.components.mesh as Model

    camera.orthographicHeight = 6

    mechanics.updateCrossingView(camera)
    expect(tower.revealMask?.camera).to.equal(camera)
    expect(figure.revealMask).to.equal(tower.revealMask)
    expect(mechanics.walkTo(camera, 2 / 3, 0)).to.equal(true)
    expect(marker.revealMask).to.equal(undefined)
    mechanics.update(1.8)
    mechanics.updateCrossingView(camera)
    expect(figure.revealMask).to.equal(undefined)
    expect(entities.Walker.translation.z).to.equal(3)
    mechanics.update(3)
    expect(figure.revealMask).to.equal(undefined)
    expect(mechanics.walkTo(camera, -2 / 3, 0)).to.equal(true)
    expect(marker.revealMask).to.equal(tower.revealMask)
    mechanics.update(4)
    expect(figure.revealMask).to.equal(tower.revealMask)
    mechanics.reset()
    expect(figure.revealMask).to.equal(undefined)
    expect(marker.revealMask).to.equal(undefined)
  })
  it('clears a local crossing from a shared occluder only when the set switch succeeds', async () => {
    const scene = await Scene.deserialize({
      entities: { Pillar: { components: { mesh: { type: 'model' } } } },
      initialSet: 'one',
      sets: {
        one: {
          name: 'One',
          entities: {
            Lower: createPath([
              [-2, 0, 0],
              [0, 0, 0]
            ]),
            Upper: createPath([
              [0, 0, 3],
              [2, 0, 3]
            ]),
            Bridge: createCrossing('Lower', 'Upper', {
              occluderPath: 'Pillar',
              revealSurface: [
                [0, -1, 0],
                [-2, -1, 0],
                [-2, 1, 0],
                [0, 1, 0]
              ]
            })
          }
        },
        two: { name: 'Two', entities: {} }
      }
    })
    const camera = new Camera()
    const pillar = scene.entities.Pillar.components.mesh as Model

    camera.orthographicHeight = 6

    scene.mechanics.updateCrossingView(camera)
    expect(pillar.revealMask?.camera).to.equal(camera)

    scene.onPrepareSet = async () => {
      throw new Error('missing mesh')
    }

    const error = await scene.activateSet('two').catch((reason: Error) => reason)

    expect(error).to.have.property('message', 'missing mesh')
    expect(pillar.revealMask?.camera).to.equal(camera)

    scene.onPrepareSet = undefined

    await scene.activateSet('two')
    expect(pillar.revealMask).to.equal(undefined)
  })
  it('exposes alignment and traversal only on their own crossing', async () => {
    const { mechanics } = await createWalk()

    expect(() => mechanics.readSignal({ entityPath: 'Walker', mechanic: 'walk', output: 'aligned' })).to.throw(
      'Missing aligned'
    )
    expect(() => mechanics.readSignal({ entityPath: 'Bridge', mechanic: 'link', output: 'active' })).to.throw(
      'Missing active'
    )
    expect(() => mechanics.readSignal({ entityPath: 'Lower', mechanic: 'route', output: 'active' })).to.throw(
      'Missing active'
    )
  })
  it('matches the viewing axis, including pitch, wrap-around, and a finite snap range', async () => {
    const { camera, setView, read, mechanics } = await createWalk()

    expect(mechanics.getCrossingSnap(0.12, 0)).to.be.closeTo(-0.12, 1e-6)
    expect(mechanics.getCrossingSnap(Math.PI * 2 - 0.03, 0)).to.be.closeTo(0.03, 1e-6)
    expect(mechanics.getCrossingSnap(0.21, 0)).to.equal(undefined)
    expect(mechanics.getCrossingSnap(0, 0.05)).to.equal(undefined)
    setView(0.025)
    expect(read('aligned')).to.equal(false)
    setView(0)
    expect(read('aligned')).to.equal(true)

    camera.orthographicHeight = 0

    setView(0)
    expect(read('aligned')).to.equal(false)
    expect(mechanics.walkTo(camera, 0, 0)).to.equal(true)
    mechanics.update(6)
    expect(read('active')).to.equal(false)
  })
  it('omits the opening alignment sweep while preserving the material transition and later sweeps', async () => {
    const { scene, mechanics, setView, read } = await createWalk()
    const model = new Model({ materials: { Silver: new Material() } })
    const components = scene.entities.Pillar.components

    components.mesh = model
    components.highlight = new Mechanism({
      type: 'actuator',
      subtype: 'material',
      material: 'Silver',
      source: { entityPath: 'Bridge', mechanic: 'link', output: 'aligned' },
      activationDuration: 1,
      activeEmissionMultiplier: 3,
      emissionSweep: { color: [1, 1, 1], intensity: 4, center: 0, width: 0.125 }
    })

    scene.captureSimulationState()

    const getSweepWidth = () => model.materialOverrides.get('Silver')?.emissionSweep?.[3]

    setView(0)
    mechanics.update(0.25)
    expect(read('aligned')).to.equal(true)
    expect(model.materialOverrides.get('Silver')).to.include({ blendWeight: 0.25, emissionMultiplier: 1.5 })
    expect(getSweepWidth()).to.equal(0)
    setView(0)
    mechanics.update(0.25)
    expect(getSweepWidth()).to.equal(0)
    setView(0.5)
    mechanics.update(0.25)
    expect(getSweepWidth()).to.equal(0)
    setView(0)
    mechanics.update(0.25)
    expect(getSweepWidth()).to.equal(0.125)
    scene.resetSimulation()
    setView(0)
    mechanics.update(0.25)
    expect(getSweepWidth()).to.equal(0)
  })
  it('stops at a broken edge, crosses without projected displacement, and can return and reset', async () => {
    const { camera, setView, read, mechanics, actor, scene } = await createWalk()

    setView(0)
    expect(mechanics.walkTo(camera, 0.7, -0.8)).to.equal(false)
    expect(mechanics.walkTo(camera, 2 / 3, 0)).to.equal(true)
    mechanics.update(0.41)
    expect(read('step')).to.equal(true)
    expect(scene.entities.Marker.scale.x).to.be.greaterThan(0.1)
    setView(0.25)
    mechanics.update(2)
    expect(read('active')).to.equal(false)
    expect(actor.translation.xyz).to.deep.equal([0, 0, 0])
    expect(mechanics.isCrossing).to.equal(false)
    setView(0)
    mechanics.walkTo(camera, 2 / 3, 0)
    mechanics.update(0.02)
    expect(mechanics.isCrossing).to.equal(true)
    expect(read('crossing')).to.equal(true)
    expect(actor.translation.z).to.equal(-3)
    expect(camera.viewMatrix.transformVector3(actor.translation).x).to.be.closeTo(0.02, 1e-6)
    mechanics.update(2)
    expect(mechanics.isCrossing).to.equal(false)
    expect(read('active')).to.equal(true)
    mechanics.walkTo(camera, -2 / 3, 0)
    mechanics.update(2.1)
    expect(actor.translation.z).to.equal(0)
    expect(read('active')).to.equal(false)
    expect(mechanics.isCrossing).to.equal(true)
    scene.resetSimulation()
    expect(actor.translation.xyz).to.deep.equal([-2, 0, 0])
    expect(mechanics.isCrossing).to.equal(false)
    expect(read('step')).to.equal(false)
    expect(read('crossing')).to.equal(false)
    expect(read('aligned')).to.equal(false)
  })
  it('keeps the walker visible on the near side until a crossing is clear', async () => {
    const { camera, mechanics, setView, actor } = await createWalk({
      crossing: { approachClearance: 0.7, departureClearance: 0.7 },
      upper: [
        [0, 0, 3],
        [2, 0, 3]
      ]
    })

    setView(0.25)

    const goal = camera.viewMatrix.transformVector3(new Vector3([2, 0, 3]))

    mechanics.walkTo(camera, goal.x / 3, 0)
    mechanics.update(3)
    expect(actor.translation.x).to.be.closeTo(-0.7, 1e-5)
    expect(actor.translation.z).to.equal(0)
    setView(0)
    mechanics.walkTo(camera, 0, 0)
    mechanics.update(0.15)
    expect(mechanics.isCrossing).to.equal(true)
    expect(actor.translation.x).to.be.closeTo(-0.55, 1e-5)
    expect(actor.translation.z).to.equal(3)
    mechanics.update(1.5)
    expect(mechanics.isCrossing).to.equal(false)
    expect(actor.translation.x).to.be.closeTo(0.7, 1e-5)
    mechanics.walkTo(camera, -2 / 3, 0)
    mechanics.update(0.81)
    expect(mechanics.isCrossing).to.equal(true)
    expect(actor.translation.z).to.equal(3)
    mechanics.update(1)
    expect(mechanics.isCrossing).to.equal(false)
    expect(actor.translation.z).to.equal(0)
  })
  it('uses the clearance on each path for stopping, depth and camera holds in both directions', async () => {
    const { camera, mechanics, actor, scene, setView } = await createWalk({
      crossing: { approachClearance: 1.2, departureClearance: 0.5 }
    })

    setView(0)
    mechanics.walkTo(camera, 2 / 3, 0)
    mechanics.update(1.1)
    expect(actor.translation.x).to.be.closeTo(-0.9, 1e-5)
    expect(mechanics.isCrossing).to.equal(true)
    mechanics.update(1.2)
    expect(actor.translation.z).to.equal(0)
    expect(mechanics.isCrossing).to.equal(true)
    mechanics.update(0.3)
    expect(actor.translation.z).to.equal(-3)
    expect(mechanics.isCrossing).to.equal(false)
    mechanics.update(2)
    setView(0.25)

    const start = camera.viewMatrix.transformVector3(new Vector3([-2, 0, 0]))

    mechanics.walkTo(camera, start.x / 3, 0)
    mechanics.update(3)
    expect(actor.translation.x).to.be.closeTo(0.5, 1e-5)
    setView(0)
    mechanics.walkTo(camera, 0, 0)
    expect(scene.entities.Marker.translation.x).to.be.closeTo(-1.2, 1e-5)
    mechanics.update(1.4)
    expect(mechanics.isCrossing).to.equal(true)
    mechanics.update(0.4)
    expect(actor.translation.x).to.be.closeTo(-1.2, 1e-5)
    expect(mechanics.isCrossing).to.equal(false)
  })
  it('lands on the correct path when just one side has zero clearance', async () => {
    for (const approachClearance of [0, 0.8]) {
      const departureClearance = 0.8 - approachClearance
      const { camera, mechanics, actor, setView, scene } = await createWalk({
        crossing: { approachClearance, departureClearance }
      })

      setView(0)
      mechanics.walkTo(camera, (departureClearance - approachClearance) / 6, 0)
      expect(scene.entities.Marker.translation.z).to.equal(-3)
      mechanics.update(3)
      expect(actor.translation.z).to.equal(-3)
      expect(actor.translation.x).to.be.closeTo(departureClearance, 1e-5)
      expect(mechanics.isCrossing).to.equal(false)
      mechanics.walkTo(camera, (departureClearance - approachClearance) / 6, 0)
      expect(scene.entities.Marker.translation.z).to.equal(0)
      mechanics.update(3)
      expect(actor.translation.z).to.equal(0)
      expect(actor.translation.x).to.be.closeTo(-approachClearance, 1e-5)
    }
  })
  it('keeps crossings independent along a reversible chain with different clearances', async () => {
    const scene = await Scene.deserialize({
      entities: {
        Start: createPath([
          [-3, 0, 0],
          [-1, 0, 0]
        ]),
        Middle: createPath([
          [-1, 0, -2],
          [1, 0, -2]
        ]),
        End: createPath([
          [3, 0, 0],
          [5, 0, 0]
        ]),
        Left: createCrossing('Start', 'Middle', { approachClearance: 1.6, departureClearance: 0.25 }),
        Right: createCrossing('Middle', 'End', { approachClearance: 0.6, departureClearance: 1.6 }),
        Walker: {
          components: {
            walk: createMechanic({
              type: 'interaction',
              subtype: 'walk',
              path: 'Start',
              speed: 1,
              stepLength: 0.25,
              pickRadius: 0.15
            })
          }
        }
      }
    })
    const { mechanics } = scene
    const camera = new Camera()

    camera.orthographicHeight = 8

    const read = (entityPath: string, output: SignalReference['output']) =>
      mechanics.readSignal({ entityPath, mechanic: 'link', output })

    mechanics.updateCrossingView(camera)
    expect(read('Left', 'aligned')).to.equal(true)
    expect(read('Right', 'aligned')).to.equal(false)
    expect(mechanics.walkTo(camera, 0.25, 0)).to.equal(true)
    mechanics.update(1.9)
    expect(read('Left', 'crossing')).to.equal(true)
    expect(read('Right', 'crossing')).to.equal(false)
    mechanics.update(3)
    expect(scene.entities.Walker.translation.x).to.be.closeTo(0.4, 1e-5)
    Matrix4.createTransform(
      new Vector3(),
      Quaternion.setFromAxisAngle(Vector3.createUp(), Math.PI / 4),
      Vector3.createOne(),
      camera.viewMatrix
    ).invert()
    mechanics.updateCrossingView(camera)
    expect(read('Left', 'aligned')).to.equal(false)
    expect(read('Right', 'aligned')).to.equal(true)
    expect(mechanics.walkTo(camera, (5 * Math.SQRT1_2) / 4, 0)).to.equal(true)
    mechanics.update(0.7)
    expect(read('Right', 'crossing')).to.equal(true)
    mechanics.update(3)
    expect(scene.entities.Walker.translation.xyz).to.deep.equal([5, 0, 0])
    expect(mechanics.walkTo(camera, (-3 * Math.SQRT1_2) / 4, 0)).to.equal(true)
    mechanics.update(5)
    expect(scene.entities.Walker.translation.x).to.be.closeTo(-0.75, 1e-5)
  })
  it('rejects invalid references, path geometry, clearance and snap angles', async () => {
    for (const options of [
      {
        lower: [
          [0, 0, 0],
          [0, 0, 0]
        ]
      },
      { walk: { walkAction: 'Walk' } },
      { walk: { idleAction: 'Idle' } },
      { walk: { walkAction: '' } },
      { walk: { isStepAligned: true } },
      { walk: { slopeSpeed: 0 } },
      { walk: { slopeSpeed: -1 } },
      { walk: { markerPath: 'Unknown' } },
      { walk: { path: 'Marker' } },
      { crossing: { snapAngle: 90 } },
      { crossing: { occluderPath: 'Pillar' } },
      {
        crossing: {
          occluderPath: 'Missing',
          revealSurface: [
            [0, 0, 0],
            [1, 0, 0],
            [1, 1, 0],
            [0, 1, 0]
          ]
        }
      },
      {
        crossing: {
          occluderPath: 'Pillar',
          revealSurface: [
            [0, 0, 0],
            [1, 0, 0],
            [2, 0, 0],
            [0, 1, 0]
          ]
        }
      },
      { crossing: { fromPath: 'Upper' } },
      { crossing: { toPath: 'Unknown' } },
      { crossing: { approachClearance: 2 } },
      { crossing: { departureClearance: 2 } }
    ] as RouteOptions[]) {
      let failure: unknown

      try {
        await createWalk(options)
      } catch (error) {
        failure = error
      }

      expect(failure).to.be.instanceOf(Error)
    }
  })
})

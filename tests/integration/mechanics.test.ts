import { expect } from 'chai'
import { Scene } from '@luz/scene'
import { Entity, Light } from '@luz/core'
import { isBody } from '@luz/physics'
import { Model, Material } from '@luz/graphics'
import { Mechanism } from '@luz/mechanics'
import type { MechanismSettings, SensorMechanic, SignalReference } from '@luz/formats'

const signal = (entityPath: string, mechanic: string): SignalReference => ({ entityPath, mechanic, output: 'active' })

type PresenceSensor = Extract<SensorMechanic, { subtype: 'presence' }>

const createSensor = (acceptedPaths: string[], extents: [number, number, number]): PresenceSensor => ({
  type: 'sensor',
  subtype: 'presence',
  shape: { type: 'box', extents },
  offset: [0, 0, 0],
  acceptedPaths,
  test: 'footPoint',
  minimumCount: 1,
  isReleaseRequired: true,
  isSupportRequired: true,
  activationDelay: 0.15,
  releaseDelay: 0.1
})

const createMechanism = (settings: MechanismSettings) => ({ type: 'mechanism', schemaVersion: 4, settings })

const createMovable = (x: number, z: number) => ({
  translation: [x, 0.3, z],
  components: {
    body: { type: 'body', motionType: 'kinematic', volume: { type: 'cuboid', extents: [0.3, 0.3, 0.3] } },
    movable: createMechanism({ type: 'interaction', subtype: 'drag', mode: 'surface', surfacePath: 'Floor' })
  }
})

const createScene = () =>
  Scene.deserialize({
    signals: { completion: signal('Exit', 'condition'), powered: signal('Plate', 'sensor') },
    entities: {
      Floor: {
        components: { surface: createMechanism({ type: 'support', subtype: 'surface', halfSize: [4, 3], height: 0 }) }
      },
      Cube: createMovable(0, 1),
      Cell: createMovable(-2, 1),
      Plate: {
        components: {
          sensor: createMechanism(createSensor(['Cube'], [0.4, 0.1, 0.4])),
          power: createMechanism({
            type: 'condition',
            subtype: 'signal',
            operation: 'all',
            inputs: [signal('Plate', 'sensor')],
            isLatched: false,
            activationDelay: 0,
            releaseDelay: 0
          })
        }
      },
      Lift: {
        translation: [-2, -0.2, -4],
        components: {
          body: { type: 'body', motionType: 'kinematic', volume: { type: 'cuboid', extents: [1, 0.2, 1] } },
          surface: createMechanism({ type: 'support', subtype: 'surface', halfSize: [1, 1], height: 0.2 }),
          mover: createMechanism({
            type: 'actuator',
            subtype: 'transform',
            source: signal('Plate', 'power'),
            offset: [0, 2, 0],
            activationDuration: 1,
            easing: 'linear'
          })
        }
      },
      Exit: {
        translation: [-2, 2, -4],
        components: {
          sensor: createMechanism(createSensor(['Cell'], [0.4, 0.1, 0.4])),
          condition: createMechanism({
            type: 'condition',
            subtype: 'signal',
            operation: 'all',
            inputs: [signal('Exit', 'sensor'), signal('Plate', 'sensor')],
            isLatched: true,
            activationDelay: 0.3,
            releaseDelay: 0
          })
        }
      },
      Wall: {
        translation: [2, 0.5, 0],
        components: {
          body: { type: 'body', motionType: 'static', volume: { type: 'cuboid', extents: [0.05, 0.5, 2] } }
        }
      }
    }
  })

const advance = (scene: Scene, seconds: number) => {
  for (let step = 0; step < Math.ceil(seconds * 60); step++) {
    scene.update(1 / 60)
  }
}

describe('Mechanics', () => {
  it('presents scene start messages on the first step after load and restart, but skips simulation resets', async () => {
    const intro = createMechanism({ type: 'actuator', subtype: 'message', source: 'sceneStart', text: 'Welcome' })
    const scene = await Scene.deserialize({ entities: { Intro: { components: { intro } } } })
    const messages: string[] = []

    scene.onMessage = ({ text }) => {
      messages.push(text)
    }

    expect(scene.mechanics.inspect().components[0].inputs).to.deep.equal([])
    scene.update(0)
    expect(messages).to.have.length(0)
    advance(scene, 0.2)
    expect(messages).to.deep.equal(['Welcome'])
    scene.resetSimulation()
    advance(scene, 0.2)
    expect(messages).to.deep.equal(['Welcome'])

    await scene.restart()
    scene.update(0)
    expect(messages).to.deep.equal(['Welcome'])
    advance(scene, 0.2)
    expect(messages).to.deep.equal(['Welcome', 'Welcome'])
  })
  it('sends messages once per rising edge and rearms on reset', async () => {
    const source = signal('Button', 'tap')
    const scene = await Scene.deserialize({
      entities: {
        Button: {
          components: {
            body: createMovable(0, 0).components.body,
            tap: createMechanism({ type: 'interaction', subtype: 'tap' }),
            alert: createMechanism({ type: 'actuator', subtype: 'message', source, title: 'Ready', text: 'Go' })
          }
        }
      }
    })
    const messages: string[] = []

    scene.onMessage = ({ title, text }) => {
      messages.push(title + ' ' + text)
    }

    advance(scene, 0.1)
    expect(messages).to.have.length(0)

    for (const count of [1, 1, 2]) {
      expect(scene.mechanics.tap('Button')).to.equal(true)
      advance(scene, 0.5)
      expect(messages).to.have.length(count)
    }

    scene.resetSimulation()
    advance(scene, 0.1)
    expect(messages).to.have.length(2)
    expect(scene.mechanics.tap('Button')).to.equal(true)
    advance(scene, 0.1)
    expect(messages).to.deep.equal(['Ready Go', 'Ready Go', 'Ready Go'])
  })
  it('traces through finite optical apertures, respects blockers and resets a tapped mirror', async () => {
    const offset: [number, number, number] = [0, 0, 0]
    const mirror = createMovable(0, 0)
    const scene = await Scene.deserialize({
      signals: { lit: signal('Target', 'receive') },
      entities: {
        Floor: {
          components: { surface: createMechanism({ type: 'support', subtype: 'surface', halfSize: [5, 5], height: 0 }) }
        },
        Source: {
          translation: [-3, 0.3, 0],
          components: {
            ray: createMechanism({
              type: 'emitter',
              subtype: 'ray',
              range: 7,
              offset,
              direction: [1, 0, 0],
              segmentPaths: ['A', 'B']
            })
          }
        },
        Mirror: {
          ...mirror,
          components: {
            ...mirror.components,
            turn: createMechanism({ type: 'interaction', subtype: 'tap' }),
            rotate: createMechanism({
              type: 'actuator',
              subtype: 'transform',
              offset,
              yawOffset: 90,
              activationDuration: 0.2,
              source: signal('Mirror', 'turn')
            }),
            face: createMechanism({ type: 'optic', subtype: 'mirror', offset, radius: 0.4, normal: [1, 0, -1] })
          }
        },
        Blocker: createMovable(-1, 1),
        Target: {
          translation: [0, 0.3, 2],
          components: {
            receive: createMechanism({ type: 'sensor', subtype: 'receiver', normal: [0, 0, -1], radius: 0.25, offset })
          }
        },
        A: {},
        B: {}
      }
    })
    const { mechanics, entities } = scene

    advance(scene, 0.1)
    expect(mechanics.getSignal('lit')).to.equal(true)
    expect(mechanics.readSignal(signal('Source', 'ray'))).to.equal(true)
    expect(entities.B.scale.y).to.be.closeTo(2, 1e-5)
    expect(mechanics.beginDrag('Blocker')).to.equal(true)
    expect(mechanics.slide('Blocker', -1, 0)).to.equal(true)
    mechanics.endDrag()
    advance(scene, 0.1)
    expect(mechanics.getSignal('lit')).to.equal(false)
    expect(mechanics.readSignal(signal('Source', 'ray'))).to.equal(true)
    expect(entities.A.scale.y).to.be.closeTo(1.7, 1e-5)
    scene.resetSimulation()
    expect(mechanics.tappablePaths).to.deep.equal(['Mirror'])
    expect(mechanics.tap('Target')).to.equal(false)
    expect(mechanics.beginDrag('Mirror')).to.equal(true)
    expect(mechanics.tap('Mirror')).to.equal(false)
    expect(mechanics.slide('Mirror', 0.12, 0)).to.equal(true)
    mechanics.endDrag()
    expect(mechanics.tap('Mirror')).to.equal(true)
    advance(scene, 0.1)
    expect(mechanics.beginDrag('Mirror')).to.equal(false)
    advance(scene, 0.2)
    expect(entities.Mirror.translation.x).to.be.closeTo(0.12, 1e-5)
    expect(mechanics.getSignal('lit')).to.equal(false)
    scene.resetSimulation()
    advance(scene, 0.1)
    expect(mechanics.getSignal('lit')).to.equal(true)
    expect(mechanics.readSignal(signal('Mirror', 'turn'))).to.equal(false)
  })
  it('advances incremental yaw on both tap edges and restores the initial angle on reset', async () => {
    const scene = await Scene.deserialize({
      entities: {
        Rotor: {
          components: {
            body: createMovable(0, 0).components.body,
            tap: createMechanism({ type: 'interaction', subtype: 'tap' }),
            turn: createMechanism({
              type: 'actuator',
              subtype: 'transform',
              source: signal('Rotor', 'tap'),
              offset: [0, 0, 0],
              yawOffset: -30,
              isYawIncremental: true,
              activationDuration: 0.2,
              easing: 'easeInOut'
            })
          }
        }
      }
    })
    const { mechanics, entities } = scene
    const checkAngle = (steps: number) => {
      const angle = (-steps * Math.PI) / 12

      expect(entities.Rotor.rotation.y).to.be.closeTo(Math.sin(angle), 1e-5)
      expect(entities.Rotor.rotation.w).to.be.closeTo(Math.cos(angle), 1e-5)
    }

    for (let step = 0; step < 13; step++) {
      expect(mechanics.tap('Rotor')).to.equal(true)
      advance(scene, 0.1)
      checkAngle(step + 0.5)
      expect(mechanics.tap('Rotor')).to.equal(false)
      advance(scene, 0.2)
      checkAngle(step + 1)
    }

    scene.resetSimulation()
    checkAngle(0)
    expect(mechanics.tap('Rotor')).to.equal(true)
    advance(scene, 0.3)
    checkAngle(1)
  })

  for (const [name, normal, range] of [
    ['back-facing', 1, 5],
    ['out-of-range', -1, 1]
  ] as const) {
    it('rejects a ' + name + ' receiver', async () => {
      const scene = await Scene.deserialize({
        signals: { lit: signal('Target', 'sensor') },
        entities: {
          Source: {
            components: {
              emitter: createMechanism({
                type: 'emitter',
                subtype: 'ray',
                offset: [0, 0, 0],
                direction: [1, 0, 0],
                range,
                segmentPaths: ['Beam']
              })
            }
          },
          Target: {
            translation: [2, 0, 0],
            components: {
              sensor: createMechanism({
                type: 'sensor',
                subtype: 'receiver',
                offset: [0, 0, 0],
                normal: [normal, 0, 0],
                radius: 1
              })
            }
          },
          Beam: {}
        }
      })

      advance(scene, 0.1)
      expect(scene.mechanics.getSignal('lit')).to.equal(false)
      expect(scene.entities.Beam.scale.y).to.equal(range)
    })
  }

  it('routes aligned splitter ports and absorbs a rejected ray before the core', async () => {
    const offset: [number, number, number] = [0, 0, 0]
    const scene = await Scene.deserialize({
      signals: { powered: signal('Prism', 'splitter') },
      entities: {
        Source: {
          translation: [-2, 0, 0],
          components: {
            ray: createMechanism({
              type: 'emitter',
              subtype: 'ray',
              direction: [1, 0, 0],
              offset,
              range: 12,
              segmentPaths: ['A', 'B', 'C']
            })
          }
        },
        Prism: {
          components: {
            splitter: createMechanism({
              type: 'optic',
              subtype: 'splitter',
              offset,
              radius: 0.2,
              firstDirection: [-2, 0, 0],
              secondDirection: [0, 0, -1],
              thirdDirection: [0, 0, 1],
              acceptanceAngle: 6
            })
          }
        },
        A: {},
        B: {},
        C: {}
      }
    })
    const { entities, mechanics } = scene

    advance(scene, 0.05)
    expect(mechanics.getSignal('powered')).to.equal(true)
    expect(entities.B.translation.z).to.be.closeTo(-5, 1e-5)
    expect(entities.C.translation.z).to.be.closeTo(5, 1e-5)
    entities.Source.translation.set([0, 0, -2])
    entities.Source.rotation.set([0, -Math.SQRT1_2, 0, Math.SQRT1_2])
    advance(scene, 0.05)
    expect(mechanics.getSignal('powered')).to.equal(true)
    expect(entities.B.translation.x).to.be.closeTo(-5, 1e-5)
    expect(entities.C.translation.z).to.be.closeTo(5, 1e-5)
    entities.Source.translation.set([2, 0, 0])
    entities.Source.rotation.set([0, 1, 0, 0])
    advance(scene, 0.05)
    expect(mechanics.getSignal('powered')).to.equal(false)
    expect(entities.A.scale.y).to.be.closeTo(1.8, 1e-5)
  })
  it('bounds branching cycles by the segment pool and rejects shared spans', async () => {
    const offset: [number, number, number] = [0, 0, 0]
    const emitter = createMechanism({
      type: 'emitter',
      subtype: 'ray',
      direction: [1, 0, 0],
      offset,
      range: 100,
      segmentPaths: ['A', 'B', 'C', 'D']
    })
    const splitter = createMechanism({
      type: 'optic',
      subtype: 'splitter',
      radius: 0.2,
      offset,
      firstDirection: [1, 0, 0],
      secondDirection: [-1, 0, 0]
    })
    const entities = {
      Source: { components: { emitter } },
      First: { translation: [1, 0, 0], components: { splitter } },
      Second: { translation: [2, 0, 0], components: { splitter } },
      A: {},
      B: {},
      C: {},
      D: {}
    }
    const scene = await Scene.deserialize({ entities })

    advance(scene, 0.1)
    expect(scene.entities.B.scale.y).to.equal(1)
    expect(scene.entities.C.scale.y).to.equal(99)
    expect(scene.entities.D.scale.y).to.equal(98)

    try {
      await Scene.deserialize({ entities: { ...entities, Other: { components: { emitter } } } })
      expect.fail('Shared spans must fail')
    } catch (error) {
      expect(String(error)).to.contain('unique undriven root')
    }
  })
  it('carries released boxes between supports at constant speed and cancels transit on reset', async () => {
    const scene = await Scene.deserialize({
      entities: {
        Floor: {
          components: {
            surface: createMechanism({
              type: 'support',
              subtype: 'conveyor',
              halfSize: [1, 1],
              height: 0,
              speed: 2,
              route: [
                [0, 0, 0],
                [0, 1, 0],
                [3, 1, 0]
              ]
            })
          }
        },
        Landing: {
          translation: [3, 1, 0],
          components: { surface: createMechanism({ type: 'support', subtype: 'surface', halfSize: [1, 1], height: 0 }) }
        },
        Cube: createMovable(0, 0)
      }
    })
    const { mechanics, entities } = scene

    expect(mechanics.readSignal(signal('Floor', 'surface'))).to.equal(true)
    expect(mechanics.beginDrag('Cube')).to.equal(true)
    mechanics.endDrag(true)
    mechanics.update(1)
    expect(entities.Cube.translation.y).to.be.closeTo(0.3, 0.0001)
    expect(mechanics.beginDrag('Cube')).to.equal(true)
    mechanics.endDrag()
    mechanics.update(0.75)
    expect(entities.Cube.translation.x).to.be.closeTo(0.5, 0.0001)
    expect(mechanics.beginDrag('Cube')).to.equal(false)
    mechanics.update(1.25)
    expect(mechanics.beginDrag('Cube')).to.equal(true)
    expect(mechanics.slide('Cube', 3.5, 0)).to.equal(true)
    mechanics.endDrag()
    scene.resetSimulation()
    mechanics.beginDrag('Cube')
    mechanics.endDrag()
    mechanics.update(0.75)
    scene.resetSimulation()
    mechanics.update(1)
    expect(entities.Cube.translation.x).to.equal(0)
    expect(mechanics.beginDrag('Cube')).to.equal(true)
  })
  it('rejects discontinuous conveyor returns and routes that cannot advance', () => {
    const belt: Extract<MechanismSettings, { subtype: 'conveyor' }> = {
      type: 'support',
      subtype: 'conveyor',
      halfSize: [1, 1],
      height: 0,
      speed: 1,
      route: [
        [0, 0, 0],
        [1, 0, 0],
        [2, 0, 0]
      ]
    }
    const source = signal('Switch', 'sensor')

    expect(() => new Mechanism({ ...belt, speed: 0 })).to.throw('speed')
    expect(() => new Mechanism({ ...belt, route: [[0, 0, 0]] })).to.throw('route')
    expect(
      () =>
        new Mechanism({
          ...belt,
          diverter: {
            source,
            index: 1,
            returnRoute: [
              [1, 0, 0],
              [2, 0, 0]
            ]
          }
        })
    ).to.throw('return route')
    expect(
      () =>
        new Mechanism({
          ...belt,
          diverter: {
            source,
            index: 0,
            returnRoute: [
              [0, 0, 0],
              [0, 0, 0]
            ]
          }
        })
    ).to.throw('return route')
  })
  it('runs continuous input once per simulated step including catch-up frames', () => {
    const scene = new Scene()
    const steps: number[] = []

    scene.onBeforePhysicsStep = (deltaTime) => steps.push(deltaTime)

    scene.update(0)
    scene.update(1, false)
    scene.update(scene.fixedTimeStep / 2)
    expect(steps).to.have.length(0)
    scene.update(scene.fixedTimeStep * 2)
    expect(steps).to.deep.equal([scene.fixedTimeStep, scene.fixedTimeStep])
    scene.stepSimulation()
    expect(steps).to.have.length(3)
  })
  it('requires the designated starting surface to support the full collider', async () => {
    const scene = await createScene()
    const settings = (scene.entities.Cell.components.movable as Mechanism).settings

    if (settings.subtype !== 'drag') {
      throw new Error('Expected drag settings')
    }

    settings.surfacePath = 'Lift'

    expect(() => scene.captureSimulationState()).to.throw('must rest completely')
  })
  it('turns a deck and its off-center passenger together, including reversal and reset', async () => {
    const scene = await createScene()
    const { Lift: deck, Cell: cell } = scene.entities
    const motion = (deck.components.mover as Mechanism).settings
    const surface = (deck.components.surface as Mechanism).settings

    if (motion.subtype !== 'transform' || surface.type !== 'support') {
      throw new Error('Expected a driven deck')
    }

    motion.yawOffset = 90
    motion.offset = [0, 0, 0]
    surface.halfSize = [0.55, 1]

    scene.captureSimulationState()

    const move = (path: string, x: number, z: number) => {
      expect(scene.mechanics.beginDrag(path)).to.equal(true)

      const didMove = scene.mechanics.slide(path, x, z)

      scene.mechanics.endDrag()

      return didMove
    }

    expect(move('Cell', -2, -3.5)).to.equal(true)
    expect(move('Cube', 0, 0)).to.equal(true)
    advance(scene, 0.55)
    expect(deck.rotation.y).to.be.within(0.28, 0.36)
    expect(cell.rotation.y).to.be.closeTo(deck.rotation.y, 1e-5)
    expect(scene.mechanics.beginDrag('Cell')).to.equal(false)
    expect(move('Cube', 0, 1)).to.equal(true)
    advance(scene, 1)
    expect(cell.translation.z).to.be.closeTo(-3.5, 1e-5)
    expect(cell.rotation.y).to.be.closeTo(0, 1e-5)
    expect(move('Cube', 0, 0)).to.equal(true)
    advance(scene, 1.3)
    expect(cell.translation.x).to.be.closeTo(-1.5, 1e-5)
    expect(cell.translation.z).to.be.closeTo(-4, 1e-5)
    expect(cell.rotation.y).to.be.closeTo(Math.SQRT1_2, 1e-5)
    expect(move('Cell', -1.35, -4)).to.equal(true)
    expect(move('Cell', -2, -3.5)).to.equal(false)
    scene.resetSimulation()
    expect(deck.rotation.y).to.equal(0)
    expect(cell.rotation.y).to.equal(0)
    expect(cell.translation.z).to.equal(1)
  })
  it('slides along a narrow dock, then crosses it without cutting corners in either direction', async () => {
    const scene = await createScene()
    const { mechanics, entities } = scene
    const deck = (entities.Lift.components.surface as Mechanism).settings

    if (deck.type !== 'support') {
      throw new Error('Expected deck support')
    }

    deck.halfSize = [0.55, 1]

    scene.captureSimulationState()
    expect(mechanics.beginDrag('Cell')).to.equal(true)
    expect(mechanics.slide('Cell', -1.4, -2.65)).to.equal(true)
    expect(mechanics.slide('Cell', -1.55, -2.85)).to.equal(true)
    expect(entities.Cell.translation.x).to.be.closeTo(-1.55, 1e-5)
    expect(entities.Cell.translation.z).to.be.closeTo(-2.65, 1e-5)
    expect(mechanics.slide('Cell', -2, -3.5)).to.equal(true)
    expect(entities.Cell.translation.z).to.be.closeTo(-3.5, 1e-5)
    expect(mechanics.slide('Cell', -0.9, -2.6)).to.equal(true)
    expect(entities.Cell.translation.x).to.be.closeTo(-0.9, 1e-5)
    expect(entities.Cell.translation.z).to.be.closeTo(-2.6, 1e-5)
  })
  it('checks each alignment leg for blockers and never bridges an unsupported gap', async () => {
    const scene = await createScene()
    const { mechanics, entities } = scene

    entities.Wall.translation.set([-1.25, 0.5, -2.55])
    scene.captureSimulationState()
    expect(mechanics.beginDrag('Cube')).to.equal(true)
    expect(mechanics.slide('Cube', 0, -2.65)).to.equal(true)
    expect(mechanics.slide('Cube', -2, -4)).to.equal(false)
    expect(entities.Cube.translation.x).to.equal(0)
    mechanics.endDrag()

    entities.Lift.translation.z -= 0.01
    entities.Wall.translation.x = 2

    scene.captureSimulationState()
    expect(mechanics.beginDrag('Cube')).to.equal(true)
    expect(mechanics.slide('Cube', -2, -4)).to.equal(false)
    expect(entities.Cube.translation.x).to.equal(0)
  })
  it('lets a stranded box retreat in small steps without increasing overhang or dragging onto a turning deck', async () => {
    const scene = await createScene()
    const { mechanics, entities } = scene
    const motion = (entities.Lift.components.mover as Mechanism).settings
    const deck = (entities.Lift.components.surface as Mechanism).settings

    if (motion.subtype !== 'transform' || deck.type !== 'support') {
      throw new Error('Expected a driven deck')
    }

    entities.Lift.translation.z = -5
    deck.offset = [0, 1.5]
    deck.halfSize = [0.55, 0.5]
    motion.offset = [0, 0, 0]
    motion.yawOffset = 90

    scene.captureSimulationState()
    expect(mechanics.beginDrag('Cell')).to.equal(true)
    expect(mechanics.slide('Cell', -2, -2.9)).to.equal(true)
    mechanics.endDrag()
    expect(mechanics.beginDrag('Cube')).to.equal(true)
    expect(mechanics.slide('Cube', 0, 0)).to.equal(true)
    mechanics.endDrag()
    advance(scene, 0.4)
    expect(mechanics.beginDrag('Cell')).to.equal(true)
    expect(mechanics.slide('Cell', -2, -3.5)).to.equal(false)
    expect(mechanics.slide('Cell', -2.2, -2.9)).to.equal(false)
    expect(mechanics.slide('Cell', -2, -2.95)).to.equal(false)
    expect(mechanics.slide('Cell', -2, -2.86)).to.equal(true)
    advance(scene, 1)
    expect(mechanics.slide('Cell', -2, -2.83)).to.equal(true)
    expect(mechanics.slide('Cell', -2, -2.85)).to.equal(false)
    expect(mechanics.slide('Cell', -3.9, -2.82)).to.equal(false)
    expect(mechanics.slide('Cell', -2, -2.6)).to.equal(true)
    expect(mechanics.slide('Cell', -2, -2.83)).to.equal(false)
  })
  it('rotates an offset support around its origin and excludes the hub from drag paths', async () => {
    const scene = await createScene()
    const { Lift: deck, Cell: cell } = scene.entities
    const motion = (deck.components.mover as Mechanism).settings
    const surface = (deck.components.surface as Mechanism).settings

    if (motion.subtype !== 'transform' || surface.type !== 'support') {
      throw new Error('Expected a driven surface')
    }

    deck.translation.z = -5
    surface.offset = [0, 1.5]
    surface.halfSize = [0.55, 0.5]
    motion.offset = [0, 0, 0]
    motion.yawOffset = 90

    scene.captureSimulationState()

    const getBounds = () =>
      scene.mechanics.inspect().components.find(({ path, name }) => path === 'Lift' && name === 'surface')!.bounds!

    expect(getBounds().minimum[2]).to.be.closeTo(-4, 1e-5)
    expect(scene.mechanics.beginDrag('Cell')).to.equal(true)
    expect(scene.mechanics.slide('Cell', -2, -5)).to.equal(false)
    expect(scene.mechanics.slide('Cell', -2, -3.5)).to.equal(true)
    scene.mechanics.endDrag()
    expect(scene.mechanics.beginDrag('Cube')).to.equal(true)
    expect(scene.mechanics.slide('Cube', 0, 0)).to.equal(true)
    scene.mechanics.endDrag()
    advance(scene, 1.5)
    expect(cell.translation.x).to.be.closeTo(-0.5, 1e-5)
    expect(cell.translation.z).to.be.closeTo(-5, 1e-5)
    expect(getBounds().minimum[0]).to.be.closeTo(-1, 1e-5)
    expect(getBounds().maximum[2]).to.be.closeTo(-4.45, 1e-5)
    expect(scene.mechanics.beginDrag('Cell')).to.equal(true)
    expect(scene.mechanics.slide('Cell', -0.45, -5)).to.equal(true)
    expect(scene.mechanics.slide('Cell', -2, -5)).to.equal(false)
    scene.mechanics.endDrag()
  })
  it('checks the rotated footprint of upright drag bodies and rejects tilt', async () => {
    const scene = await createScene()
    const box = scene.entities.Cube
    const halfAngle = Math.PI / 8

    box.rotation.set([0, Math.sin(halfAngle), 0, Math.cos(halfAngle)])
    scene.captureSimulationState()
    expect(scene.mechanics.beginDrag('Cube')).to.equal(true)
    // The rotated corner extends beyond the floor even though an unrotated box would fit.
    expect(scene.mechanics.slide('Cube', 0, 2.64)).to.equal(false)
    expect(scene.mechanics.slide('Cube', 0, 2.5)).to.equal(true)
    scene.mechanics.endDrag()
    scene.resetSimulation()
    expect(box.rotation.y).to.be.closeTo(Math.sin(halfAngle), 1e-6)
    box.rotation.set([Math.sin(halfAngle), 0, 0, Math.cos(halfAngle)])
    expect(() => scene.captureSimulationState()).to.throw('upright')
  })
  it('rotates an offset drag collider only once when sweeping against a wall', async () => {
    const scene = await createScene()
    const cube = createMovable(0, 1)

    Object.assign(cube.components.body.volume, { origin: [0, 0, 1] })

    scene.entities.Cube = await Entity.deserialize(cube)

    scene.entities.Cube.rotation.set([0, Math.SQRT1_2, 0, Math.SQRT1_2])
    scene.captureSimulationState()
    expect(scene.mechanics.beginDrag('Cube')).to.equal(true)
    // The local Z offset puts the center one unit closer to the wall on X.
    expect(scene.mechanics.slide('Cube', 0.8, 1)).to.equal(false)
    expect(scene.mechanics.slide('Cube', 0.5, 1)).to.equal(true)
    scene.mechanics.endDrag()
  })
  it('uses the collider center for transport and handles thin drag probes', async () => {
    const scene = await createScene()
    const cell = createMovable(-5, 1)

    Object.assign(cell.components.body.volume, { origin: [3, 0, 0], extents: [0.0009, 0.3, 0.3] })

    scene.entities.Cell = await Entity.deserialize(cell)

    scene.captureSimulationState()
    expect(scene.mechanics.beginDrag('Cell')).to.equal(true)
    expect(scene.mechanics.slide('Cell', -5, -4)).to.equal(true)
    scene.mechanics.endDrag()
    scene.mechanics.beginDrag('Cube')
    scene.mechanics.slide('Cube', 0, 0)
    scene.mechanics.endDrag()
    advance(scene, 1.5)
    expect(scene.entities.Cell.translation.y).to.be.closeTo(2.3, 1e-5)
  })
  it('drives a dynamic box only while held and clears motion on release, cancellation and reset', async () => {
    const scene = await createScene()
    const box = scene.entities.Cube
    const body = Object.values(box.components).find(isBody)!

    body.motionType = 'dynamic'
    scene.entities.Ground = await Entity.deserialize({
      translation: [0, -0.2, 0],
      components: { body: { type: 'body', motionType: 'static', volume: { type: 'cuboid', extents: [4, 0.2, 3] } } }
    })

    scene.captureSimulationState()
    advance(scene, 1)
    expect(scene.mechanics.beginDrag('Cube')).to.equal(true)
    expect(body.isDynamic).to.equal(false)
    expect(body.serialize().motionType).to.equal('dynamic')
    expect(scene.mechanics.slide('Cube', 3, 1)).to.equal(false)
    expect(scene.mechanics.slide('Cube', 1, 1)).to.equal(true)
    scene.update(1 / 60)
    expect(body.linearVelocity.x).to.be.greaterThan(0)
    scene.mechanics.endDrag()
    expect(body.isDynamic).to.equal(true)
    expect(body.linearVelocity.magnitude).to.equal(0)
    expect(body.angularVelocity.magnitude).to.equal(0)
    advance(scene, 0.3)
    expect(box.translation.x).to.be.closeTo(1, 0.001)
    expect(scene.mechanics.beginDrag('Cube')).to.equal(true)
    expect(scene.mechanics.slide('Cube', 0, 1)).to.equal(true)
    scene.mechanics.endDrag(true)
    scene.update(1 / 60)
    expect(body.isDynamic).to.equal(true)
    expect(box.translation.x).to.be.closeTo(0, 0.001)
    expect(scene.mechanics.beginDrag('Cube')).to.equal(true)
    scene.resetSimulation()
    expect(body.isDynamic).to.equal(true)

    box.translation.y = 1

    expect(scene.mechanics.beginDrag('Cube')).to.equal(false)
    advance(scene, 0.2)
    expect(box.translation.y).to.be.lessThan(1)
  })
  it('can lift a box off a dynamic base without letting it cross the edge of the deck', async () => {
    const scene = await createScene()
    const base = scene.entities.Cube
    const top = scene.entities.Cell

    for (const box of [base, top]) {
      Object.values(box.components).find(isBody)!.motionType = 'dynamic'
    }

    top.translation.set([0, 0.9, 1])
    scene.captureSimulationState()
    expect(scene.mechanics.beginDrag('Cell')).to.equal(true)
    expect(scene.mechanics.slide('Cell', -5, 1)).to.equal(false)
    expect(scene.mechanics.slide('Cell', -1, 1)).to.equal(true)
    expect(top.translation.y).to.be.closeTo(0.9, 1e-5)
    scene.mechanics.endDrag()
    scene.update(1 / 60)
    expect(top.translation.y).to.be.lessThan(0.9)
    expect(scene.mechanics.beginDrag('Cell')).to.equal(false)
    scene.resetSimulation()
    expect(scene.mechanics.beginDrag('Cell')).to.equal(true)
    scene.mechanics.endDrag(true)
    expect(scene.mechanics.beginDrag('Cube')).to.equal(true)
    expect(scene.mechanics.slide('Cube', -1, 1)).to.equal(true)
    expect(base.translation.y).to.be.closeTo(0.3, 1e-5)
  })
  it('rejects a dynamic box floating over a gap beside another box', async () => {
    const scene = await createScene()

    for (const box of [scene.entities.Cube, scene.entities.Cell]) {
      Object.values(box.components).find(isBody)!.motionType = 'dynamic'
    }

    scene.entities.Cell.translation.y = 0.9

    expect(() => scene.captureSimulationState()).to.throw('must rest completely')
  })
  it('rejects static drag targets and dynamic transform actuators', async () => {
    const scene = await createScene()
    const cube = Object.values(scene.entities.Cube.components).find(isBody)!
    const lift = Object.values(scene.entities.Lift.components).find(isBody)!

    cube.motionType = 'static'

    expect(() => scene.captureSimulationState()).to.throw('dynamic or kinematic cuboid')

    cube.motionType = 'kinematic'
    lift.motionType = 'dynamic'

    expect(() => scene.captureSimulationState()).to.throw('kinematic cuboid')
  })
  it('pushes dynamic bodies without tunneling or turning them into drag targets', async () => {
    const scene = await createScene()

    scene.entities.Ground = await Entity.deserialize({
      translation: [0, -0.2, 0],
      components: { body: { type: 'body', motionType: 'static', volume: { type: 'cuboid', extents: [4, 0.2, 3] } } }
    })
    scene.entities.Crate = await Entity.deserialize({
      translation: [1, 0.3, 1],
      components: {
        body: { type: 'body', motionType: 'dynamic', mass: 0.6, volume: { type: 'cuboid', extents: [0.3, 0.3, 0.3] } }
      }
    })

    const initialCratePosition = Array.from(scene.entities.Crate.translation)

    scene.captureSimulationState()
    advance(scene, 1)
    expect(scene.mechanics.beginDrag('Crate')).to.equal(false)
    expect(scene.mechanics.beginDrag('Cube')).to.equal(true)
    expect(scene.mechanics.slide('Cube', 1.5, 1)).to.equal(true)
    expect(scene.entities.Cube.translation.x).to.be.lessThan(0.43)

    for (let event = 0; event < 10; event++) {
      expect(scene.mechanics.slide('Cube', 1.5, 1)).to.equal(true)
      expect(scene.entities.Cube.translation.x).to.be.lessThan(0.43)
    }

    scene.update(1 / 60)

    const crate = Object.values(scene.entities.Crate.components).find(isBody)!

    expect(crate.linearVelocity.x).to.be.greaterThan(0)
    expect(scene.entities.Crate.translation.x).to.be.greaterThan(1)
    expect(crate.isSleeping).to.equal(false)
    expect(scene.mechanics.slide('Cube', -0.5, 1)).to.equal(true)
    expect(scene.entities.Cube.translation.x).to.be.closeTo(-0.5, 1e-5)
    scene.mechanics.endDrag()
    advance(scene, 0.3)
    expect(Array.from(scene.entities.Crate.translation).every(Number.isFinite)).to.equal(true)
    expect(scene.entities.Cube.translation.x).to.be.closeTo(-0.5, 1e-5)
    scene.resetSimulation()
    expect(Array.from(scene.entities.Crate.translation)).to.deep.equal(initialCratePosition)
    expect(crate.linearVelocity.magnitude).to.equal(0)
  })
  it('constrains and snaps movement before checking support and collisions', async () => {
    const scene = await createScene()
    const settings = (scene.entities.Cube.components.movable as Mechanism).settings

    if (settings.subtype !== 'drag') {
      throw new Error('Expected drag settings')
    }

    settings.movementAxes = 'x'
    settings.snapStep = 0.5

    const height = scene.entities.Cube.translation.y

    scene.captureSimulationState()
    scene.mechanics.beginDrag('Cube')
    expect(scene.mechanics.slide('Cube', 0.74, -2)).to.equal(true)
    expect(Array.from(scene.entities.Cube.translation)).to.deep.equal([0.5, height, 1])
    expect(scene.mechanics.slide('Cube', 3, -2)).to.equal(false)
    expect(scene.mechanics.slide('Cube', 5, -2)).to.equal(false)
    scene.mechanics.endDrag()
    scene.mechanics.beginDrag('Cube')
    expect(scene.mechanics.slide('Cube', 1.24, -2)).to.equal(true)
    expect(scene.entities.Cube.translation.x).to.equal(1)
    scene.mechanics.endDrag()

    settings.movementAxes = 'z'
    settings.snapStep = 0.5

    scene.captureSimulationState()
    scene.mechanics.beginDrag('Cube')
    expect(scene.mechanics.slide('Cube', -3, 0.26)).to.equal(true)
    expect(Array.from(scene.entities.Cube.translation)).to.deep.equal([1, height, 0.5])

    const detachedSettings = scene.mechanics.getInteraction('Cube')

    detachedSettings.snapStep = 9

    expect(scene.mechanics.getInteraction('Cube').snapStep).to.equal(0.5)
  })
  it('round-trips authored settings without transient state', async () => {
    const component = new Mechanism({ type: 'interaction', subtype: 'drag', mode: 'surface', surfacePath: 'Floor' })
    const serialized = component.serialize()
    const restored = await Mechanism.deserialize(serialized)

    expect(restored.settings).to.deep.equal(component.settings)
    expect(serialized).to.deep.equal({ type: 'mechanism', schemaVersion: 4, settings: component.settings })
  })
  it('requires released accepted objects and debounces plate activation and release', async () => {
    const scene = await createScene()

    scene.mechanics.beginDrag('Cell')
    expect(scene.mechanics.slide('Cell', 0, 0)).to.equal(true)
    scene.mechanics.endDrag()
    advance(scene, 0.3)
    expect(scene.mechanics.getSignal('powered')).to.equal(false)
    scene.mechanics.beginDrag('Cell')
    scene.mechanics.slide('Cell', -2, 1)
    scene.mechanics.endDrag()
    scene.mechanics.beginDrag('Cube')
    expect(scene.mechanics.slide('Cube', 0, 0)).to.equal(true)
    advance(scene, 0.3)
    expect(scene.mechanics.getSignal('powered')).to.equal(false)
    scene.mechanics.endDrag()
    advance(scene, 0.1)
    expect(scene.mechanics.getSignal('powered')).to.equal(false)
    advance(scene, 0.06)
    expect(scene.mechanics.getSignal('powered')).to.equal(true)
    scene.mechanics.beginDrag('Cube')
    advance(scene, 0.11)
    expect(scene.mechanics.getSignal('powered')).to.equal(false)
  })
  it('honors both collision masks before sweeping or pushing during a drag', async () => {
    const scene = await createScene()
    const { entities, mechanics } = scene
    const cube = Object.values(entities.Cube.components).find(isBody)!
    const wall = Object.values(entities.Wall.components).find(isBody)!
    const cell = Object.values(entities.Cell.components).find(isBody)!

    wall.volume.collisionGroup = 2
    cell.volume.collisionMask = 2
    cell.motionType = 'dynamic'
    cube.volume.collisionMask = 1

    scene.captureSimulationState()
    expect(mechanics.beginDrag('Cube')).to.equal(true)
    expect(mechanics.slide('Cube', 3, 1)).to.equal(true)
    expect(entities.Cube.translation.x).to.equal(3)
    expect(mechanics.slide('Cube', -3, 1)).to.equal(true)
    expect(entities.Cube.translation.x).to.equal(-3)
    expect(mechanics.slide('Cube', 0, 1)).to.equal(true)

    cube.volume.collisionMask = 3

    expect(mechanics.slide('Cube', 3, 1)).to.equal(false)
  })
  it('slides along a wall across repeated pointer moves and stops at the next obstacle', async () => {
    const scene = await createScene()

    scene.entities.Return = await Entity.deserialize({
      translation: [1.6, 0.5, -1],
      components: {
        body: { type: 'body', motionType: 'static', volume: { type: 'cuboid', extents: [0.45, 0.5, 0.05] } }
      }
    })

    scene.captureSimulationState()

    const { mechanics, entities } = scene

    expect(mechanics.beginDrag('Cube')).to.equal(true)

    for (let step = 1; step <= 20; step++) {
      expect(mechanics.slide('Cube', 3, 1 - step / 20)).to.equal(true)
      expect(entities.Cube.translation.x).to.be.closeTo(1.65, 0.002)
      expect(entities.Cube.translation.z).to.be.closeTo(1 - step / 20, 0.001)
    }

    mechanics.slide('Cube', 3, -2)
    expect(entities.Cube.translation.z).to.be.at.least(-0.652)
    expect(entities.Cube.translation.x).to.be.at.most(1.652)
    expect(mechanics.slide('Cube', 0, 0)).to.equal(true)
  })
  it('lets an overlapping drag escape without crossing the blocker or another wall', async () => {
    const scene = await createScene()

    scene.entities.Cell.translation.x = -0.55

    scene.captureSimulationState()

    const { mechanics, entities } = scene

    expect(mechanics.beginDrag('Cube')).to.equal(true)
    expect(mechanics.slide('Cube', -1.5, 1)).to.equal(false)
    expect(mechanics.slide('Cube', 3, 1)).to.equal(false)
    expect(entities.Cube.translation.x).to.equal(0)
    expect(mechanics.slide('Cube', 0.02, 1)).to.equal(true)
    expect(mechanics.slide('Cube', 0.8, 1)).to.equal(true)
    expect(mechanics.slide('Cube', -1.5, 1)).to.equal(false)
  })
  it('keeps a cylindrical tap target round while turning and restricts dragging to boxes', async () => {
    const scene = await createScene()
    const body = { type: 'body', motionType: 'kinematic', volume: { type: 'cylinder', radius: 0.55, height: 0.6 } }

    scene.entities.Rotor = await Entity.deserialize({
      translation: [-0.9, 0.3, 1],
      components: {
        body,
        turn: createMechanism({ type: 'interaction', subtype: 'tap' }),
        rotate: createMechanism({
          type: 'actuator',
          subtype: 'transform',
          source: signal('Rotor', 'turn'),
          offset: [0, 0, 0],
          yawOffset: 45,
          activationDuration: 0.1
        })
      }
    })

    scene.captureSimulationState()
    expect(scene.mechanics.tap('Rotor')).to.equal(true)
    advance(scene, 0.2)
    expect(scene.mechanics.beginDrag('Cube')).to.equal(true)
    expect(scene.mechanics.slide('Cube', 0, -1)).to.equal(true)
    scene.mechanics.endDrag()
    scene.resetSimulation()

    const movable = createMovable(0, 1)

    scene.entities.Cube = await Entity.deserialize({ ...movable, components: { ...movable.components, body } })

    expect(() => scene.captureSimulationState()).to.throw('dynamic or kinematic cuboid body')
  })
  it('blocks fast drags through thin walls, across gaps, and onto elevated platforms', async () => {
    const scene = await createScene()

    scene.mechanics.beginDrag('Cube')
    expect(scene.mechanics.slide('Cube', 3, 1)).to.equal(false)
    expect(scene.mechanics.slide('Cube', -2, -6)).to.equal(false)
    expect(scene.entities.Cube.translation.xyz).to.deep.equal([0, Math.fround(0.3), 1])
    expect(scene.mechanics.slide('Cube', NaN, 1)).to.equal(false)
  })
  it('carries a cell on a powered lift, latches an application signal, and restores the entire level', async () => {
    const scene = await createScene()

    scene.mechanics.beginDrag('Cell')
    expect(scene.mechanics.slide('Cell', -2, -4)).to.equal(true)
    scene.mechanics.endDrag()
    scene.mechanics.beginDrag('Cube')
    expect(scene.mechanics.slide('Cube', 0, 0)).to.equal(true)
    scene.mechanics.endDrag()
    advance(scene, 2)
    expect(scene.entities.Cell.translation.y).to.be.closeTo(2.3, 1e-5)
    expect(scene.mechanics.getSignal('completion')).to.equal(true)
    expect(scene.mechanics.beginDrag('Cell')).to.equal(true)
    scene.resetSimulation()
    expect(scene.mechanics.getSignal('completion')).to.equal(false)
    expect(scene.entities.Cell.translation.xyz).to.deep.equal([-2, Math.fround(0.3), 1])
    expect(scene.entities.Lift.translation.y).to.be.closeTo(-0.2, 1e-5)
    expect(scene.mechanics.beginDrag('Cell')).to.equal(true)
  })
  it('rejects broken authored references', async () => {
    try {
      await Scene.deserialize({ entities: { Cell: createMovable(0, 0) } })
      expect.fail('Expected missing support to fail')
    } catch (error) {
      expect(String(error)).to.contain("'Floor' must have a support")
    }
  })
})

const createCondition = (operation: 'all' | 'any' | 'not', inputs: SignalReference[], isLatched = false) =>
  createMechanism({
    type: 'condition',
    subtype: 'signal',
    operation,
    inputs,
    isLatched,
    activationDelay: 0,
    releaseDelay: 0
  })

const createDetectionScene = (test: PresenceSensor['test'], x = 0.8, minimumCount = 1) =>
  Scene.deserialize({
    gravity: [0, 0, 0],
    signals: { occupied: signal('Detector', 'sensor') },
    entities: {
      Ball: {
        translation: [x, 0, 0],
        components: { body: { type: 'body', motionType: 'dynamic', volume: { type: 'sphere', radius: 0.5 } } }
      },
      Detector: {
        components: {
          sensor: createMechanism({
            ...createSensor(['Ball'], [0.5, 0.5, 0.5]),
            test,
            minimumCount,
            isReleaseRequired: false,
            isSupportRequired: false,
            activationDelay: 0,
            releaseDelay: 0
          })
        }
      }
    }
  })

describe('General signals', () => {
  it('pulses once per impact and suppresses light contacts and rebounds during cooldown', async () => {
    const settings = { type: 'sensor', subtype: 'impact', minimumSpeed: 1, cooldown: 0.2 } as const
    const scene = await Scene.deserialize({
      entities: {
        Crate: {
          components: {
            body: { type: 'body', motionType: 'dynamic', volume: { type: 'sphere', radius: 0.3 } },
            hit: createMechanism(settings)
          }
        }
      }
    })
    const body = Object.values(scene.entities.Crate.components).find(isBody)!
    const step = (speed: number) => {
      body.impactSpeed = speed

      scene.mechanics.update(0.05)

      return scene.mechanics.readSignal(signal('Crate', 'hit'))
    }

    expect([step(0.1), step(1), step(2), step(0), step(2), step(2)]).to.deep.equal([
      false,
      true,
      false,
      false,
      false,
      true
    ])
    scene.mechanics.reset()
    expect(step(1)).to.equal(true)
    expect(() => new Mechanism({ ...settings, minimumSpeed: 0 })).to.throw()
    expect(() => new Mechanism({ ...settings, cooldown: -1 })).to.throw()
  })
  it('detects dynamic bodies with overlap, center, foot point, and containment tests', async () => {
    for (const [test, x, isExpected] of [
      ['overlap', 0.8, true],
      ['center', 0.8, false],
      ['contained', 0.1, false],
      ['contained', 0, true],
      ['footPoint', 0, true],
      ['overlap', 2, false]
    ] as const) {
      const scene = await createDetectionScene(test, x)

      scene.mechanics.update(1 / 60)
      expect(scene.mechanics.getSignal('occupied'), test).to.equal(isExpected)
    }

    const scene = await createDetectionScene('overlap', 0, 2)

    scene.mechanics.update(1 / 60)
    expect(scene.mechanics.getSignal('occupied')).to.equal(false)
  })
  it('orders chained condition independently of component order and latches until reset', async () => {
    const scene = await createDetectionScene('center', 0)
    const entity = scene.entities.Detector

    entity.components.latched = new Mechanism({
      type: 'condition',
      subtype: 'signal',
      operation: 'all',
      inputs: [signal('Detector', 'either'), signal('Detector', 'sensor')],
      isLatched: true,
      activationDelay: 0.2,
      releaseDelay: 0
    })
    entity.components.either = await Mechanism.deserialize(
      createCondition('any', [signal('Detector', 'sensor'), signal('Detector', 'inverted')])
    )
    entity.components.inverted = await Mechanism.deserialize(createCondition('not', [signal('Detector', 'sensor')]))

    scene.captureSimulationState()
    scene.mechanics.update(0.1)
    expect(scene.mechanics.readSignal(signal('Detector', 'latched'))).to.equal(false)
    scene.mechanics.update(0.1)
    expect(scene.mechanics.readSignal(signal('Detector', 'latched'))).to.equal(true)
    expect(scene.mechanics.readSignal(signal('Detector', 'inverted'))).to.equal(false)

    scene.entities.Ball.translation.x = 3

    scene.entities.Ball.updateTransform()
    scene.mechanics.update(0.1)
    expect(scene.mechanics.readSignal(signal('Detector', 'inverted'))).to.equal(true)
    expect(scene.mechanics.readSignal(signal('Detector', 'latched'))).to.equal(true)
    expect(scene.mechanics.getSignal('missing')).to.equal(undefined)
    scene.resetSimulation()
    expect(scene.mechanics.readSignal(signal('Detector', 'latched'))).to.equal(false)
  })
  it('drops obsolete signal bindings when a scene is rebound', async () => {
    const scene = await createDetectionScene('center', 0)

    delete scene.entities.Detector.components.sensor
    expect(() => scene.captureSimulationState()).to.throw('Missing active output')
  })
  it('rejects signal cycles, missing components, and invalid output names', async () => {
    const scene = await createDetectionScene('center')

    scene.entities.Detector.components.loop = await Mechanism.deserialize(
      createCondition('all', [signal('Detector', 'loop')])
    )

    expect(() => scene.captureSimulationState()).to.throw('Signal cycle')
    delete scene.entities.Detector.components.loop
    scene.entities.Detector.components.broken = await Mechanism.deserialize(
      createCondition('all', [signal('Detector', 'missing')])
    )

    expect(() => scene.captureSimulationState()).to.throw('Missing active output')
    expect(() =>
      scene.mechanics.readSignal({ ...signal('Detector', 'sensor'), output: 'other' } as unknown as SignalReference)
    ).to.throw('Signal reference')
  })
  it('rejects old contracts and invalid authoring settings', async () => {
    for (const definition of [
      { type: 'mechanism', schemaVersion: 1, settings: { type: 'plate' } },
      { type: 'mechanism', schemaVersion: 2, settings: { type: 'supportSurface', halfSize: [1, 1], height: 0 } },
      createMechanism({ ...createSensor(['Ball'], [1, 1, 1]), minimumCount: 1.5 }),
      createCondition('not', [signal('Detector', 'sensor'), signal('Detector', 'sensor')]),
      { type: 'mechanism', schemaVersion: 4, settings: { type: 'region', extents: [1, 1, 1] } }
    ]) {
      let didReject = false

      try {
        await Mechanism.deserialize(definition)
      } catch {
        didReject = true
      }

      expect(didReject).to.equal(true)
    }
  })
})
describe('mechanics inspection', () => {
  it('reports the actual held exclusion, pending timer and connected output without changing state', async () => {
    const scene = await createScene()
    const findSensor = () =>
      scene.mechanics.inspect().components.find(({ path, name }) => path === 'Plate' && name === 'sensor')!

    scene.mechanics.beginDrag('Cube')
    expect(scene.mechanics.slide('Cube', 0, 0)).to.equal(true)
    scene.stepSimulation()
    expect(findSensor().sensor!.candidates[0]).to.include({
      isInside: true,
      isHeld: true,
      isSupported: true,
      isCounted: false
    })
    expect(findSensor().sensor!.count).to.equal(0)
    scene.mechanics.endDrag()
    scene.stepSimulation()
    expect(findSensor().sensor!.count).to.equal(1)
    expect(findSensor().signal!.remaining).to.be.closeTo(0.15 - scene.fixedTimeStep, 1e-6)
    expect(findSensor().signal!.isDesired).to.equal(true)
    expect(findSensor().signal!.isActive).to.equal(false)

    const snapshot = scene.mechanics.inspect()
    const sensor = snapshot.components.find(({ path, name }) => path === 'Plate' && name === 'sensor')!

    sensor.settings.type = 'support'
    sensor.sensor!.candidates[0].isCounted = false
    sensor.bounds!.minimum[0] = 999

    expect(findSensor().settings.type).to.equal('sensor')
    expect(findSensor().sensor!.candidates[0].isCounted).to.equal(true)
    expect(scene.mechanics.inspect().tick).to.equal(snapshot.tick)

    for (let tick = 0; tick < 10; tick++) {
      scene.stepSimulation()
    }

    expect(findSensor().signal!.isActive).to.equal(true)

    const lift = scene.mechanics.inspect().components.find(({ path, name }) => path === 'Lift' && name === 'mover')!

    expect(lift.inputs[0].isActive).to.equal(true)
    expect(lift.motion!.progress).to.be.greaterThan(0)
    expect(lift.motion!.target[1]).to.be.closeTo(1.8, 1e-6)
  })
  it('steps exactly once, ignores accumulated time and stays frozen between steps', async () => {
    const scene = await createScene()

    scene.update(scene.fixedTimeStep * 0.8)

    const initialTick = scene.mechanics.inspect().tick

    scene.stepSimulation()
    expect(scene.mechanics.inspect().tick).to.equal(initialTick + 1)
    scene.update(0, false)
    scene.update(0, false)
    expect(scene.mechanics.inspect().tick).to.equal(initialTick + 1)
    scene.stepSimulation()
    expect(scene.mechanics.inspect().tick).to.equal(initialTick + 2)
    scene.resetSimulation()
    expect(scene.mechanics.inspect().tick).to.equal(0)
    expect(
      scene.mechanics.inspect().components.every((component) => !component.sensor && !component.signal?.isActive)
    ).to.equal(true)
  })
  it('reports failed support movement and clears the reason after a successful drag', async () => {
    const scene = await createScene()
    const findDrag = () =>
      scene.mechanics
        .inspect()
        .components.find(({ path, settings }) => path === 'Cube' && settings.type === 'interaction')!

    scene.mechanics.beginDrag('Cube')
    expect(scene.mechanics.slide('Cube', 10, 0)).to.equal(false)
    expect(findDrag().blockedReason).to.equal('unsupported')
    expect(findDrag().supportPath).to.equal('Floor')
    expect(scene.mechanics.slide('Cube', 1, 1)).to.equal(true)
    expect(findDrag().blockedReason).to.equal(undefined)
    expect(findDrag().footPoint).to.deep.equal([1, 0, 1])
  })
})
describe('latched signal inspection', () => {
  it('distinguishes the latched output from a condition that has become false', async () => {
    const scene = await createScene()
    const settings = (scene.entities.Plate.components.power as Mechanism).settings

    if (settings.subtype !== 'signal') {
      throw new Error('Expected signal condition')
    }

    settings.isLatched = true

    scene.captureSimulationState()
    scene.mechanics.beginDrag('Cube')
    scene.mechanics.slide('Cube', 0, 0)
    scene.mechanics.endDrag()
    scene.mechanics.update(0.2)
    scene.mechanics.beginDrag('Cube')
    scene.mechanics.slide('Cube', 0, 1)
    scene.mechanics.endDrag()
    scene.mechanics.update(0.2)

    const condition = scene.mechanics
      .inspect()
      .components.find(({ path, name }) => path === 'Plate' && name === 'power')!

    expect(condition.inputs[0].isActive).to.equal(false)
    expect(condition.signal).to.include({ isActive: true, isDesired: false, isLatched: true, remaining: 0 })
  })
})
describe('signal history', () => {
  it('records short pulses between inspections with simulation timestamps and detached snapshots', async () => {
    const scene = await createDetectionScene('center', 0)
    const runtime = scene.mechanics

    expect(runtime.inspectSignalHistory().frames).to.deep.equal([])
    runtime.setSignalRecording(true)
    runtime.update(0.01)

    scene.entities.Ball.translation.x = 3

    scene.entities.Ball.updateTransform()

    const body = Object.values(scene.entities.Ball.components).find((component) => component.type === 'body')!

    body.update(scene.entities.Ball, 0)
    runtime.update(0.01)

    const history = runtime.inspectSignalHistory()

    expect(history.frames.map((frame) => frame.signals[0].isActive)).to.deep.equal([false, true, false])
    expect(history.frames.map((frame) => frame.tick)).to.deep.equal([0, 1, 2])
    expect(history.time).to.be.closeTo(0.02, 1e-8)

    history.frames[1].signals[0].isActive = false

    expect(runtime.inspectSignalHistory().frames[1].signals[0].isActive).to.equal(true)
    expect(JSON.stringify(scene.serialize())).not.to.contain('droppedFrames')
  })
  it('bounds capture, preserves stopped history, and clears on reset and rebinding', async () => {
    const scene = await createScene()
    const runtime = scene.mechanics

    runtime.setSignalRecording(true)

    for (let step = 0; step < 300; step++) {
      runtime.beginDrag('Cube')
      runtime.slide('Cube', 0, step % 2 ? 1 : 0)
      runtime.endDrag()
      runtime.update(0.2)
    }

    const history = runtime.inspectSignalHistory()

    expect(history.frames).to.have.length(256)
    expect(history.droppedFrames).to.be.greaterThan(0)
    runtime.setSignalRecording(false)
    runtime.update(1)
    expect(runtime.inspectSignalHistory().frames).to.deep.equal(history.frames)
    expect(runtime.inspectSignalHistory().time).to.equal(history.time)
    runtime.clearSignalHistory()
    expect(runtime.inspectSignalHistory().frames).to.have.length(0)
    runtime.setSignalRecording(true)
    expect(runtime.inspectSignalHistory().frames).to.have.length(1)
    scene.resetSimulation()
    expect(runtime.inspectSignalHistory()).to.include({ isRecording: true, tick: 0, time: 0, droppedFrames: 0 })
    expect(runtime.inspectSignalHistory().frames).to.have.length(1)
    scene.captureSimulationState()
    expect(
      runtime
        .inspectSignalHistory()
        .frames[0].signals.every((signal) => signal.isActive === (signal.output === 'inactive'))
    ).to.equal(true)
  })
  it('records pending conditions and latches separately from output transitions', async () => {
    const scene = await createScene()
    const runtime = scene.mechanics

    const condition = (scene.entities.Plate.components.power as Mechanism).settings

    if (condition.subtype !== 'signal') {
      throw new Error('Expected condition mechanic')
    }

    condition.isLatched = true

    scene.captureSimulationState()
    runtime.setSignalRecording(true)
    runtime.beginDrag('Cube')
    runtime.slide('Cube', 0, 0)
    runtime.endDrag()
    runtime.update(0.05)

    const pending = runtime
      .inspectSignalHistory()
      .frames.at(-1)!
      .signals.find((signal) => signal.path === 'Plate' && signal.name === 'sensor')!

    expect(pending).to.include({ isDesired: true, isActive: false, isLatched: false })
    runtime.update(0.1)
    expect(
      runtime
        .inspectSignalHistory()
        .frames.at(-1)!
        .signals.find((signal) => signal.name === 'sensor')!.isActive
    ).to.equal(true)
    runtime.beginDrag('Cube')
    runtime.slide('Cube', 0, 1)
    runtime.endDrag()
    runtime.update(0.2)

    const latched = runtime
      .inspectSignalHistory()
      .frames.at(-1)!
      .signals.find((signal) => signal.name === 'power')!

    expect(latched).to.include({ isActive: true, isDesired: false, isLatched: true })
    expect(runtime.inspect().outputs).to.deep.equal(scene.signals)
  })
})
describe('Actuator transitions', () => {
  it('reverses light and material transitions from the current time and restores authored values', async () => {
    const scene = await createScene()
    const components = scene.entities.Wall.components
    const light = new Light()
    const model = new Model({ materials: { Rim: new Material() } })
    const source = signal('Plate', 'sensor')

    light.intensity = 8
    light.range = 12
    light.coneAngle = 80
    light.coneFalloff = 16

    light.color.set([0, 0.5, 1])

    components.light = light
    components.mesh = model
    components.lamp = new Mechanism({
      type: 'actuator',
      subtype: 'light',
      source,
      activationDuration: 1,
      easing: 'easeIn',
      activeIntensity: 0,
      activeRange: 4,
      activeColor: [1, 0.5, 0],
      activeConeAngle: 40,
      activeConeFalloff: 0
    })
    components.glow = new Mechanism({
      type: 'actuator',
      subtype: 'material',
      source,
      material: 'Rim',
      activationDuration: 1,
      easing: 'easeOut',
      activeEmissionMultiplier: 5,
      emissionSweep: { color: [0.5, 0.25, 1], intensity: 4, center: 0.75, width: 0.125 },
      activeBaseColor: [0, 1, 0],
      activeMetallic: 1,
      activeRoughness: 0
    })

    scene.captureSimulationState()

    const runtime = scene.mechanics

    runtime.beginDrag('Cube')
    runtime.slide('Cube', 0, 0)
    runtime.endDrag()
    runtime.update(0.5)
    expect(light).to.include({ intensity: 6, range: 10, coneAngle: 70, coneFalloff: 12 })
    expect(Array.from(light.color)).to.deep.equal([0.25, 0.5, 0.75])
    expect(model.materialOverrides.get('Rim')).to.include({ blendWeight: 0.75, emissionMultiplier: 4 })
    expect(Array.from(model.materialOverrides.get('Rim')!.emissionSweep!)).to.deep.equal([2, 1, 4, 0.125])
    expect(model.materialOverrides.get('Rim')!.sweepCenter).to.equal(0.75)
    runtime.update(0)
    expect(light.intensity).to.equal(6)
    runtime.beginDrag('Cube')
    runtime.update(0.25)
    expect(light.intensity).to.equal(7.5)
    expect(model.materialOverrides.get('Rim')).to.include({ blendWeight: 0.4375, emissionMultiplier: 2.75 })
    expect(model.materialOverrides.get('Rim')!.emissionSweep![3]).to.equal(0)
    runtime.endDrag()
    runtime.update(1)
    expect(light.intensity).to.equal(0)
    expect(model.materialOverrides.get('Rim')).to.include({ blendWeight: 1, emissionMultiplier: 5 })
    expect(model.materialOverrides.get('Rim')!.emissionSweep![3]).to.equal(0)
    runtime.beginDrag('Cube')
    runtime.update(1)
    expect(light.intensity).to.equal(8)
    expect(model.materialOverrides.size).to.equal(0)
    runtime.endDrag()
    runtime.update(0.5)
    scene.resetSimulation()
    expect(light.intensity).to.equal(8)
    expect(model.materialOverrides.size).to.equal(0)
  })
  it('carries a supported cell through an eased lift reversal and a linear glow', async () => {
    const scene = await createScene()
    const components = scene.entities.Lift.components
    const model = new Model({ materials: { Rim: new Material() } })
    const source = signal('Plate', 'power')

    components.mover = new Mechanism({
      type: 'actuator',
      subtype: 'transform',
      source,
      offset: [0, 2, 0],
      activationDuration: 1,
      easing: 'easeInOut'
    })
    components.mesh = model
    components.glow = new Mechanism({
      type: 'actuator',
      subtype: 'material',
      source,
      material: 'Rim',
      activationDuration: 1,
      activeEmissionMultiplier: 3
    })

    scene.captureSimulationState()

    const runtime = scene.mechanics

    runtime.beginDrag('Cell')
    runtime.slide('Cell', -2, -4)
    runtime.endDrag()
    runtime.beginDrag('Cube')
    runtime.slide('Cube', 0, 0)
    runtime.endDrag()
    runtime.update(0.25)
    expect(scene.entities.Cell.translation.y).to.be.closeTo(0.6125, 1e-5)
    expect(model.materialOverrides.get('Rim')?.emissionMultiplier).to.equal(1.5)
    runtime.update(0.25)
    expect(scene.entities.Cell.translation.y).to.be.closeTo(1.3, 1e-5)
    runtime.beginDrag('Cube')
    runtime.update(0.25)
    expect(scene.entities.Cell.translation.y).to.be.closeTo(0.6125, 1e-5)
    runtime.update(0.25)
    expect(scene.entities.Cell.translation.y).to.be.closeTo(0.3, 1e-5)
    expect(model.materialOverrides.size).to.equal(0)
  })
})
describe('Light actuators', () => {
  it('restores original spot properties after activation, reset and rebind on a rotated child', async () => {
    const scene = await createScene()
    const lamp = new Entity()
    const light = new Light()

    lamp.rotation.set([0.5, 0.5, 0.5, 0.5])
    light.color.set([0, 0.25, 1])

    light.intensity = 7
    light.range = 12
    light.coneAngle = 80
    light.coneFalloff = 15
    lamp.components.light = light
    lamp.components.effect = new Mechanism({
      type: 'actuator',
      subtype: 'light',
      source: signal('Plate', 'sensor'),
      activeColor: [1, 0, 0],
      activeRange: 3,
      activeConeAngle: 40,
      activeConeFalloff: 0
    })
    scene.entities.Lift.children.Lamp = lamp

    scene.captureSimulationState()

    const checkOriginal = () => {
      expect(Array.from(light.color)).to.deep.equal([0, 0.25, 1])
      expect(light).to.include({ intensity: 7, range: 12, coneAngle: 80, coneFalloff: 15 })
    }

    checkOriginal()
    scene.mechanics.beginDrag('Cube')
    scene.mechanics.slide('Cube', 0, 0)
    scene.mechanics.endDrag()
    advance(scene, 1)
    expect(Array.from(light.color)).to.deep.equal([1, 0, 0])
    expect(light).to.include({ intensity: 7, range: 3, coneAngle: 40, coneFalloff: 0 })
    expect(light.shadowCamera.fieldOfView).to.equal(40)
    scene.mechanics.beginDrag('Cube')
    scene.mechanics.slide('Cube', 0, 1)
    scene.mechanics.endDrag()
    advance(scene, 0.5)
    checkOriginal()
    expect(light.shadowCamera.fieldOfView).to.equal(80)
    scene.resetSimulation()
    checkOriginal()
    scene.mechanics.beginDrag('Cube')
    scene.mechanics.slide('Cube', 0, 0)
    scene.mechanics.endDrag()
    advance(scene, 1)
    expect(light.range).to.equal(3)
    delete lamp.components.effect
    scene.captureSimulationState()
    checkOriginal()
  })
  it('accepts zero active intensity and restores the original intensity on reset', async () => {
    const scene = await createScene()
    const light = new Light()

    light.lightType = 'point'
    light.intensity = 7
    scene.entities.Wall.components.light = light
    scene.entities.Wall.components.effect = new Mechanism({
      type: 'actuator',
      subtype: 'light',
      source: signal('Plate', 'sensor'),
      activeIntensity: 0,
      activeRange: 4
    })

    scene.captureSimulationState()
    expect(light.intensity).to.equal(7)
    scene.mechanics.beginDrag('Cube')
    scene.mechanics.slide('Cube', 0, 0)
    scene.mechanics.endDrag()
    advance(scene, 1)
    expect(light.intensity).to.equal(0)
    expect(light.range).to.equal(4)
    scene.resetSimulation()
    expect(light.intensity).to.equal(7)
    expect(light.range).to.equal(6)
  })
  it('rejects incompatible light types and invalid cone combinations including inherited values', async () => {
    const scene = await createScene()
    const light = new Light()
    const components = scene.entities.Wall.components
    const settings = { type: 'actuator', subtype: 'light', source: signal('Plate', 'sensor') } as const

    components.light = light
    light.lightType = 'directional'
    components.effect = new Mechanism({ ...settings, activeRange: 2 })

    expect(() => scene.captureSimulationState()).to.throw('requires a point or spot light')

    light.lightType = 'point'
    components.effect = new Mechanism({ ...settings, activeConeFalloff: 0 })

    expect(() => scene.captureSimulationState()).to.throw('require a spot light')

    light.lightType = 'spot'
    components.effect = new Mechanism({ ...settings, activeConeAngle: 5 })

    expect(() => scene.captureSimulationState()).to.throw('falloff must not exceed')
    expect(() => new Mechanism({ ...settings, activeConeAngle: 30, activeConeFalloff: 31 })).to.throw(
      'falloff must not exceed'
    )
  })
})
describe('Material actuators', () => {
  const createGlow = (material: string) =>
    new Mechanism({
      type: 'actuator',
      subtype: 'material',
      material,
      source: signal('Plate', 'sensor'),
      activeEmissionMultiplier: 4,
      activeBaseColor: [1, 0.5, 0],
      activeEmissionColor: [0, 0, 0],
      activeRoughness: 0,
      activeMetallic: 1
    })

  it('isolates emission on a moving child and clears the override on reset and rebind', async () => {
    const scene = await createScene()
    const rim = new Material()
    const strip = new Entity()
    const model = new Model({ materials: { Rim: rim, Frame: new Material() } })
    const other = new Model({ materials: { Rim: rim } })

    strip.components.mesh = model
    strip.components.glow = createGlow('Rim')
    strip.translation.y = 0.25
    scene.entities.Lift.children.Strip = strip
    scene.entities.Wall.components.mesh = other

    scene.captureSimulationState()
    expect(model.materialOverrides.has('Rim')).to.equal(false)
    scene.mechanics.beginDrag('Cube')
    scene.mechanics.slide('Cube', 0, 0)
    scene.mechanics.endDrag()
    advance(scene, 1.5)

    const inspection = scene.mechanics.inspect().components.find((entry) => entry.path === 'Lift/Strip')!

    expect(inspection.inputs[0].isActive).to.equal(true)
    expect(inspection.position[1]).to.be.closeTo(2.05, 1e-5)
    expect(inspection.emissionMultiplier).to.equal(4)
    expect(model.materialOverrides.get('Rim')?.emissionMultiplier).to.equal(4)

    const overrides = model.materialOverrides.get('Rim')!

    expect(Array.from(overrides.baseColor!)).to.deep.equal([1, 0.5, 0])
    expect(overrides.roughness).to.equal(0)
    expect(overrides.metallic).to.equal(1)
    expect(Array.from(overrides.emissionColor!)).to.deep.equal([0, 0, 0])
    expect(model.materialOverrides.has('Frame')).to.equal(false)
    expect(other.materialOverrides.size).to.equal(0)
    expect(model.serialize()).not.to.have.property('materialOverrides')
    scene.resetSimulation()
    expect(model.materialOverrides.has('Rim')).to.equal(false)
    expect(
      scene.mechanics.inspect().components.find((entry) => entry.path === 'Lift/Strip')?.emissionMultiplier
    ).to.equal(1)
    scene.mechanics.beginDrag('Cube')
    scene.mechanics.slide('Cube', 0, 0)
    scene.mechanics.endDrag()
    advance(scene, 1)
    expect(model.materialOverrides.has('Rim')).to.equal(true)
    delete strip.components.glow

    scene.captureSimulationState()
    expect(model.materialOverrides.size).to.equal(0)
  })
  it('requires a material on the owning entity and rejects conflicting actuators', async () => {
    const scene = await createScene()
    const components = scene.entities.Plate.components

    components.glow = createGlow('Rim')

    expect(() => scene.captureSimulationState()).to.throw("requires material 'Rim'")

    components.mesh = new Model({ materials: { Rim: new Material(), Panel: new Material() } })
    components.other = createGlow('Rim')

    expect(() => scene.captureSimulationState()).to.throw('Duplicate actuator/material/Rim')

    components.other = createGlow('Panel')

    scene.captureSimulationState()
  })
})
describe('Sequenced mechanisms', () => {
  const button = (x: number) => ({
    translation: [x, 0, 5],
    components: {
      body: createMovable(0, 0).components.body,
      tap: createMechanism({ type: 'interaction', subtype: 'tap' })
    }
  })

  const at = (entityPath: string, mechanic: string, output: SignalReference['output']): SignalReference => ({
    entityPath,
    mechanic,
    output
  })

  const target = (name: string, yawOffset: number) => ({
    name,
    yawOffset,
    offset: [0, 0, 0] as [number, number, number],
    source: signal(name, 'tap')
  })

  const arm = () =>
    createMechanism({
      type: 'actuator',
      subtype: 'transform',
      activationDuration: 0.5,
      targets: [target('Left', 90), target('Right', -90)]
    })

  it('holds a selected pose on conflicting inputs and times a half turn as two quarter turns', async () => {
    const scene = await Scene.deserialize({
      entities: { Left: button(-2), Right: button(2), Pivot: { components: { arm: arm() } } }
    })
    const state = (output: SignalReference['output']) => scene.mechanics.readSignal(at('Pivot', 'arm', output))

    expect(state('inactive')).to.equal(true)
    expect(state('atTarget')).to.equal(true)
    scene.mechanics.tap('Left')
    advance(scene, 0.25)
    expect(state('transition')).to.equal(true)
    scene.mechanics.tap('Right')
    advance(scene, 0.25)
    expect(state('target:Left')).to.equal(true)
    scene.mechanics.tap('Left')
    advance(scene, 0.5)
    expect(state('atTarget')).to.equal(false)
    expect(scene.entities.Pivot.rotation.y).to.be.closeTo(0, 0.001)
    advance(scene, 0.5)
    expect(state('target:Right')).to.equal(true)
    scene.mechanics.tap('Right')
    advance(scene, 0.5)
    expect(state('inactive')).to.equal(true)
  })
  it('publishes actuator feedback one step later regardless of declaration order, including reset', async () => {
    const start = signal('Button', 'tap')
    const go = at('Control', 'cycle', 'step:Go')
    const done = at('Control', 'cycle', 'completed')

    for (const isReverse of [true, false]) {
      const components = {
        Control: {
          components: {
            cycle: createMechanism({
              type: 'condition',
              subtype: 'sequence',
              initialStep: 'Idle',
              steps: [
                { name: 'Idle', transitions: [{ target: 'Go', source: start }] },
                { name: 'Go', transitions: [{ target: 'Done', source: at('Platform', 'move', 'target:Up') }] },
                { name: 'Done', transitions: [] }
              ]
            })
          }
        },
        Platform: {
          components: {
            move: createMechanism({
              type: 'actuator',
              subtype: 'transform',
              targets: [{ name: 'Up', source: go, offset: [0, 1, 0] }]
            })
          }
        }
      }
      const entries = Object.entries(components)
      const scene = await Scene.deserialize({
        entities: { Button: button(0), ...Object.fromEntries(isReverse ? entries.reverse() : entries) }
      })
      const m = scene.mechanics

      m.tap('Button')
      m.update(1 / 60)
      expect(m.readSignal(go)).to.equal(false)
      m.update(0)
      expect(m.readSignal(go)).to.equal(false)
      m.update(1 / 60)
      expect(m.readSignal(go)).to.equal(true)
      expect(scene.entities.Platform.translation.y).to.equal(1)
      expect(m.readSignal(done)).to.equal(false)
      m.update(1 / 60)
      expect(m.readSignal(done)).to.equal(true)
      expect(scene.entities.Platform.translation.y).to.equal(0)
      scene.resetSimulation()
      m.tap('Button')
      m.update(1 / 60)
      scene.resetSimulation()
      m.update(1 / 60)
      expect(m.readSignal(at('Control', 'cycle', 'step:Idle'))).to.equal(true)
    }
  })
  it('captures only the nearest eligible body, follows a moving parent and releases in place', async () => {
    const load = (x: number) => ({ translation: [x, 0, 0], components: { body: createMovable(0, 0).components.body } })
    const scene = await Scene.deserialize({
      entities: {
        Power: button(-2),
        Move: button(2),
        A: load(0.05),
        B: load(0.9),
        Crane: {
          components: {
            move: createMechanism({
              type: 'actuator',
              subtype: 'transform',
              source: signal('Move', 'tap'),
              offset: [0, 2, 0]
            })
          },
          children: {
            Anchor: {
              components: {
                magnet: createMechanism({
                  type: 'actuator',
                  subtype: 'magnet',
                  source: signal('Power', 'tap'),
                  acceptedPaths: ['B', 'A'],
                  captureDistance: 1
                })
              }
            }
          }
        }
      }
    })
    const m = scene.mechanics

    m.tap('Power')
    m.update(1 / 60)
    expect(m.readSignal(signal('Crane/Anchor', 'magnet'))).to.equal(true)
    m.tap('Move')
    m.update(1 / 60)
    expect(scene.entities.A.translation.y).to.equal(2)
    expect(scene.entities.B.translation.y).to.equal(0)
    m.tap('Power')
    m.update(1 / 60)
    m.tap('Move')
    m.update(1 / 60)
    expect(scene.entities.A.translation.y).to.equal(2)
    scene.resetSimulation()
    expect(scene.entities.A.translation.y).to.equal(0)
  })
  it('rejects immediate cycles, unknown steps and missing named outputs at bind time', async () => {
    for (const [settings, pattern] of [
      [
        {
          type: 'actuator',
          subtype: 'transform',
          targets: [{ ...target('A', 90), source: signal('Object', 'control') }]
        },
        /cycle/
      ],
      [
        {
          type: 'condition',
          subtype: 'sequence',
          initialStep: 'Idle',
          steps: [{ name: 'Idle', transitions: [{ target: 'Missing', source: signal('Object', 'control') }] }]
        },
        /transition target/
      ],
      [
        {
          type: 'condition',
          subtype: 'sequence',
          initialStep: 'Idle',
          steps: [{ name: 'Idle', transitions: [{ target: 'Idle', source: at('Object', 'control', 'step:Missing') }] }]
        },
        /Missing step:Missing/
      ]
    ] as const) {
      let failure: unknown

      try {
        await Scene.deserialize({
          entities: { Object: { components: { control: { type: 'mechanism', schemaVersion: 4, settings } } } }
        })
      } catch (caught) {
        failure = caught
      }

      expect(String(failure)).to.match(pattern)
    }
  })
})

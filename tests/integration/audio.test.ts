import { expect } from 'chai'
import { AudioRuntime, type AudioBackend } from '@luz/audio'
import { Scene } from '@luz/scene'
import { Camera, Sound } from '@luz/core'
import type { AudioActuator, SignalReference } from '@luz/formats'

const mechanism = (settings: unknown) => ({ type: 'mechanism', schemaVersion: 4, settings })
const grip = { entityPath: 'Box', mechanic: 'drag', output: 'active' } as const
const motor = { entityPath: 'Lift', mechanic: 'motion', output: 'transition' } as const
const audio = (source: SignalReference, playback: AudioActuator['playback']) =>
  mechanism({ type: 'actuator', subtype: 'audio', source, sound: 'clip', playback, activationDuration: 0.05 })

const definition = () => ({
  entities: {
    Lift: {
      components: {
        body: { type: 'body', motionType: 'kinematic', volume: { type: 'cuboid', extents: [1, 0.1, 1] } },
        run: audio(motor, 'whileActive'),
        stop: audio({ ...motor, output: 'inactive' }, 'onActivate'),
        clip: { type: 'sound', clip: 'shared.wav' },
        motion: mechanism({
          type: 'actuator',
          subtype: 'transform',
          source: grip,
          activationDuration: 1,
          offset: [0, 1, 0]
        })
      }
    },
    Floor: { components: { surface: mechanism({ type: 'support', subtype: 'surface', halfSize: [5, 5], height: 0 }) } },
    Box: {
      translation: [0, 0.5, 0],
      components: {
        body: { type: 'body', motionType: 'kinematic', volume: { type: 'cuboid', extents: [0.5, 0.5, 0.5] } },
        drag: mechanism({ type: 'interaction', subtype: 'drag', mode: 'surface', surfacePath: 'Floor' }),
        clip: { type: 'sound', clip: 'shared.wav' },
        pickup: audio(grip, 'onActivate'),
        drop: audio(grip, 'onDeactivate')
      }
    }
  }
})

function fixture() {
  const events: string[] = []
  const positions: number[] = []
  const backend: AudioBackend<number> = {
    decode: async (data) => {
      events.push('decode')

      return data.byteLength
    },

    resume: async () => {},

    setListener: (position) => {
      positions.push(position[1])
    },

    createVoice(clip, sound, settings, onEnded) {
      expect(clip).to.equal(4)
      expect(sound.clip).to.equal('shared.wav')
      events.push(settings.playback + ' ' + settings.source.output)

      return {
        stop(duration) {
          events.push('stop ' + duration)

          if (!duration) {
            onEnded()
          }
        },

        setPosition(position) {
          positions.push(position[1])
        }
      }
    },

    dispose() {
      events.push('dispose')
    }
  }

  return { backend, events, positions }
}

const read = async () => new ArrayBuffer(4)

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

describe('Signal-driven scene audio', () => {
  it('shares clips, reports exclusive endpoints and keeps a reversing loop uninterrupted', async () => {
    const scene = await Scene.deserialize(definition())
    const { mechanics } = scene
    const { events, backend, positions } = fixture()
    const runtime = AudioRuntime.create(scene, () => backend, read)!

    runtime.setEnabled(true)

    await runtime.resume()

    await flush()
    mechanics.setSignalRecording(true)
    expect(events).to.deep.equal(['decode'])
    expect(mechanics.readSignal({ ...motor, output: 'inactive' })).to.equal(true)
    mechanics.beginDrag('Box')
    expect(mechanics.readSignal(grip)).to.equal(true)
    mechanics.update(0.5)
    expect(mechanics.inspect().components.find((entry) => entry.name === 'motion')?.outputs).to.deep.equal({
      active: false,
      inactive: false,
      transition: true
    })
    runtime.update(scene.entities.Box)
    expect(positions).to.include(0.5)
    mechanics.endDrag()
    mechanics.update(0.25)
    expect(events).to.deep.equal(['decode', 'onActivate active', 'whileActive transition', 'onDeactivate active'])
    mechanics.update(0.25)
    expect(events.slice(-2)).to.deep.equal(['stop 0.05', 'onActivate inactive'])
    expect(
      mechanics
        .inspectSignalHistory()
        .frames.at(-1)
        ?.signals.filter((sample) => sample.name === 'motion' && sample.isActive)
        .map((sample) => sample.output)
    ).to.deep.equal(['inactive'])
    mechanics.reset()
    expect(events.slice(-4)).to.deep.equal(['stop 0', 'stop 0', 'stop 0', 'stop 0'])
    runtime.dispose()
    expect(mechanics.onAudioChange).to.equal(undefined)
    expect(events.at(-1)).to.equal('dispose')
  })
  it('plays loops on initial alignment and reserves one-shot cues for subsequent changes', async () => {
    const source = { entityPath: 'Bridge', mechanic: 'link', output: 'aligned' } as const
    const scene = await Scene.deserialize({
      entities: {
        Approach: {
          components: {
            route: mechanism({
              type: 'path',
              subtype: 'polyline',
              points: [
                [-1, 0, 0],
                [0, 0, 0]
              ]
            })
          }
        },
        Landing: {
          components: {
            route: mechanism({
              type: 'path',
              subtype: 'polyline',
              points: [
                [0, 0, 1],
                [1, 0, 1]
              ]
            })
          }
        },
        Bridge: {
          components: {
            link: mechanism({
              type: 'crossing',
              subtype: 'perspective',
              fromPath: 'Approach',
              toPath: 'Landing',
              snapAngle: 10,
              approachClearance: 0,
              departureClearance: 0
            }),
            clip: { type: 'sound', clip: 'shared.wav' },
            join: audio(source, 'onActivate'),
            separate: audio(source, 'onDeactivate'),
            hum: audio(source, 'whileActive')
          }
        }
      }
    })
    const { events, backend } = fixture()
    const runtime = AudioRuntime.create(scene, () => backend, read)!
    const camera = new Camera()
    const { mechanics } = scene
    const updateView = (height: number) => {
      camera.orthographicHeight = height

      mechanics.updateCrossingView(camera)
      mechanics.update(1 / 60)
    }

    runtime.setEnabled(true)

    await runtime.resume()

    await flush()
    updateView(6)
    updateView(6)
    expect(events).to.deep.equal(['decode', 'whileActive aligned'])
    updateView(0)
    updateView(6)
    updateView(6)
    expect(events.filter((event) => event.startsWith('on'))).to.deep.equal([
      'onDeactivate aligned',
      'onActivate aligned'
    ])
    mechanics.reset()
    updateView(6)
    expect(events.filter((event) => event.startsWith('on'))).to.have.length(2)
    runtime.dispose()
  })
  it('does not replay stale edges after mute, reset, cancellation or dispose', async () => {
    const scene = await Scene.deserialize(definition())
    const { mechanics } = scene
    const { backend, events } = fixture()
    const runtime = AudioRuntime.create(scene, () => backend, read)!

    runtime.setEnabled(true)

    await flush()
    mechanics.beginDrag('Box')
    mechanics.endDrag(true)

    await runtime.resume()
    expect(events).to.deep.equal(['decode'])
    mechanics.beginDrag('Box')
    mechanics.update(0.2)
    runtime.setEnabled(false)
    runtime.setEnabled(true)
    expect(events.filter((event) => event.startsWith('whileActive'))).to.have.length(2)
    mechanics.reset()
    expect(events.filter((event) => event.startsWith('on'))).to.deep.equal(['onActivate active'])
    runtime.dispose()
    mechanics.beginDrag('Box')
    expect(events.at(-1)).to.equal('dispose')
  })
  it('caps simultaneous voices, decodes once and aborts pending requests on teardown', async () => {
    const data = definition()

    for (let index = 0; index < 30; index++) {
      Object.assign(data.entities.Box.components, { ['extra' + index]: audio(grip, 'onActivate') })
    }

    const scene = await Scene.deserialize(data)
    const { backend, events } = fixture()

    let request: AbortSignal | undefined

    const runtime = AudioRuntime.create(
      scene,
      () => backend,
      async (_url, signal) => {
        request = signal

        return read()
      }
    )!

    runtime.setEnabled(true)

    await runtime.resume()

    await flush()
    scene.mechanics.beginDrag('Box')
    expect(events.filter((event) => event === 'decode')).to.have.length(1)
    expect(events.filter((event) => event === 'stop 0')).to.have.length(7)
    runtime.dispose()
    expect(request?.aborted).to.equal(true)
    expect(events.filter((event) => event === 'stop 0')).to.have.length(31)
  })
  it('isolates an unavailable clip and still plays a different clip', async () => {
    const data = definition()

    data.entities.Lift.components.clip.clip = 'missing.mp3'

    const scene = await Scene.deserialize(data)
    const { backend, events } = fixture()
    const warnings: unknown[][] = []
    const warn = console.warn

    console.warn = (...args: unknown[]) => {
      warnings.push(args)
    }

    try {
      const runtime = AudioRuntime.create(
        scene,
        () => backend,
        async (url) => {
          if (url === 'missing.mp3') {
            throw new Error('not found')
          }

          return read()
        }
      )!

      runtime.setEnabled(true)

      await runtime.resume()

      await flush()
      scene.mechanics.beginDrag('Box')
      scene.mechanics.update(0.25)
      expect(scene.mechanics.readSignal(motor)).to.equal(true)
      expect(events).to.deep.equal(['decode', 'onActivate active'])
      expect(warnings).to.have.length(1)
      expect(warnings[0]).to.include('missing.mp3')
      runtime.dispose()
    } finally {
      console.warn = warn
    }
  })
  it('keeps silent scenes backend-free and rejects invalid signal and clip bindings', async () => {
    const scene = await Scene.deserialize({ entities: {} })

    expect(
      AudioRuntime.create(scene, () => {
        throw new Error('unnecessary backend')
      })
    ).to.equal(undefined)

    const invalid = definition()

    invalid.entities.Lift.components.motion = mechanism({
      type: 'actuator',
      subtype: 'transform',
      source: motor,
      offset: [0, 1, 0]
    })

    const missing = definition()

    missing.entities.Lift.components.run = audio({ ...grip, output: 'transition' }, 'whileActive')

    const absent = definition()

    Reflect.deleteProperty(absent.entities.Box.components, 'clip')

    for (const [load, message] of [
      [() => Scene.deserialize(invalid), /Signal cycle/],
      [() => Scene.deserialize(missing), /Missing transition/],
      [() => Scene.deserialize(absent), /requires sound/],
      [() => Sound.deserialize({ type: 'sound', clip: 'file.wav', pitch: 0 }), /pitch/]
    ] as const) {
      const error = await load().then(
        () => '',
        (reason: unknown) => String(reason)
      )

      expect(error).to.match(message)
    }
  })
})

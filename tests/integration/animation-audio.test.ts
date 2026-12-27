import { expect } from 'chai'
import { AudioRuntime, type AudioBackend } from '@luz/audio'
import { Scene } from '@luz/scene'
import { Model } from '@luz/graphics'
import { Matrix4 } from '@luz/math'

const mechanism = (settings: unknown) => ({ type: 'mechanism', schemaVersion: 4, settings })

async function createFixture() {
  const model = await Model.deserialize(
    {
      type: 'model',
      meshes: {},
      armatures: { Rig: { bones: [{ name: 'Root', parent: '', bindMatrix: Array.from(Matrix4.createIdentity()) }] } },
      animations: { Launch: 'launch.animation.json' }
    },
    {
      Launch: {
        type: 'skeletalAnimation',
        schemaVersion: 1,
        duration: 1,
        isAutoplayEnabled: false,
        keyframes: {
          Root: {
            translation: [{ time: 0, value: [0, 0, 0] }],
            rotation: [{ time: 0, value: [0, 0, 0, 1] }],
            scale: [{ time: 0, value: [1, 1, 1] }]
          }
        }
      }
    }
  )
  const scene = await Scene.deserialize({
    entities: {
      Vehicle: {
        components: {
          Pod: model,
          Lift: {
            type: 'animation',
            schemaVersion: 2,
            duration: 1,
            playback: 'loop',
            isAutoplayEnabled: true,
            tracks: {
              translation: [
                { time: 0, value: [0, 0, 0] },
                { time: 0.5, value: [0, 2, 0] },
                { time: 1, value: [0, 0, 0] }
              ]
            }
          },
          engine: { type: 'sound', clip: 'motor.wav', pitch: 0.8 },
          ignition: { type: 'sound', clip: 'motor.wav' },
          liftSensor: mechanism({ type: 'sensor', subtype: 'animation', animation: 'Lift' }),
          fireSensor: mechanism({ type: 'sensor', subtype: 'animation', animation: 'Launch', model: 'Pod' }),
          motor: mechanism({
            type: 'actuator',
            subtype: 'audio',
            source: { entityPath: 'Vehicle', mechanic: 'liftSensor', output: 'playing' },
            sound: 'engine',
            playback: 'whileActive',
            activationDuration: 0.05
          }),
          fire: mechanism({
            type: 'actuator',
            subtype: 'audio',
            source: { entityPath: '.', mechanic: 'fireSensor', output: 'started' },
            sound: 'ignition',
            playback: 'onActivate'
          })
        }
      }
    }
  })
  const entity = scene.entities.Vehicle
  const events: string[] = []
  const backend: AudioBackend<number> = {
    async decode(data) {
      events.push('decode')

      return data.byteLength
    },

    async resume() {},

    setListener() {},

    createVoice(_clip, sound, settings, onEnded) {
      expect(sound.pitch).to.equal(settings.playback === 'whileActive' ? 0.8 : 1)
      events.push(settings.playback)

      return {
        setPosition() {},

        stop(duration) {
          events.push('stop ' + duration)
          onEnded()
        }
      }
    },

    dispose() {}
  }
  const runtime = AudioRuntime.create(
    scene,
    () => backend,
    async () => new ArrayBuffer(4)
  )!
  const advance = (duration: number) => {
    scene.update(duration, false)
    runtime.update(entity)
  }

  runtime.setEnabled(true)

  await runtime.resume()

  await new Promise<void>((resolve) => setTimeout(resolve, 0))

  return { runtime, scene, events, advance, lift: entity.animationMixer!, launcher: model.animationMixer }
}

describe('Animation sensors driving audio actuators', () => {
  it('holds a single loop across wraps and shots and releases it on pause', async () => {
    const { runtime, events, advance, lift, launcher } = await createFixture()

    expect(events).to.deep.equal(['decode', 'whileActive'])
    advance(0.5)
    advance(0.5)
    expect(events).to.deep.equal(['decode', 'whileActive'])
    lift.pause()
    advance(0)
    expect(events.at(-1)).to.equal('stop 0.05')
    lift.seekProgress(0.6)
    lift.resume()
    advance(0.01)
    launcher.play('Launch')
    advance(0.1)
    expect(events.filter((event) => event === 'whileActive')).to.have.length(2)
    expect(events.at(-1)).to.equal('onActivate')
    runtime.dispose()
  })
  it('delivers a model start in the same frame and publishes it to the next physics tick only once', async () => {
    const { runtime, scene, launcher, events } = await createFixture()
    const signal = { entityPath: 'Vehicle', mechanic: 'fireSensor', output: 'started' } as const
    const getShots = () => events.filter((event) => event === 'onActivate')
    const actuator = scene.mechanics.inspect().components.find((component) => component.name === 'fire')

    expect(actuator?.inputs[0].reference).to.deep.equal(signal)
    launcher.play('Launch')
    scene.update(scene.fixedTimeStep / 2)
    expect(getShots()).to.have.length(1)
    expect(scene.mechanics.readSignal(signal)).to.equal(true)
    scene.update(scene.fixedTimeStep / 2)
    expect(scene.mechanics.readSignal(signal)).to.equal(true)
    expect(getShots()).to.have.length(1)
    launcher.play('Launch')
    scene.stepSimulation()
    expect(getShots()).to.have.length(2)
    scene.stepSimulation()
    scene.stepSimulation()
    expect(scene.mechanics.readSignal(signal)).to.equal(false)
    expect(getShots()).to.have.length(2)
    runtime.dispose()
  })
  it('distinguishes restarts, resumes, seeks, muted shots and loop boundaries', async () => {
    const { runtime, scene, events, advance, launcher } = await createFixture()
    const countShots = () => events.filter((event) => event === 'onActivate').length
    const signal = { entityPath: 'Vehicle', mechanic: 'fireSensor', output: 'looped' } as const

    launcher.play('Launch')
    advance(0)
    expect(countShots()).to.equal(0)
    advance(0.125)
    launcher.pause()
    advance(0.125)
    launcher.seekProgress(0.5)
    launcher.resume()
    advance(0.125)
    expect(countShots()).to.equal(1)
    launcher.play('Launch')
    advance(0.125)
    launcher.play('Launch')
    advance(0.125)
    expect(countShots()).to.equal(3)
    runtime.setEnabled(false)
    launcher.play('Launch')
    advance(0.125)
    runtime.setEnabled(true)
    advance(0.125)
    expect(countShots()).to.equal(3)
    launcher.setPlaybackMode('Launch', 'loop')
    launcher.play('Launch')
    advance(0.5)
    expect(scene.mechanics.readSignal(signal)).to.equal(false)
    advance(0.5)
    expect(scene.mechanics.readSignal(signal)).to.equal(true)
    advance(0.125)
    expect(scene.mechanics.readSignal(signal)).to.equal(false)
    expect(countShots()).to.equal(4)
    runtime.dispose()
    launcher.play('Launch')
    advance(0.125)
    expect(countShots()).to.equal(4)
  })
})

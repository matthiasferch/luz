import { expect } from 'chai'
import { Scene } from '@luz/scene'
import { PlaybackEvents } from '@luz/core'
import { validateMechanismSettings } from '@luz/mechanics'

const sensor = { type: 'sensor', subtype: 'animation', animation: 'Lift' }
const mechanism = (settings: unknown) => ({ type: 'mechanism', schemaVersion: 4, settings })

describe('Animation sensor', () => {
  it('distinguishes starts, loop boundaries and natural completions', () => {
    const events = new PlaybackEvents()

    events.advance(0, 0, 1, 'loop')
    expect(events.started).to.equal(0)
    events.advance(0, 1, 1, 'loop')
    events.advance(0, 2.5, 1, 'loop')
    expect(events.started).to.equal(1)
    expect(events.looped).to.equal(3)
    expect(events.completed).to.equal(0)
    events.restart()
    events.advance(0, 2, 1, 'once')
    events.advance(1, 2, 1, 'once')
    expect(events.started).to.equal(2)
    expect(events.completed).to.equal(1)
  })
  it('rejects missing clips, missing models and malformed definitions', async () => {
    for (const settings of [
      { ...sensor, animation: ' ' },
      { ...sensor, model: '' },
      { ...sensor, extra: true }
    ]) {
      expect(() => validateMechanismSettings(settings)).to.throw()
    }

    for (const settings of [sensor, { ...sensor, model: 'Missing' }]) {
      const result = await Scene.deserialize({
        entities: { Vehicle: { components: { motion: mechanism(settings) } } }
      }).catch((error: unknown) => error)

      expect(String(result)).to.include("requires animation 'Lift'")
    }
  })
  it('publishes ordinary signals for fixed-step logic without advancing that logic in preview', async () => {
    const source = { entityPath: 'Vehicle', mechanic: 'motion', output: 'completed' } as const
    const scene = await Scene.deserialize({
      signals: { finish: source },
      entities: {
        Vehicle: {
          components: {
            motion: mechanism(sensor),
            Lift: {
              type: 'animation',
              schemaVersion: 2,
              duration: 1,
              playback: 'once',
              isAutoplayEnabled: true,
              tracks: {
                translation: [
                  { time: 0, value: [0, 0, 0] },
                  { time: 1, value: [0, 1, 0] }
                ]
              }
            },
            notice: mechanism({ type: 'actuator', subtype: 'message', source, text: 'Done' })
          }
        }
      }
    })
    const messages: string[] = []

    scene.onMessage = ({ text }) => messages.push(text)

    scene.update(0.5, false)
    expect(scene.mechanics.readSignal({ ...source, output: 'started' })).to.equal(true)
    expect(scene.mechanics.readSignal({ ...source, output: 'playing' })).to.equal(true)
    expect(scene.mechanics.getSignal('finish')).to.equal(false)

    const mixer = scene.entities.Vehicle.animationMixer!

    mixer.seekProgress(1)
    scene.update(0, false)
    expect(scene.mechanics.getSignal('finish')).to.equal(false)
    mixer.play('Lift')
    scene.update(1, false)
    expect(scene.mechanics.getSignal('finish')).to.equal(true)
    expect(messages).to.deep.equal([])
    scene.stepSimulation()
    expect(scene.mechanics.getSignal('finish')).to.equal(false)
    mixer.play('Lift')
    mixer.setSpeed(2 / scene.fixedTimeStep)
    scene.stepSimulation()
    expect(scene.mechanics.getSignal('finish')).to.equal(true)
    expect(messages).to.deep.equal(['Done'])
    scene.stepSimulation()
    expect(scene.mechanics.getSignal('finish')).to.equal(false)
    expect(() => scene.mechanics.readSignal({ ...source, output: 'active' })).to.throw('Missing active output')
  })
})

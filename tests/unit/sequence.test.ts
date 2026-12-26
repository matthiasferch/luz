import { expect } from 'chai'
import { Sequence } from '../../packages/mechanics/sequence'
import { validateMechanismSettings } from '../../packages/mechanics/mechanism'

describe('Sequence conditions', () => {
  const source = { entityPath: 'Switch', mechanic: 'tap', output: 'active' } as const

  it('uses authored order, publishes only one step per tick and clears pending transitions on reset', () => {
    const sequence = new Sequence({
      type: 'condition',
      subtype: 'sequence',
      initialStep: 'Ready',
      steps: [
        {
          name: 'Ready',
          transitions: [
            { source, target: 'First' },
            { source, target: 'Last' }
          ]
        },
        { name: 'First', transitions: [{ source, target: 'Last' }] },
        { name: 'Last', transitions: [] }
      ]
    })

    sequence.schedule(() => true)
    expect(sequence.read('step:Ready')).to.equal(true)
    sequence.publish()
    expect(sequence.read('step:First')).to.equal(true)
    expect(sequence.read('active')).to.equal(true)
    sequence.schedule(() => true)
    sequence.reset()
    sequence.publish()
    expect(sequence.read('step:Ready')).to.equal(true)
  })
  it('requires distinct poses, finite offsets, a nonempty sequence and a positive capture distance', () => {
    const pose = { name: 'One', source, offset: [0, 0, 0] }

    for (const targets of [[], [pose, pose], [{ ...pose, offset: [0, NaN, 0] }]]) {
      expect(() => validateMechanismSettings({ type: 'actuator', subtype: 'transform', targets })).to.throw()
    }

    expect(() =>
      validateMechanismSettings({ type: 'condition', subtype: 'sequence', initialStep: 'Start', steps: [] })
    ).to.throw()
    expect(() =>
      validateMechanismSettings({
        type: 'actuator',
        subtype: 'magnet',
        acceptedPaths: ['Load'],
        source,
        captureDistance: 0
      })
    ).to.throw()
  })
})

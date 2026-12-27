import type { PlaybackView } from '@luz/core'
import type { SignalReference } from '@luz/formats'

const pulseOutputs = ['started', 'looped', 'completed'] as const

export class AnimationSensor {
  private readonly previous = { started: 0, looped: 0, completed: 0 }
  private readonly pulses = { started: false, looped: false, completed: false }

  constructor(readonly playback: PlaybackView) {
    this.reset()
  }

  reset(): void {
    for (const output of pulseOutputs) {
      this.previous[output] = this.playback.events[output]
      this.pulses[output] = false
    }
  }

  sample(): void {
    const { events } = this.playback

    for (const output of pulseOutputs) {
      this.pulses[output] = events[output] !== this.previous[output]
      this.previous[output] = events[output]
    }
  }

  getPulseCount(output: SignalReference['output']): number | undefined {
    if (output === 'started' || output === 'looped' || output === 'completed') {
      return this.playback.events[output]
    }
  }

  read(output: SignalReference['output']): boolean {
    if (output === 'playing') {
      return this.playback.state === 'playing'
    }

    // A model can advance after the fixed step. Its pulse stays available for the next tick.
    return (
      (output === 'started' || output === 'looped' || output === 'completed') &&
      (this.pulses[output] || this.previous[output] !== this.playback.events[output])
    )
  }
}

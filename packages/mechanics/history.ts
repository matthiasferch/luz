import type { SignalReference } from '@luz/formats'

export interface SignalSample {
  output: SignalReference['output']
  path: string
  name: string
  isActive: boolean
  isDesired: boolean
  isLatched: boolean
}

export interface SignalFrame {
  tick: number
  time: number
  signals: SignalSample[]
}

export interface SignalHistory {
  isRecording: boolean
  tick: number
  time: number
  droppedFrames: number
  frames: SignalFrame[]
}

export class SignalRecorder {
  isRecording = false

  private frames: SignalFrame[] = []
  private tick = 0
  private time = 0
  private droppedFrames = 0

  clear(tick: number, time: number): void {
    this.frames = []
    this.tick = tick
    this.time = time
    this.droppedFrames = 0
  }

  record(tick: number, time: number, signals: SignalSample[]): void {
    if (!this.isRecording) {
      return
    }

    this.tick = tick
    this.time = time

    const previous = this.frames.at(-1)?.signals

    if (
      previous?.length === signals.length &&
      signals.every((signal, index) => {
        const sample = previous[index]

        return (
          signal.path === sample.path &&
          signal.name === sample.name &&
          signal.output === sample.output &&
          signal.isActive === sample.isActive &&
          signal.isDesired === sample.isDesired &&
          signal.isLatched === sample.isLatched
        )
      })
    ) {
      return
    }

    this.frames.push({ tick, time, signals })

    if (this.frames.length > 256) {
      this.frames.shift()

      this.droppedFrames++
    }
  }

  inspect(): SignalHistory {
    return {
      isRecording: this.isRecording,
      tick: this.tick,
      time: this.time,
      droppedFrames: this.droppedFrames,
      frames: structuredClone(this.frames)
    }
  }
}

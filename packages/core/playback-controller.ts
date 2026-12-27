import type { PlaybackMode } from '@luz/formats'

export type PlaybackState = 'playing' | 'paused' | 'stopped'

export interface PlaybackView {
  readonly duration: number
  readonly events: Readonly<Pick<PlaybackEvents, 'started' | 'looped' | 'completed'>>
  readonly time: number
  readonly weight: number
  readonly playbackMode: PlaybackMode
  readonly state: PlaybackState
}

// Monotonic counters let independent observers sample even short clips between updates.
export class PlaybackEvents {
  started = 0
  looped = 0
  completed = 0

  private isStartPending = true

  restart(): void {
    this.isStartPending = true
  }

  advance(time: number, nextTime: number, duration: number, mode: PlaybackMode): void {
    if (nextTime <= time) {
      return
    }

    if (this.isStartPending && time === 0) {
      this.started++
    }

    this.isStartPending = false

    if (mode === 'loop') {
      this.looped += Math.floor(nextTime / duration) - Math.floor(time / duration)
    } else if (time < duration && nextTime >= duration) {
      this.completed++
    }
  }
}

export interface MixOptions {
  // Seconds.
  transitionDuration?: number
  isRestartEnabled?: boolean
}

export interface PlaybackController {
  readonly animations: Readonly<Record<string, PlaybackView>>
  readonly isPaused: boolean
  readonly speed: number
  play(name: string, options?: MixOptions): void
  setMix(weights: Readonly<Record<string, number>>, options?: MixOptions): void
  setPlaybackMode(name: string, mode: PlaybackMode): void
  setSpeed(speed: number): void
  pause(): void
  resume(): void
  stop(): void
  seekProgress(progress: number): void
}

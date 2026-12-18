interface VoiceSettings {
  playback: string
  activationDuration?: number
  easing?: string
}

interface SoundSettings {
  isSpatial: boolean
  volume: number
  pitch: number
  range: number
}

function rampVolume(
  gain: AudioParam,
  start: number,
  end: number,
  time: number,
  duration: number,
  easing?: string
): void {
  gain.cancelScheduledValues(time)
  gain.setValueAtTime(duration ? start : end, time)

  if (!duration) {
    return
  }

  const segments = easing && easing !== 'linear' ? 24 : 1

  for (let index = 1; index <= segments; index++) {
    const progress = index / segments
    const fraction = end === 0 ? 1 - progress : progress
    const weight =
      easing === 'easeIn'
        ? fraction * fraction
        : easing === 'easeOut'
          ? fraction * (2 - fraction)
          : easing === 'easeInOut'
            ? fraction * fraction * (3 - 2 * fraction)
            : fraction

    gain.linearRampToValueAtTime((end === 0 ? start : end) * weight, time + progress * duration)
  }
}

export class WebAudioBackend {
  private readonly context = new AudioContext()
  private readonly mix = this.context.createGain()
  private readonly master = this.context.createDynamicsCompressor()

  constructor() {
    this.master.threshold.value = -8
    this.master.knee.value = 6

    this.master.connect(this.mix)
    this.mix.connect(this.context.destination)
  }

  decode(data: ArrayBuffer): Promise<AudioBuffer> {
    return this.context.decodeAudioData(data)
  }

  get isRunning() {
    return this.context.state === 'running'
  }

  resume(): Promise<void> {
    return this.context.resume()
  }

  setVolume(volume: number) {
    if (this.mix.gain.value !== volume) {
      this.mix.gain.setTargetAtTime(volume, this.context.currentTime, 0.005)
    }
  }

  setListener(position: ArrayLike<number>, direction: ArrayLike<number>, rotation: ArrayLike<number>): void {
    const listener = this.context.listener

    if (listener.positionX) {
      listener.positionX.value = position[0]
      listener.positionY.value = position[1]
      listener.positionZ.value = position[2]
      listener.forwardX.value = -direction[0]
      listener.forwardY.value = -direction[1]
      listener.forwardZ.value = -direction[2]
      listener.upX.value = rotation[3]
      listener.upY.value = rotation[4]
      listener.upZ.value = rotation[5]
    } else {
      listener.setPosition(position[0], position[1], position[2])
      listener.setOrientation(-direction[0], -direction[1], -direction[2], rotation[3], rotation[4], rotation[5])
    }
  }

  createVoice(clip: AudioBuffer, sound: SoundSettings, settings: VoiceSettings, onEnded: () => void) {
    const context = this.context
    const source = context.createBufferSource()
    const gain = context.createGain()
    const panner = sound.isSpatial ? context.createPanner() : undefined

    source.buffer = clip
    source.loop = settings.playback === 'whileActive'
    source.playbackRate.value = sound.pitch

    source.connect(gain)

    if (panner) {
      panner.panningModel = 'equalpower'
      panner.distanceModel = 'linear'
      panner.refDistance = 0
      panner.maxDistance = sound.range

      gain.connect(panner)
      panner.connect(this.master)
    } else {
      gain.connect(this.master)
    }

    source.onended = () => {
      source.disconnect()
      gain.disconnect()
      panner?.disconnect()
      onEnded()
    }

    rampVolume(gain.gain, 0, sound.volume, context.currentTime, settings.activationDuration ?? 0, settings.easing)
    source.start()

    return {
      setPosition(position: ArrayLike<number>): void {
        if (!panner) {
          return
        }

        if (panner.positionX) {
          panner.positionX.value = position[0]
          panner.positionY.value = position[1]
          panner.positionZ.value = position[2]
        } else {
          panner.setPosition(position[0], position[1], position[2])
        }
      },

      stop(duration: number): void {
        const time = context.currentTime

        rampVolume(gain.gain, gain.gain.value, 0, time, duration, settings.easing)
        source.stop(time + duration)
      }
    }
  }

  dispose(): void {
    this.master.disconnect()
    void this.context.close()
  }
}

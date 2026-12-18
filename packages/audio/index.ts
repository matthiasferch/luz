import type { Entity, Sound } from '@luz/core'
import { isSound } from '@luz/core'
import type { AudioActuator } from '@luz/formats'
import { Mechanism, type MechanicsRuntime } from '@luz/mechanics'

export interface AudioVoice {
  setPosition(position: ArrayLike<number>): void
  stop(duration: number): void
}

export interface AudioBackend<Clip> {
  decode(data: ArrayBuffer): Promise<Clip>
  readonly isRunning?: boolean
  resume(): Promise<void>
  setVolume?(volume: number): void
  setListener(position: ArrayLike<number>, direction: ArrayLike<number>, rotation: ArrayLike<number>): void
  createVoice(clip: Clip, sound: Sound, settings: AudioActuator, onEnded: () => void): AudioVoice
  dispose(): void
}

interface Channel<Clip> {
  entity: Entity
  sound: Sound
  settings: AudioActuator
  clip?: Clip
  isActive: boolean
  pendingUntil: number
  voice?: AudioVoice
}

interface SceneSource {
  sets?: object
  setFade?: number
  subscribeToSets?(listener: () => void): () => void
  mechanics: MechanicsRuntime
  collectEntities(): Entity[]
}

async function loadClip(url: string, signal: AbortSignal): Promise<ArrayBuffer> {
  const response = await fetch(url, { signal })

  if (!response.ok) {
    throw new Error(`Failed to load sound '${url}': ${response.status}`)
  }

  return response.arrayBuffer()
}

export class AudioRuntime<Clip> {
  private readonly channels = new Map<AudioActuator, Channel<Clip>>()
  private readonly voices = new Map<AudioVoice, Channel<Clip>>()
  private readonly requests = new AbortController()
  private readonly clips = new Map<string, Promise<Clip | undefined>>()
  private readonly unsubscribe?: () => void

  private isEnabled = false
  private isReady = false

  private constructor(
    private readonly scene: SceneSource,
    private readonly backend: AudioBackend<Clip>,
    private readonly readBinary: typeof loadClip
  ) {
    this.bindChannels()

    this.unsubscribe = scene.subscribeToSets?.(() => this.bindChannels())
  }

  private bindChannels() {
    const { scene, clips, readBinary } = this
    const entities = new Set(scene.collectEntities())

    for (const [settings, channel] of this.channels) {
      if (!entities.has(channel.entity)) {
        this.stopChannel(channel, 0)
        this.channels.delete(settings)
      }
    }

    const signal = this.requests.signal

    for (const entity of entities) {
      for (const component of Object.values(entity.components)) {
        if (!(component instanceof Mechanism) || component.settings.subtype !== 'audio') {
          continue
        }

        const settings = component.settings
        const existing = this.channels.get(settings)

        if (existing) {
          existing.isActive = scene.mechanics.readSignal(settings.source)
          continue
        }

        const sound = entity.components[settings.sound]

        if (!isSound(sound)) {
          continue
        }

        const channel: Channel<Clip> = {
          entity,
          sound,
          settings,
          isActive: scene.mechanics.readSignal(settings.source),
          pendingUntil: 0
        }

        this.channels.set(settings, channel)

        let promise = clips.get(sound.clip)

        if (!promise) {
          promise = Promise.resolve()
            .then(() => {
              signal.throwIfAborted()

              return readBinary(sound.clip, signal)
            })
            .then((data) => {
              signal.throwIfAborted()

              return this.backend.decode(data)
            })
            .catch((error: unknown) => {
              if (!signal.aborted) {
                console.warn('Could not load sound', sound.clip, error)
              }

              return undefined
            })

          clips.set(sound.clip, promise)
        }

        void promise.then((clip) => {
          if (signal.aborted || clip === undefined || this.channels.get(settings) !== channel) {
            return
          }

          channel.clip = clip

          this.synchronize(channel)
        })
      }
    }

    scene.mechanics.onAudioChange = this.onAudioChange
  }

  static create<Clip>(
    scene: SceneSource,
    createBackend: () => AudioBackend<Clip>,
    readBinary: typeof loadClip = loadClip
  ): AudioRuntime<Clip> | undefined {
    if (!scene.sets && !scene.collectEntities().some((entity) => Object.values(entity.components).some(isSound))) {
      return
    }

    return new AudioRuntime(scene, createBackend(), readBinary)
  }

  async resume(): Promise<void> {
    if (this.requests.signal.aborted || (this.isReady && this.backend.isRunning)) {
      return
    }

    await this.backend.resume()

    this.isReady = true

    for (const channel of this.channels.values()) {
      this.synchronize(channel)
    }
  }

  setEnabled(isEnabled: boolean): void {
    if (this.isEnabled === isEnabled) {
      return
    }

    this.isEnabled = isEnabled

    for (const channel of this.channels.values()) {
      channel.pendingUntil = 0

      if (isEnabled) {
        this.synchronize(channel)
      } else {
        this.stopChannel(channel, 0)
      }
    }
  }

  private onAudioChange = (settings: AudioActuator, isActive: boolean, reason: 'signal' | 'reset' | 'cancel'): void => {
    const channel = this.channels.get(settings)

    if (!channel) {
      return
    }

    channel.isActive = isActive

    if (reason !== 'signal') {
      channel.pendingUntil = 0

      this.stopChannel(channel, 0)

      if (reason === 'reset') {
        this.synchronize(channel)
      }

      return
    }

    if (settings.playback === 'whileActive') {
      if (isActive) {
        this.synchronize(channel)
      } else {
        this.stopChannel(channel, settings.activationDuration ?? 0)
      }
    } else if (this.isEnabled && (settings.playback === 'onActivate') === isActive) {
      channel.pendingUntil = performance.now() + 300

      this.synchronize(channel)
    }
  }

  private synchronize(channel: Channel<Clip>): void {
    if (!this.isEnabled || !this.isReady || channel.clip === undefined || this.requests.signal.aborted) {
      return
    }

    if (channel.settings.playback === 'whileActive') {
      if (!channel.isActive || channel.voice) {
        return
      }
    } else if (channel.pendingUntil <= performance.now()) {
      return
    }

    channel.pendingUntil = 0

    this.stopChannel(channel, 0)

    if (this.voices.size >= 24) {
      const victim =
        Array.from(this.voices).find(([, entry]) => entry.settings.playback !== 'whileActive') ??
        this.voices.entries().next().value

      if (!victim) {
        return
      }

      const [voice, owner] = victim

      voice.stop(0)
      this.voices.delete(voice)

      if (owner.voice === voice) {
        owner.voice = undefined
      }
    }

    let voice: AudioVoice

    try {
      voice = this.backend.createVoice(channel.clip, channel.sound, channel.settings, () => {
        this.voices.delete(voice)

        if (channel.voice === voice) {
          channel.voice = undefined
        }
      })
    } catch (error) {
      console.warn('Could not start sound', channel.sound.clip, error)

      return
    }

    voice.setPosition(channel.entity.worldTranslation)
    this.voices.set(voice, channel)

    channel.voice = voice
  }

  private stopChannel(channel: Channel<Clip>, duration: number): void {
    // A released loop can still be fading when the scene is reset or muted.
    if (duration) {
      channel.voice?.stop(duration)
    } else {
      for (const [voice, owner] of this.voices) {
        if (owner === channel) {
          voice.stop(0)
          this.voices.delete(voice)
        }
      }
    }

    channel.voice = undefined
  }

  update(camera: Entity): void {
    if (!this.isEnabled || !this.isReady) {
      return
    }

    this.backend.setVolume?.(1 - (this.scene.setFade ?? 0))
    this.backend.setListener(camera.worldTranslation, camera.direction, camera.rotationMatrix)

    for (const [voice, channel] of this.voices) {
      voice.setPosition(channel.entity.worldTranslation)
    }
  }

  dispose(): void {
    if (this.requests.signal.aborted) {
      return
    }

    this.unsubscribe?.()
    this.requests.abort()

    if (this.scene.mechanics.onAudioChange === this.onAudioChange) {
      this.scene.mechanics.onAudioChange = undefined
    }

    for (const voice of this.voices.keys()) {
      voice.stop(0)
    }

    this.voices.clear()
    this.channels.clear()
    this.backend.dispose()
  }
}

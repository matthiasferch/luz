import { Register, Serialize, readDefinition } from '@luz/serialization'
import { Component } from '../component'

@Register('sound')
export class Sound extends Component {
  readonly type = 'sound'
  readonly timestep: Component.Timestep = 'variable'

  @Serialize()
  clip: string = ''

  @Serialize()
  volume: number = 1

  @Serialize()
  pitch: number = 1

  @Serialize()
  isSpatial: boolean = true

  @Serialize()
  range: number = 50

  update(): void {}

  static async deserialize(value: unknown): Promise<Sound> {
    const data = readDefinition(value, 'Sound')

    if (
      typeof data.clip !== 'string' ||
      !/\.(?:wav|mp3)$/i.test(data.clip) ||
      Object.keys(data).some((key) => !['type', 'clip', 'volume', 'pitch', 'range', 'isSpatial'].includes(key))
    ) {
      throw new Error('Sound requires a WAV or MP3 clip and valid settings')
    }

    for (const key of ['volume', 'pitch', 'range']) {
      const setting = data[key]

      if (
        key in data &&
        (typeof setting !== 'number' || !Number.isFinite(setting) || (key === 'volume' ? setting < 0 : setting <= 0))
      ) {
        throw new Error('Invalid sound ' + key)
      }
    }

    if ('isSpatial' in data && typeof data.isSpatial !== 'boolean') {
      throw new Error('Invalid sound isSpatial')
    }

    return (await super.deserialize(data)) as Sound
  }
}

export const isSound = (component: Component): component is Sound => component.type === 'sound'

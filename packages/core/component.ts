import { Serializable, Serialize } from '@luz/serialization'
import type { PlaybackController } from './playback-controller'
import type { Transform } from './transform'

export abstract class Component extends Serializable {
  @Serialize()
  abstract readonly type: string

  abstract readonly timestep: Component.Timestep
  declare readonly animationMixer?: PlaybackController

  abstract update(transform: Transform, deltaTime: number): void
}

export namespace Component {
  export type Type = 'body' | 'biped' | 'model' | 'camera' | 'light' | 'reflector' | 'animation' | 'mechanism' | 'sound'

  export type Timestep = 'fixed' | 'variable' | 'animation' | 'mechanism'
}

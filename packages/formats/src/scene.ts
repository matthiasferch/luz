import type { SignalReference } from './mechanics'
import type { SynchronizationPolicy } from './synchronization-policy'
import type { ColliderDefinition, ComponentDefinition } from './components'
import type { Tuple4, Tuple3 } from './tuples'

/** Optional layers rendered in linear light. Colors are linear RGB, angles are in degrees. */
export interface AtmosphereDefinition {
  /** Fixed view-to-world pose for the backdrop. Local -Z looks forward and +Y points up. */
  viewportAnchor?: { translation: Tuple3; rotation: Tuple4 }
  aurora?: {
    color: Tuple3
    secondaryColor: Tuple3
    intensity: number
    elevation: number
    rotation: number
    speed: number
  }
  stardust?: { color: Tuple3; density: number; speed: number }
  heightFog?: { color: Tuple3; height: number; depth: number; opacity: number; backgroundDistance: number }
}

export interface EnvironmentDefinition {
  sky: string
  projection?: 'environment' | 'viewport'
  fit?: 'cover' | 'contain' | 'stretch'
  intensity?: number
  radiance: string
  irradiance: string
  rotation?: number
}

export interface TransformDefinition {
  translation?: Tuple3
  rotation?: Tuple4
  scale?: Tuple3
}

export interface EntityReference extends TransformDefinition {
  $schema?: string
  entity: string
  components?: never
  children?: never
}

export interface EntityDefinition extends TransformDefinition {
  $schema?: string
  entity?: never
  components?: Record<string, ComponentDefinition | string>
  children?: Record<string, EntityDefinition | EntityReference>
}

export interface SceneContentDefinition {
  entities: Record<string, EntityDefinition | EntityReference>
  colliders?: Record<string, ColliderDefinition>
  signals?: Record<string, SignalReference>
}

export interface SceneSetDefinition extends SceneContentDefinition {
  name: string
  camera?: string
}

export interface SceneDefinition extends SceneContentDefinition {
  $schema?: string
  sets?: Record<string, SceneSetDefinition>
  initialSet?: string
  atmosphere?: AtmosphereDefinition
  environment?: EnvironmentDefinition
  gravity?: Tuple3
  isRigidBodyInteractionEnabled?: boolean
  linearDamping?: number
  angularDamping?: number
  fixedTimeStep?: number
  maximumSubsteps?: number
  synchronizationPolicy?: SynchronizationPolicy
}

import type { Tuple2, Tuple3 } from './tuples'

export interface SignalReference {
  entityPath: string
  component: string
  output: 'active'
}

export interface SupportMechanic {
  type: 'support'
  subtype: 'surface'
  halfSize: Tuple2
  height: number
}

export interface InteractionMechanic {
  type: 'interaction'
  subtype: 'drag'
  mode: 'surface'
  surfacePath: string

  // World units; zero disables the visual lift. Defaults to 0.08.
  liftOffset?: number

  // Seconds; zero makes the transition instant. Defaults to 0.18 and 0.14.
  liftDuration?: number
  settleDuration?: number

  // CSS pixels around the projected body center; zero disables touch assistance. Defaults to 28.
  touchRadius?: number

  // World axes; defaults to xz (both horizontal axes).
  movementAxes?: 'xz' | 'x' | 'z'

  // World units, relative to the initial position; zero disables snapping. Defaults to zero.
  snapStep?: number
}

export interface SensorMechanic {
  type: 'sensor'
  subtype: 'presence'
  shape: { type: 'box'; extents: Tuple3 }
  offset: Tuple3
  acceptedPaths: string[]
  test: 'center' | 'footPoint' | 'overlap' | 'contained'
  minimumCount: number
  isReleaseRequired: boolean
  isSupportRequired: boolean
  activationDelay: number
  releaseDelay: number
}

export interface ConditionMechanic {
  type: 'condition'
  subtype: 'signal'
  operation: 'all' | 'any' | 'not'
  inputs: SignalReference[]
  isLatched: boolean
  activationDelay: number
  releaseDelay: number
}

export interface TransformActuator {
  type: 'actuator'
  subtype: 'transform'
  source: SignalReference
  offset: Tuple3
  speed: number
}

export interface LightActuator {
  type: 'actuator'
  subtype: 'light'
  source: SignalReference
  activeIntensity?: number
  activeColor?: Tuple3
  activeRange?: number
  activeConeAngle?: number
  activeConeFalloff?: number
}

export interface MaterialActuator {
  type: 'actuator'
  subtype: 'material'
  source: SignalReference
  material: string
  activeEmissionMultiplier?: number
  activeBaseColor?: Tuple3
  activeEmissionColor?: Tuple3
  activeRoughness?: number
  activeMetallic?: number
}

export type ActuatorMechanic = TransformActuator | LightActuator | MaterialActuator

export type MechanismSettings =
  SupportMechanic | InteractionMechanic | SensorMechanic | ConditionMechanic | ActuatorMechanic

export interface MechanismDefinition {
  type: 'mechanism'
  schemaVersion: 4
  settings: MechanismSettings
}

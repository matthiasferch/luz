import type { MechanismSettings, SignalReference, Tuple3 } from '@luz/formats'

export interface MechanicBounds {
  minimum: Tuple3
  maximum: Tuple3
}

export interface OccupantEvaluation {
  path: string
  isInside: boolean
  isHeld: boolean
  isSupported: boolean | null
  isCounted: boolean
  point?: Tuple3
}

export interface SensorEvaluation {
  count: number
  candidates: OccupantEvaluation[]
}

export interface SignalEvaluation {
  isActive: boolean
  isDesired: boolean
  isLatched: boolean
  elapsed: number
  remaining: number
}

export interface MechanicInspection {
  path: string
  name: string
  settings: MechanismSettings
  position: Tuple3
  bounds?: MechanicBounds
  footPoint?: Tuple3
  supportPath?: string
  isHeld: boolean
  blockedReason?: 'unsupported' | 'collision'
  sensor?: SensorEvaluation
  outputs?: Partial<Record<SignalReference['output'], boolean>>
  signal?: SignalEvaluation
  inputs: Array<{ reference: SignalReference; isActive: boolean }>
  motion?: { inactivePosition: Tuple3; activePosition: Tuple3; target: Tuple3; progress: number }
  intensities?: number[]
  emissionMultiplier?: number
}

export interface MechanicsInspection {
  outputs?: Record<string, SignalReference>
  tick: number
  components: MechanicInspection[]
}

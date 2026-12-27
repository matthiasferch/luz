import type { Tuple2, Tuple3 } from './tuples'

export interface SignalReference {
  entityPath: string
  mechanic: string
  output:
    | 'active'
    | 'inactive'
    | 'transition'
    | 'aligned'
    | 'crossing'
    | 'step'
    | 'atTarget'
    | 'completed'
    | 'started'
    | 'playing'
    | 'looped'
    | `step:${string}`
    | `target:${string}`
}

interface SupportBounds {
  type: 'support'
  // Local X/Z displacement from the pivot in world units.
  offset?: Tuple2
  halfSize: Tuple2
  height: number
}

interface SurfaceSupport extends SupportBounds {
  subtype: 'surface'
}

interface Diverter {
  source: SignalReference
  index: number
  returnRoute: Tuple3[]
}

interface ConveyorSupport extends SupportBounds {
  subtype: 'conveyor'
  speed: number
  // Local contact points, from the loading surface to the receiving surface.
  route: Tuple3[]
  diverter?: Diverter
}

export type SupportMechanic = SurfaceSupport | ConveyorSupport

export interface EmitterMechanic {
  type: 'emitter'
  subtype: 'ray'
  offset: Tuple3
  direction: Tuple3
  range: number
  // Ordered pool of unit-length meshes along local Y. Limits branches and bounces.
  segmentPaths: string[]
}

interface Aperture {
  offset: Tuple3
  radius: number
}

export type OpticMechanic = Aperture &
  (
    | { type: 'optic'; subtype: 'mirror'; normal: Tuple3 }
    | {
        type: 'optic'
        subtype: 'splitter'
        firstDirection: Tuple3
        secondDirection: Tuple3
        // A third outward direction makes every port bidirectional. The angle is a half-angle in degrees.
        thirdDirection?: Tuple3
        acceptanceAngle?: number
      }
  )

interface ReceiverSensor extends Aperture {
  type: 'sensor'
  subtype: 'receiver'
  normal: Tuple3
}

export interface PathMechanic {
  type: 'path'
  subtype: 'polyline'

  // Ordered world-space points, baked once by the exporter.
  points: Tuple3[]
}

export interface CrossingMechanic {
  type: 'crossing'
  subtype: 'perspective'
  fromPath: string
  toPath: string
  occluderPath?: string

  // A convex quad in world space, ordered around its perimeter.
  revealSurface?: [Tuple3, Tuple3, Tuple3, Tuple3]
  snapAngle: number
  approachClearance: number
  departureClearance: number
}

interface WalkInteraction {
  type: 'interaction'
  subtype: 'walk'
  path: string
  speed: number
  slopeSpeed?: number
  stepLength: number
  pickRadius: number
  markerPath?: string
  isStepAligned?: boolean
  walkAction?: string
  idleAction?: string
  ascendAction?: string
  descendAction?: string
  // Opposing limb pairs rotate about local Z. The walking model faces +X.
  leftLegPath?: string
  rightLegPath?: string
  leftArmPath?: string
  rightArmPath?: string
}

export type InteractionMechanic = WalkInteraction | DragInteraction | { type: 'interaction'; subtype: 'tap' }

interface DragInteraction {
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

export type SensorMechanic = PresenceSensor | ImpactSensor | ReceiverSensor | AnimationSensor

interface AnimationSensor {
  type: 'sensor'
  subtype: 'animation'
  animation: string
  model?: string
}

interface ImpactSensor {
  type: 'sensor'
  subtype: 'impact'
  minimumSpeed: number
  cooldown: number
}

interface PresenceSensor {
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

export interface SequenceTransition {
  source: SignalReference
  target: string
}

export interface SequenceStep {
  name: string
  transitions: SequenceTransition[]
}

export interface SequenceCondition {
  type: 'condition'
  subtype: 'sequence'
  initialStep: string
  steps: SequenceStep[]
}

export type ConditionMechanic = SignalCondition | SequenceCondition

interface SignalCondition {
  type: 'condition'
  subtype: 'signal'
  operation: 'all' | 'any' | 'not'
  inputs: SignalReference[]
  isLatched: boolean
  activationDelay: number
  releaseDelay: number
}

interface ActuatorSettings {
  type: 'actuator'
  source: SignalReference

  // Seconds for a full transition in either direction. Zero is immediate.
  activationDuration?: number
  easing?: 'linear' | 'easeIn' | 'easeOut' | 'easeInOut'
}

export interface MagnetActuator {
  type: 'actuator'
  subtype: 'magnet'
  source: SignalReference
  acceptedPaths: string[]
  captureDistance: number
}

export interface TransformTarget {
  name: string
  source: SignalReference
  offset: Tuple3
  yawOffset?: number
}

export type TransformActuator = SingleTransform | TargetTransform

interface TargetTransform extends Omit<ActuatorSettings, 'source'> {
  subtype: 'transform'
  targets: TransformTarget[]
  source?: never
  offset?: never
  yawOffset?: never
  isYawIncremental?: never
}

interface SingleTransform extends ActuatorSettings {
  subtype: 'transform'
  targets?: never
  offset: Tuple3
  yawOffset?: number
  // Advance in the same direction on both activation and deactivation.
  isYawIncremental?: boolean
}

export interface LightActuator extends ActuatorSettings {
  subtype: 'light'
  activeIntensity?: number
  activeColor?: Tuple3
  activeRange?: number
  activeConeAngle?: number
  activeConeFalloff?: number
}

export interface MaterialActuator extends ActuatorSettings {
  subtype: 'material'
  material: string
  /** Brief emission along U at a fixed V during activation. Width is in UV units. */
  emissionSweep?: { color: Tuple3; intensity: number; center: number; width: number }
  activeEmissionMultiplier?: number
  activeBaseColor?: Tuple3
  activeEmissionColor?: Tuple3
  activeRoughness?: number
  activeMetallic?: number
}

export interface AudioActuator extends ActuatorSettings {
  subtype: 'audio'
  sound: string
  playback: 'onActivate' | 'onDeactivate' | 'whileActive'
}

export interface MessageActuator {
  type: 'actuator'
  subtype: 'message'
  source: SignalReference | 'sceneStart'
  title?: string
  text: string
}

export interface SetActuator extends ActuatorSettings {
  subtype: 'set'
  target: string
  transition?: 'instant' | 'fade'
}

export type ActuatorMechanic =
  SetActuator | MagnetActuator | TransformActuator | LightActuator | MaterialActuator | AudioActuator | MessageActuator

export type MechanismSettings =
  | PathMechanic
  | CrossingMechanic
  | EmitterMechanic
  | OpticMechanic
  | SupportMechanic
  | InteractionMechanic
  | SensorMechanic
  | ConditionMechanic
  | ActuatorMechanic

export interface MechanismDefinition {
  type: 'mechanism'
  schemaVersion: 4
  settings: MechanismSettings
}

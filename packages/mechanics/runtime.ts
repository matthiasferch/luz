import { AnimationSensor } from './animation-sensor'
import { Magnet } from './magnet'
import { TargetMotion } from './target-motion'
import { Sequence } from './sequence'
import { easeProgress } from './easing'
import { PerspectiveCrossing } from './perspective-crossing'
import type { Occluder } from './perspective-crossing'
import { WalkPath } from './walk-path'
import { WalkRoute } from './walk-route'
import type { Camera } from '@luz/core'
import { OpticalSystem } from './optics'
import { SignalRecorder } from './history'
import type { SignalHistory } from './history'
import type { MechanicInspection, MechanicsInspection, SensorEvaluation } from './inspection'
import type {
  AudioActuator,
  MessageActuator,
  MagnetActuator,
  SetActuator,
  ActuatorMechanic,
  InteractionMechanic,
  LightActuator,
  MaterialActuator,
  Tuple3
} from '@luz/formats'
import { isLight } from '@luz/core'
import type { Component, Entity, Light, MaterialOverrides } from '@luz/core'
import type { MechanismSettings, SupportMechanic, SensorMechanic, SignalReference } from '@luz/formats'
import { readDefinition } from '@luz/serialization'
import { Quaternion, Vector3 } from '@luz/math'
import {
  Cuboid,
  isBody,
  isCuboid,
  isCylinder,
  sweepVolume,
  CollisionDispatcher,
  calculateColliderBoundingBox,
  canCollide
} from '@luz/physics'
import type { Body, Collider, SweepHit } from '@luz/physics'
import { Mechanism, validateMechanismSettings, validateSignalReference } from './mechanism'

type Drag = Extract<InteractionMechanic, { subtype: 'drag' }>
interface Shipment {
  conveyor: Extract<SupportMechanic, { subtype: 'conveyor' }>
  origin: Vector3
  index: number
  isReturning: boolean
}

interface MaterialTarget extends Component, Occluder {
  readonly materials: Record<string, unknown>
  readonly materialOverrides: Map<string, MaterialOverrides>
}

const isMaterialTarget = (component: Component): component is MaterialTarget => component.type === 'model'

interface LightState {
  intensity?: number
  color?: Tuple3
  range?: number
  coneAngle?: number
  coneFalloff?: number
}

interface LightTarget {
  light: Light
  original: LightState
  active: LightState
}

function bindLight(light: Light, settings: LightActuator): LightTarget {
  const original: LightState = {}

  if (settings.activeIntensity !== undefined) {
    original.intensity = light.intensity
  }

  if (settings.activeColor) {
    original.color = [light.color.x, light.color.y, light.color.z]
  }

  if (settings.activeRange !== undefined) {
    if (light.isDirectional) {
      throw new Error('Light actuator range requires a point or spot light')
    }

    original.range = light.range
  }

  if (settings.activeConeAngle !== undefined) {
    original.coneAngle = light.coneAngle
  }

  if (settings.activeConeFalloff !== undefined) {
    original.coneFalloff = light.coneFalloff
  }

  if (light.lightType !== 'spot' && (original.coneAngle !== undefined || original.coneFalloff !== undefined)) {
    throw new Error('Light actuator cone settings require a spot light')
  }

  const active: LightState = {
    intensity: settings.activeIntensity,
    color: settings.activeColor,
    range: settings.activeRange,
    coneAngle: settings.activeConeAngle,
    coneFalloff: settings.activeConeFalloff
  }

  if (light.lightType === 'spot' && (active.coneFalloff ?? light.coneFalloff) > (active.coneAngle ?? light.coneAngle)) {
    throw new Error('Light actuator cone falloff must not exceed its angle')
  }

  return { light, original, active }
}

function interpolate(original: number, active: number, weight: number): number {
  return original * (1 - weight) + active * weight
}

function applyLight({ light, original, active }: LightTarget, weight: number): void {
  if (original.intensity !== undefined && active.intensity !== undefined) {
    light.intensity = interpolate(original.intensity, active.intensity, weight)
  }

  if (original.color && active.color) {
    for (let index = 0; index < 3; index++) {
      light.color[index] = interpolate(original.color[index], active.color[index], weight)
    }
  }

  if (original.range !== undefined && active.range !== undefined) {
    light.range = interpolate(original.range, active.range, weight)
  }

  if (original.coneAngle !== undefined && active.coneAngle !== undefined) {
    light.coneAngle = interpolate(original.coneAngle, active.coneAngle, weight)
  }

  if (original.coneFalloff !== undefined && active.coneFalloff !== undefined) {
    light.coneFalloff = interpolate(original.coneFalloff, active.coneFalloff, weight)
  }
}

interface Binding {
  path: string
  name: string
  entity: Entity
  settings: MechanismSettings
  initialPosition: Vector3
  initialRotation: Quaternion
  appliedYaw?: number
  yawTravel?: number
  elapsed: number
  isActive: boolean
  isDesired: boolean
  weight: number
  sensor?: SensorEvaluation
  animation?: AnimationSensor
  pulseCount?: number
  impactBody?: Body
  magnet?: Magnet
  sequence?: Sequence
  outputs: SignalReference['output'][]
  motion?: TargetMotion
  walk?: WalkRoute
  crossing?: PerspectiveCrossing
  impactCooldown?: number
  lightTargets?: LightTarget[]
  materialTargets?: MaterialTarget[]
  materialOverrides?: MaterialOverrides
  isSweepSuppressed?: boolean
}

function refreshBody(entity: Entity): void {
  entity.updateTransform()

  for (const body of Object.values(entity.components).filter(isBody)) {
    body.resetMotion()
    body.applyTransform(entity)
  }
}

function advanceActivation(
  binding: Binding,
  settings: Exclude<ActuatorMechanic, MessageActuator | MagnetActuator>,
  isActive: boolean,
  deltaTime: number
): number {
  const duration = settings.activationDuration ?? 0

  if (!duration) {
    return Number(isActive)
  }

  const elapsed = binding.elapsed + (isActive ? deltaTime : -deltaTime)
  const tolerance = duration * 1e-10

  binding.elapsed = elapsed <= tolerance ? 0 : elapsed >= duration - tolerance ? duration : elapsed

  return easeProgress(binding.elapsed / duration, settings.easing)
}

function createOverrides(settings: MaterialActuator): MaterialOverrides {
  const baseColor = settings.activeBaseColor
  const emissionColor = settings.activeEmissionColor
  const sweep = settings.emissionSweep

  return {
    ...(sweep
      ? {
          emissionSweep: new Float32Array([...sweep.color.map((channel) => channel * sweep.intensity), 0]),
          sweepCenter: sweep.center
        }
      : {}),
    emissionMultiplier: settings.activeEmissionMultiplier ?? 1,
    baseColor: baseColor && new Float32Array(baseColor),
    emissionColor: emissionColor && new Float32Array(emissionColor),
    roughness: settings.activeRoughness,
    metallic: settings.activeMetallic
  }
}

const tolerance = 0.002
const upAxis = new Vector3([0, 1, 0])

function getSurfaceFrame(entity: Entity, settings: SupportMechanic) {
  const { y, w } = entity.rotation
  const cosine = 1 - 2 * y * y
  const sine = 2 * y * w
  const offsetX = settings.offset?.[0] ?? 0
  const offsetZ = settings.offset?.[1] ?? 0

  return {
    cosine,
    sine,
    centerX: entity.translation.x + cosine * offsetX + sine * offsetZ,
    centerZ: entity.translation.z - sine * offsetX + cosine * offsetZ
  }
}

function getOutputs(settings: MechanismSettings): SignalReference['output'][] {
  if (
    settings.type === 'path' ||
    settings.subtype === 'mirror' ||
    settings.subtype === 'surface' ||
    settings.subtype === 'message' ||
    settings.subtype === 'audio' ||
    settings.subtype === 'set'
  ) {
    return []
  }

  if (settings.subtype === 'animation') {
    return ['started', 'playing', 'completed', 'looped']
  }

  if (settings.subtype === 'magnet') {
    return ['active', 'inactive']
  }

  if (settings.subtype === 'sequence') {
    return ['active', 'completed', ...settings.steps.map((step) => `step:${step.name}` as const)]
  }

  if (settings.subtype === 'transform' && settings.targets) {
    return [
      'active',
      'inactive',
      'transition',
      'atTarget',
      ...settings.targets.map((target) => `target:${target.name}` as const)
    ]
  }

  if (settings.subtype === 'walk') {
    return ['active', 'step']
  }

  if (settings.type === 'crossing') {
    return ['aligned', 'crossing']
  }

  return settings.type === 'actuator' ? ['active', 'inactive', 'transition'] : ['active']
}

export class MechanicsRuntime {
  onMessage?: (settings: MessageActuator) => void
  onSetRequest?: (settings: SetActuator) => void
  onAudioChange?: (settings: AudioActuator, isActive: boolean, reason: 'signal' | 'reset' | 'cancel') => void

  private hasStarted = false

  private readonly audioBindings: Binding[] = []
  private readonly animations: AnimationSensor[] = []
  private readonly localSources = new Map<SignalReference, string>()

  private bindings: Binding[] = []

  private readonly signalBindings = new Map<string, Map<string, Binding>>()

  private optics?: OpticalSystem

  private readonly walks: WalkRoute[] = []

  private hasCrossingView = false

  private readonly crossings: PerspectiveCrossing[] = []

  get isCrossing(): boolean {
    return this.walks.some((route) => !!route.currentCrossing)
  }

  getCrossingSnap(yaw: number, pitch: number): number | undefined {
    let correction: number | undefined

    for (const crossing of this.crossings) {
      const angle = crossing.getSnap(yaw, pitch)

      if (angle !== undefined && (correction === undefined || Math.abs(angle) < Math.abs(correction))) {
        correction = angle
      }
    }

    return correction
  }

  releaseCrossings(next?: MechanicsRuntime): void {
    for (const walk of this.walks) {
      if (!next?.walks.includes(walk)) {
        walk.clearDepth()
      }
    }

    // A local crossing may be masking a model shared by subsequent sets.
    for (const crossing of this.crossings) {
      if (!next?.crossings.includes(crossing)) {
        crossing.reset()
      }
    }
  }

  updateCrossingView(camera: Camera): void {
    for (const crossing of this.crossings) {
      crossing.updateView(camera)
    }

    for (const walk of this.walks) {
      walk.updateDepth()
    }

    // The first camera view establishes alignment without triggering one-shot cues.
    if (!this.hasCrossingView) {
      this.hasCrossingView = true

      for (const binding of this.bindings) {
        const { settings } = binding

        if ((settings.subtype !== 'audio' && settings.subtype !== 'material') || settings.source.output !== 'aligned') {
          continue
        }

        if (settings.subtype === 'audio' && settings.playback !== 'whileActive') {
          this.updateAudio(binding, 'reset')
        } else if (settings.subtype === 'material' && settings.emissionSweep) {
          binding.isSweepSuppressed = this.getOutput(settings.source)
        }
      }
    }
  }

  walkTo(camera: Camera, x: number, y: number): boolean {
    if (this.isCrossing) {
      return true
    }

    this.updateCrossingView(camera)

    return this.walks.some((walk) => walk.selectDestination(camera, x, y))
  }

  private readonly taps = new Map<string, Binding>()
  private readonly interactions = new Map<string, Binding>()

  private entities = new Map<string, Entity>()
  private supports = new Map<string, string>()

  private readonly shipments = new Map<string, Shipment>()

  private dragOrigins = new Map<string, Vector3>()
  private colliders: Collider[] = []
  private heldPath?: string
  private controlledBody?: Body
  private stackOffset = 0
  private tick = 0
  private time = 0

  private readonly signalRecorder = new SignalRecorder()

  private blockedReasons = new Map<string, 'unsupported' | 'collision'>()
  private signalOrder: Binding[] = []
  private outputs: Record<string, SignalReference> = {}

  private readonly dispatcher = new CollisionDispatcher()

  get isEnabled(): boolean {
    return this.bindings.length > 0
  }

  *iteratePolylines(): IterableIterator<readonly Readonly<Tuple3>[]> {
    for (const { settings } of this.bindings) {
      if (settings.type === 'path') {
        yield settings.points
      }
    }
  }

  get tappablePaths(): string[] {
    return [...this.taps.keys()]
  }

  tap(path: string): boolean {
    const binding = this.taps.get(path)

    if (!binding || this.heldPath !== undefined || this.isTurning(path)) {
      return false
    }

    binding.isActive = !binding.isActive

    return true
  }

  get draggablePaths(): string[] {
    return [...this.interactions.keys()]
  }

  getInteraction(path: string): Drag {
    return structuredClone(this.getBinding(path, 'interaction').settings as Drag)
  }

  readSignal(reference: SignalReference): boolean {
    validateSignalReference(reference)

    return this.getOutput(reference)
  }

  private getOutput(reference: SignalReference): boolean {
    const binding = this.resolveSignal(reference)

    if (binding.animation) {
      return binding.animation.read(reference.output)
    }

    if (reference.output === 'aligned') {
      return binding.crossing!.isAligned
    }

    if (reference.output === 'crossing') {
      return this.walks.some((walk) => walk.currentCrossing === binding.crossing)
    }

    if (reference.output === 'step') {
      return binding.walk!.hasStepped
    }

    if (binding.sequence) {
      return binding.sequence.read(reference.output)
    }

    if (binding.motion) {
      const isSettled = binding.motion.progress === 1

      if (reference.output === 'transition') {
        return !isSettled
      }

      if (reference.output === 'atTarget') {
        return isSettled
      }

      if (reference.output.startsWith('target:')) {
        return isSettled && !!binding.motion.target && reference.output === 'target:' + binding.motion.target.name
      }

      return isSettled && (reference.output === 'inactive' ? !binding.motion.target : !!binding.motion.target)
    }

    if (reference.output === 'transition') {
      return binding.weight > 0 && binding.weight < 1
    }

    return reference.output === 'inactive' ? binding.weight === 0 : binding.isActive
  }

  getSignal(name: string): boolean | undefined {
    return Object.prototype.hasOwnProperty.call(this.outputs, name) ? this.readSignal(this.outputs[name]) : undefined
  }

  inspect(): MechanicsInspection {
    const toTuple = (vector: Vector3): Tuple3 => [vector.x, vector.y, vector.z]
    const components = this.bindings.map((binding): MechanicInspection => {
      const { path, name, entity, settings } = binding
      const body = Object.values(entity.components).find(isBody)
      const inspection: MechanicInspection = {
        path,
        name,
        settings: structuredClone(settings),
        position: toTuple(entity.parent ? entity.worldTranslation : entity.translation),
        isHeld: this.heldPath === path,
        inputs: [],
        blockedReason: this.blockedReasons.get(path)
      }

      const outputs = binding.outputs

      if (outputs.length) {
        inspection.outputs = Object.fromEntries(
          outputs.map((output) => [output, this.getOutput({ entityPath: path, mechanic: name, output })])
        )
      }

      if (body) {
        const bounds = calculateColliderBoundingBox(body.volume)

        inspection.bounds = { minimum: toTuple(bounds.minimum), maximum: toTuple(bounds.maximum) }
        inspection.footPoint = [body.volume.center.x, bounds.minimum.y, body.volume.center.z]
      }

      if (settings.type === 'support') {
        if (settings.subtype === 'conveyor' && settings.diverter) {
          const reference = settings.diverter.source

          inspection.inputs = [{ reference: { ...reference }, isActive: this.getOutput(reference) }]
        }

        const y = inspection.position[1]
        const { cosine, sine, centerX, centerZ } = getSurfaceFrame(entity, settings)
        const width = Math.abs(cosine) * settings.halfSize[0] + Math.abs(sine) * settings.halfSize[1]
        const depth = Math.abs(sine) * settings.halfSize[0] + Math.abs(cosine) * settings.halfSize[1]

        inspection.bounds = {
          minimum: [centerX - width, y + settings.height, centerZ - depth],
          maximum: [centerX + width, y + settings.height, centerZ + depth]
        }
      } else if (settings.subtype === 'presence') {
        const center = Vector3.add(entity.translation, new Vector3(settings.offset))

        inspection.bounds = {
          minimum: toTuple(Vector3.subtract(center, new Vector3(settings.shape.extents))),
          maximum: toTuple(Vector3.add(center, new Vector3(settings.shape.extents)))
        }
        inspection.sensor = binding.sensor ? structuredClone(binding.sensor) : undefined
      } else if (settings.subtype === 'drag') {
        inspection.supportPath = this.supports.get(path)
      } else if (settings.subtype === 'sequence') {
        inspection.inputs = settings.steps.flatMap((step) =>
          step.transitions.map(({ source }) => ({ reference: { ...source }, isActive: this.getOutput(source) }))
        )
      } else if (settings.subtype === 'transform' && settings.targets) {
        inspection.inputs = settings.targets.map(({ source }) => ({
          reference: { ...source },
          isActive: this.getOutput(source)
        }))

        const motion = binding.motion!
        const target = Vector3.add(binding.initialPosition, new Vector3(motion.target?.offset ?? [0, 0, 0]))

        inspection.motion = {
          inactivePosition: toTuple(binding.initialPosition),
          activePosition: toTuple(target),
          target: toTuple(target),
          progress: motion.progress
        }
      } else if (settings.type === 'condition') {
        inspection.inputs = settings.inputs.map((reference) => ({
          reference: { ...reference },
          isActive: this.getOutput(reference)
        }))
      } else if (settings.type === 'actuator' && settings.source !== 'sceneStart') {
        const isActive = this.getOutput(settings.source)

        const reference = {
          ...settings.source,
          entityPath: this.localSources.get(settings.source) ?? settings.source.entityPath
        }

        inspection.inputs = [{ reference, isActive }]

        if (settings.type === 'actuator' && settings.subtype === 'transform') {
          const activePosition = Vector3.add(binding.initialPosition, new Vector3(settings.offset))

          inspection.motion = {
            inactivePosition: toTuple(binding.initialPosition),
            activePosition: toTuple(activePosition),
            target: toTuple(isActive ? activePosition : binding.initialPosition),
            progress: binding.weight
          }
        } else if (settings.subtype === 'material') {
          inspection.emissionMultiplier =
            binding.materialTargets?.[0].materialOverrides.get(settings.material)?.emissionMultiplier ?? 1
        } else if (settings.subtype === 'light') {
          inspection.intensities = Object.values(entity.components)
            .filter(isLight)
            .map((light) => light.intensity)
        }
      }

      if ((settings.type === 'sensor' && settings.subtype !== 'animation') || settings.subtype === 'signal') {
        const isLatched = settings.subtype === 'signal' && settings.isLatched && binding.isActive
        const delay =
          settings.subtype === 'impact' || settings.subtype === 'receiver'
            ? 0
            : binding.isDesired
              ? settings.activationDelay
              : settings.releaseDelay

        inspection.signal = {
          isActive: binding.isActive,
          isDesired: binding.isDesired,
          isLatched,
          elapsed: binding.elapsed,
          remaining: !isLatched && binding.isDesired !== binding.isActive ? Math.max(0, delay - binding.elapsed) : 0
        }
      }

      return inspection
    })

    return { tick: this.tick, components, outputs: structuredClone(this.outputs) }
  }

  setSignalRecording(isRecording: boolean): void {
    if (this.signalRecorder.isRecording === isRecording) {
      return
    }

    this.signalRecorder.isRecording = isRecording

    if (isRecording) {
      this.clearSignalHistory()
    }
  }

  clearSignalHistory(): void {
    this.signalRecorder.clear(this.tick, this.time)
    this.recordSignals()
  }

  inspectSignalHistory(): SignalHistory {
    return this.signalRecorder.inspect()
  }

  private recordSignals(): void {
    if (!this.signalRecorder.isRecording) {
      return
    }

    const signals = this.bindings.flatMap((binding) => {
      const { path, name, settings } = binding

      return binding.outputs.map((output) => {
        const isActive = this.getOutput({ entityPath: path, mechanic: name, output })

        return {
          path,
          name,
          output,
          isActive,
          isDesired:
            (settings.type === 'sensor' && !binding.animation) || settings.subtype === 'signal'
              ? binding.isDesired
              : isActive,
          isLatched: settings.subtype === 'signal' && settings.isLatched && isActive
        }
      })
    })

    this.signalRecorder.record(this.tick, this.time, signals)
  }

  private resolveSignal(reference: SignalReference): Binding {
    const path = this.localSources.get(reference) ?? reference.entityPath
    const binding = this.signalBindings.get(path)?.get(reference.mechanic)

    if (!binding || !binding.outputs.includes(reference.output)) {
      throw new Error(`Missing ${reference.output} output: ${reference.entityPath}/${reference.mechanic}`)
    }

    return binding
  }

  private getBinding(path: string, type: MechanismSettings['type']): Binding {
    const binding =
      type === 'interaction'
        ? this.interactions.get(path)
        : this.bindings.find((entry) => entry.path === path && entry.settings.type === type)

    if (!binding) {
      throw new Error(`Mechanism '${path}' must have a ${type} component`)
    }

    return binding
  }

  private getBody(path: string, canUseCylinder = false): Body {
    const body = Object.values(this.entities.get(path)?.components ?? {}).find(isBody)

    if (
      !body ||
      body.motionType === 'static' ||
      !(isCuboid(body.volume) || (canUseCylinder && isCylinder(body.volume)))
    ) {
      const shape = canUseCylinder ? 'cuboid or cylinder' : 'cuboid'

      throw new Error(`Mechanism '${path}' requires a dynamic or kinematic ${shape} body`)
    }

    return body
  }

  private connectPaths(): Map<string, WalkPath> {
    const paths = new Map<string, WalkPath>()

    for (const { path, settings } of this.bindings) {
      if (settings.type === 'path') {
        paths.set(path, new WalkPath(settings))
      }
    }

    const occluders = new Set<string>()

    for (const binding of this.bindings) {
      const { settings } = binding

      if (settings.type !== 'crossing') {
        continue
      }

      const from = paths.get(settings.fromPath)
      const to = paths.get(settings.toPath)

      if (!from || !to || from.exit || to.entry) {
        throw new Error(`Crossing '${binding.path}' needs two paths with available endpoints`)
      }

      const entity = settings.occluderPath ? this.entities.get(settings.occluderPath) : undefined
      const occluder = Object.values(entity?.components ?? {}).filter(isMaterialTarget)

      if (settings.occluderPath) {
        if (!occluder.length || occluders.has(settings.occluderPath)) {
          throw new Error(`Crossing '${binding.path}' requires a dedicated occluding model`)
        }

        occluders.add(settings.occluderPath)
      }

      binding.crossing ??= new PerspectiveCrossing(
        settings,
        from.segments[from.segments.length - 1].end,
        to.segments[0].start,
        occluder,
        entity
      )
      from.exit = binding.crossing
      to.entry = binding.crossing

      this.crossings.push(binding.crossing)
    }

    for (const path of paths.values()) {
      path.validate()
    }

    return paths
  }

  bind(
    entries: Iterable<[string, Entity]>,
    colliders: Collider[] = [],
    outputs: Record<string, SignalReference> = {},
    previous?: MechanicsRuntime
  ): void {
    this.releaseControl()

    for (const { settings, materialTargets, lightTargets } of this.bindings) {
      for (const target of lightTargets ?? []) {
        applyLight(target, 0)
      }

      if (settings.subtype === 'material') {
        for (const model of materialTargets ?? []) {
          model.materialOverrides.delete(settings.material)
        }
      }
    }

    this.entities = new Map(entries)
    this.bindings = []

    this.signalBindings.clear()
    this.interactions.clear()
    this.taps.clear()
    this.releaseCrossings()

    this.walks.length = 0
    this.crossings.length = 0
    this.colliders = colliders

    readDefinition(outputs, 'Scene signals')

    if (Object.keys(outputs).some((name) => !name.trim())) {
      throw new Error('Exported signal names must be nonempty')
    }

    this.outputs = outputs
    this.signalOrder = []
    this.audioBindings.length = 0
    this.animations.length = 0

    this.localSources.clear()

    // Only shared objects retain identity across sets. A reused path alone is insufficient.
    const retained = new Map(previous?.bindings.map((binding) => [binding.settings, binding]))

    for (const [path, entity] of this.entities) {
      const types = new Set<string>()

      for (const [name, component] of Object.entries(entity.components)) {
        if (!(component instanceof Mechanism)) {
          continue
        }

        const settings = component.settings

        validateMechanismSettings(settings)

        const isMaterial = settings.subtype === 'material'
        const isTransformIndependent =
          settings.type === 'crossing' ||
          settings.type === 'path' ||
          settings.subtype === 'impact' ||
          settings.subtype === 'animation' ||
          settings.subtype === 'magnet' ||
          settings.subtype === 'sequence' ||
          (settings.subtype === 'transform' && !Object.values(entity.components).some(isBody)) ||
          isMaterial ||
          settings.subtype === 'light' ||
          settings.subtype === 'message' ||
          settings.subtype === 'audio' ||
          settings.subtype === 'set'
        const type =
          settings.type === 'support'
            ? 'support'
            : isMaterial
              ? `actuator/material/${settings.material}`
              : `${settings.type}/${settings.subtype}`

        if (
          types.has(type) &&
          settings.subtype !== 'message' &&
          settings.subtype !== 'audio' &&
          settings.subtype !== 'set' &&
          !['sensor', 'condition'].includes(settings.type)
        ) {
          throw new Error(`Duplicate ${type} on '${path}'`)
        }

        types.add(type)

        if (!isTransformIndependent && retained.get(settings)?.entity !== entity) {
          const { x, y, z } = entity.rotation
          const canRotate = settings.subtype === 'drag' || settings.subtype === 'walk'
          const axes = canRotate ? [x, z] : [x, y, z]

          if (entity.parent || axes.some((value) => Math.abs(value) > 1e-6)) {
            const orientation = canRotate ? 'an upright' : 'an axis-aligned'

            throw new Error(`Mechanism '${path}' must be ${orientation} scene root; apply rotation in Blender`)
          }
        }

        if (
          (!isTransformIndependent || settings.subtype === 'transform') &&
          entity.animationMixer?.hasActiveAnimations
        ) {
          throw new Error(`Mechanism '${path}' cannot also play transform animations`)
        }

        const existing = retained.get(settings)
        const binding: Binding =
          existing?.entity === entity
            ? { ...existing }
            : {
                path,
                name,
                entity,
                settings,
                outputs: getOutputs(settings),
                initialPosition: entity.translation.clone(),
                initialRotation: entity.rotation.clone(),
                weight: 0,
                elapsed: 0,
                isActive: false,
                isDesired: false
              }

        this.bindings.push(binding)

        if (binding.outputs.length) {
          const signals = this.signalBindings.get(path) ?? new Map<string, Binding>()

          signals.set(name, binding)
          this.signalBindings.set(path, signals)
        }

        if (settings.subtype === 'drag') {
          this.interactions.set(path, binding)
        } else if (settings.subtype === 'tap') {
          this.taps.set(path, binding)
        }
      }
    }

    const paths = this.connectPaths()
    const loads = new Set<string>()

    for (const binding of this.bindings) {
      const { path, settings, entity } = binding

      if (settings.subtype === 'drag') {
        this.getBinding(settings.surfacePath, 'support')
      }

      if (settings.subtype === 'walk') {
        if (Object.values(entity.components).some(isBody)) {
          throw new Error('Walk requires an actor without a physics body')
        }

        binding.walk ??= new WalkRoute(entity, settings, this.entities, paths)

        this.walks.push(binding.walk)
      } else if (settings.type === 'interaction') {
        this.getBody(path, settings.subtype === 'tap')
      }

      if (settings.subtype === 'sequence') {
        binding.sequence ??= new Sequence(settings)

        for (const step of settings.steps) {
          for (const transition of step.transitions) {
            this.resolveSignal(transition.source)
          }
        }
      }

      if (settings.type === 'actuator' && settings.source !== 'sceneStart') {
        if (settings.source?.entityPath === '.') {
          this.localSources.set(settings.source, path)
        }

        if (settings.subtype === 'magnet') {
          const cargo = settings.acceptedPaths.map((target) => {
            const item = this.entities.get(target)

            if (
              !item ||
              item.parent ||
              item.animationMixer?.hasActiveAnimations ||
              loads.has(target) ||
              this.getBody(target).motionType !== 'kinematic' ||
              this.bindings.some(
                (other) => other.entity === item && ['drag', 'transform', 'walk'].includes(other.settings.subtype)
              )
            ) {
              throw new Error('Magnet loads must be independent kinematic cuboids without other motion')
            }

            loads.add(target)

            return item
          })

          binding.magnet ??= new Magnet(entity, cargo, settings.captureDistance, refreshBody)
        } else if (settings.subtype === 'transform') {
          if (settings.targets) {
            binding.motion ??= new TargetMotion()
          }

          if (Object.values(entity.components).some(isBody) && this.getBody(path, true).motionType !== 'kinematic') {
            throw new Error(`Transform actuator '${path}' requires a kinematic cuboid or cylinder body`)
          }

          if (
            (settings.targets || !settings.yawOffset || settings.offset.some((value) => value !== 0)) &&
            Object.values(entity.components).some(
              (component) => component instanceof Mechanism && component.settings.subtype === 'drag'
            )
          ) {
            throw new Error(`'${path}' cannot combine dragging and driven motion`)
          }
        } else if (settings.subtype === 'material') {
          binding.materialOverrides = createOverrides(settings)
          binding.materialTargets = Object.values(entity.components)
            .filter(isMaterialTarget)
            .filter((model) => Object.prototype.hasOwnProperty.call(model.materials, settings.material))

          if (!binding.materialTargets.length) {
            throw new Error(`Material actuator '${path}' requires material '${settings.material}' on its own entity`)
          }
        } else if (settings.subtype === 'audio') {
          if (entity.components[settings.sound]?.type !== 'sound') {
            throw new Error(
              `Audio actuator '${path}/${binding.name}' requires sound '${settings.sound}' on its own entity`
            )
          }

          this.audioBindings.push(binding)
        } else if (settings.subtype === 'light' && !binding.lightTargets) {
          binding.lightTargets = Object.values(entity.components)
            .filter(isLight)
            .map((light) => bindLight(light, settings))

          if (!binding.lightTargets.length) {
            throw new Error(`Light actuator '${path}' requires a light`)
          }
        }
      }

      if (settings.subtype === 'animation') {
        const owner = settings.model === undefined ? entity : entity.components[settings.model]
        const playback = owner?.animationMixer?.animations[settings.animation]

        if (!playback) {
          throw new Error(
            `Animation sensor '${path}/${binding.name}' requires animation '${settings.animation}' on '${settings.model ?? path}'`
          )
        }

        if (binding.animation?.playback !== playback) {
          binding.animation = new AnimationSensor(playback)
        }

        this.animations.push(binding.animation)
      }

      if (settings.subtype === 'impact') {
        const body = Object.values(entity.components).find(isBody)

        if (body?.motionType !== 'dynamic') {
          throw new Error(`Impact sensor '${path}' requires a dynamic body`)
        }

        binding.impactBody = body
      }

      if (settings.subtype === 'presence') {
        for (const acceptedPath of settings.acceptedPaths) {
          if (!Object.values(this.entities.get(acceptedPath)?.components ?? {}).some(isBody)) {
            throw new Error(`Sensor '${path}/${settings.type}' requires a body at '${acceptedPath}'`)
          }

          if (settings.isSupportRequired) {
            this.getBinding(acceptedPath, 'interaction')
          }
        }
      }
    }

    const pending = new Set<Binding>()
    const visited = new Set<Binding>()
    const visit = (binding: Binding): void => {
      if (visited.has(binding)) {
        return
      }

      if (pending.has(binding)) {
        throw new Error(`Signal cycle at '${binding.path}/${binding.name}'`)
      }

      pending.add(binding)

      if (binding.settings.subtype === 'conveyor' && binding.settings.diverter) {
        visit(this.resolveSignal(binding.settings.diverter.source))
      }

      // Sequence outputs are fixed for the whole tick. Their transition guards are sampled after movement.
      if (binding.settings.subtype === 'signal') {
        binding.settings.inputs.forEach((input) => visit(this.resolveSignal(input)))
        this.signalOrder.push(binding)
      } else if (binding.settings.type === 'actuator') {
        if (binding.settings.subtype === 'transform' && binding.settings.targets) {
          for (const target of binding.settings.targets) {
            visit(this.resolveSignal(target.source))
          }
        } else if (binding.settings.source !== 'sceneStart') {
          visit(this.resolveSignal(binding.settings.source))
        }

        this.signalOrder.push(binding)
      }

      pending.delete(binding)
      visited.add(binding)
    }

    this.bindings.forEach(visit)

    this.optics = this.bindings.some((b) => b.settings.type === 'emitter')
      ? new OpticalSystem(this.entities, this.bindings, colliders)
      : undefined

    Object.values(outputs).forEach((reference) => {
      validateSignalReference(reference)
      this.resolveSignal(reference)
    })

    // Stage resets and set changes keep the same scene lifetime.
    this.hasStarted = previous?.hasStarted ?? this.hasStarted
    this.signalRecorder.isRecording = previous?.signalRecorder.isRecording ?? this.signalRecorder.isRecording

    this.initialize(previous)

    for (const path of this.interactions.keys()) {
      if (previous?.entities.get(path) === this.entities.get(path)) {
        continue
      }

      const entity = this.entities.get(path)!
      const surface = this.getBinding(this.getInteraction(path).surfacePath, 'support')
      const body = this.getBody(path)
      const volume = body.volume as Cuboid
      const height = surface.entity.translation.y + (surface.settings as SupportMechanic).height

      body.applyTransform(entity)

      if (
        (Math.abs(volume.center.y - volume.extents.y - height) >= tolerance &&
          !this.findStackSupport(body, tolerance, surface)) ||
        !this.canSupport(path, entity.translation, entity.translation, surface)
      ) {
        throw new Error(`Drag interaction '${path}' must rest completely on its supporting surface`)
      }
    }
  }

  reset(isSceneRestart = false): void {
    if (isSceneRestart) {
      this.hasStarted = false
    }

    this.initialize()
  }

  private initialize(previous?: MechanicsRuntime): void {
    this.releaseControl()

    this.tick = 0
    this.time = 0
    this.hasCrossingView = false

    this.blockedReasons.clear()
    this.supports.clear()
    this.shipments.clear()
    this.dragOrigins.clear()

    for (const binding of this.bindings) {
      if (previous?.entities.get(binding.path) === binding.entity) {
        const support = previous.supports.get(binding.path)

        if (support && this.entities.get(support) === previous.entities.get(support)) {
          this.supports.set(binding.path, support)

          const shipment = previous.shipments.get(binding.path)

          if (shipment) {
            this.shipments.set(binding.path, { ...shipment })
          }
        }

        continue
      }

      binding.elapsed = 0
      binding.isActive = binding.settings.subtype === 'conveyor' || binding.settings.subtype === 'ray'
      binding.impactCooldown = 0
      binding.isDesired = false
      binding.sensor = undefined
      binding.weight = 0

      binding.animation?.reset()
      binding.magnet?.reset()
      binding.sequence?.reset()
      binding.motion?.reset()

      if (binding.settings.type === 'actuator' && binding.settings.subtype !== 'transform') {
        continue
      }

      binding.appliedYaw = 0
      binding.yawTravel = 0

      binding.entity.translation.set(binding.initialPosition)
      binding.entity.rotation.set(binding.initialRotation)
      binding.walk?.reset()
      binding.crossing?.reset()

      if (binding.settings.subtype === 'drag' && !this.getBody(binding.path).isDynamic) {
        this.supports.set(binding.path, binding.settings.surfacePath)
      }

      refreshBody(binding.entity)
    }

    for (const binding of this.audioBindings) {
      this.updateAudio(binding, 'reset')
    }

    this.optics?.trace()
    this.updateAppearance()
    this.clearSignalHistory()
  }

  private isTurning(path: string | undefined): boolean {
    return this.bindings.some(
      ({ path: target, settings, weight, motion }) =>
        target === path &&
        settings.subtype === 'transform' &&
        (motion ? motion.isTurning : !!settings.yawOffset && weight > 0 && weight < 1)
    )
  }

  beginDrag(path: string): boolean {
    if (
      !this.interactions.has(path) ||
      this.shipments.has(path) ||
      this.heldPath !== undefined ||
      this.isTurning(path) ||
      this.isTurning(this.supports.get(path))
    ) {
      return false
    }

    const entity = this.entities.get(path)!
    const body = this.getBody(path)

    if (body.isDynamic) {
      body.applyTransform(entity)

      const bottom = calculateColliderBoundingBox(body.volume).minimum.y
      const surface = this.findSupport(body.volume.center, bottom, 0.02) ?? this.findStackSupport(body, 0.02)

      if (!surface) {
        return false
      }

      const height = surface.entity.translation.y + (surface.settings as SupportMechanic).height

      if (!this.canSupport(path, entity.translation, entity.translation, undefined, height)) {
        return false
      }

      // Carry a stacked box at its pickup height over the supporting deck. Gravity takes over on release.
      this.stackOffset = bottom - height > 0.02 ? bottom - height : 0
      entity.translation.y += height + this.stackOffset - bottom

      body.setKinematicControl(true)

      this.controlledBody = body

      this.supports.set(path, surface.path)
    }

    this.heldPath = path

    this.setHeld(path, true, false)
    this.blockedReasons.delete(path)

    return true
  }

  endDrag(isCancelled = false): void {
    const path = this.heldPath

    this.releaseControl()

    if (path !== undefined) {
      this.setHeld(path, false, isCancelled)

      const support = this.supports.get(path)

      if (support && !isCancelled) {
        const { settings, entity } = this.getBinding(support, 'support')

        if (settings.subtype === 'conveyor') {
          const volume = this.getBody(path).volume
          const bottom = calculateColliderBoundingBox(volume).minimum.y
          const origin = Vector3.subtract(
            this.entities.get(path)!.translation,
            new Vector3([volume.center.x, bottom, volume.center.z])
          ).add(entity.translation)

          this.shipments.set(path, { conveyor: settings, origin, index: 0, isReturning: false })
          this.blockedReasons.delete(path)
        }
      }
    }
  }

  private advanceConveyors(deltaTime: number): void {
    for (const [path, shipment] of this.shipments) {
      const { conveyor, origin } = shipment
      const { diverter, route } = conveyor
      const entity = this.entities.get(path)!

      let remaining = conveyor.speed * deltaTime
      let previousBudget: number | undefined

      const start = entity.translation.clone()

      // Consume the full distance even when a tick crosses a junction or several short segments.
      while (remaining > 0) {
        const points = shipment.isReturning && diverter ? diverter.returnRoute : route
        const target = Vector3.add(origin, new Vector3(points[shipment.index]))
        const displacement = Vector3.subtract(target, entity.translation)
        const distance = displacement.magnitude

        if (distance > remaining) {
          entity.translation.add(displacement.scale(remaining / distance))
          break
        }

        entity.translation.set(target)

        remaining -= distance

        if (shipment.isReturning && shipment.index === points.length - 1) {
          // A signal cannot change within one tick. Skip any additional complete laps.
          if (previousBudget !== undefined) {
            const lap = previousBudget - remaining

            remaining = lap > 0 ? remaining % lap : 0
          }

          previousBudget = remaining
          shipment.isReturning = false
          shipment.index = 0
        } else if (!shipment.isReturning && shipment.index === route.length - 1) {
          this.shipments.delete(path)
          break
        }

        if (
          !shipment.isReturning &&
          diverter &&
          shipment.index === diverter.index &&
          !this.getOutput(diverter.source)
        ) {
          shipment.isReturning = true
          shipment.index = 0
        }

        shipment.index++
      }

      this.dragOrigins.set(path, start)
      refreshBody(entity)

      if (!this.shipments.has(path)) {
        const volume = this.getBody(path).volume
        const surface = this.findSupport(volume.center, calculateColliderBoundingBox(volume).minimum.y, tolerance)

        if (!surface) {
          throw new Error(`Conveyor carrying '${path}' must end on a support surface`)
        }

        this.supports.set(path, surface.path)
      }
    }
  }

  private releaseControl(): void {
    if (this.controlledBody && this.heldPath !== undefined) {
      this.controlledBody.setKinematicControl(false)

      this.controlledBody = undefined
      this.stackOffset = 0

      this.dragOrigins.delete(this.heldPath)
      this.supports.delete(this.heldPath)
    }

    this.heldPath = undefined
  }

  private setHeld(path: string, isHeld: boolean, isCancelled: boolean): void {
    const interaction = this.interactions.get(path)!

    interaction.isActive = isHeld

    for (const binding of this.audioBindings) {
      const settings = binding.settings

      if (settings.subtype === 'audio' && this.resolveSignal(settings.source) === interaction) {
        this.updateAudio(binding, isCancelled ? 'cancel' : 'signal')
      }
    }

    this.recordSignals()
  }

  private updateAudio(binding: Binding, reason: 'signal' | 'reset' | 'cancel'): void {
    const settings = binding.settings

    if (settings.subtype !== 'audio') {
      return
    }

    const isActive = this.getOutput(settings.source)
    const pulseCount = this.resolveSignal(settings.source).animation?.getPulseCount(settings.source.output)

    // Consecutive pulses can arrive without an intervening inactive tick.
    const isRetriggered = isActive && settings.playback === 'onActivate' && pulseCount !== binding.pulseCount

    binding.pulseCount = pulseCount

    if (reason !== 'signal' || binding.isActive !== isActive || isRetriggered) {
      binding.isActive = isActive

      this.onAudioChange?.(settings, isActive, reason)
    }
  }

  private findSupport(center: Vector3, bottom: number, threshold: number): Binding | undefined {
    return this.bindings.find(({ settings, entity }) => {
      if (settings.type !== 'support' || Math.abs(entity.translation.y + settings.height - bottom) >= threshold) {
        return false
      }

      const { cosine, sine, centerX, centerZ } = getSurfaceFrame(entity, settings)
      const x = center.x - centerX
      const z = center.z - centerZ

      return (
        Math.abs(cosine * x - sine * z) <= settings.halfSize[0] + 1e-6 &&
        Math.abs(sine * x + cosine * z) <= settings.halfSize[1] + 1e-6
      )
    })
  }

  private findStackSupport(body: Body, threshold: number, requiredSurface?: Binding): Binding | undefined {
    if (!body.isDynamic) {
      return
    }

    const bounds = calculateColliderBoundingBox(body.volume)

    for (const path of this.interactions.keys()) {
      const base = this.getBody(path)

      if (base === body || !base.isDynamic || !canCollide(body.volume, base.volume)) {
        continue
      }

      const contact = calculateColliderBoundingBox(base.volume)

      if (
        Math.abs(contact.maximum.y - bounds.minimum.y) >= threshold ||
        contact.maximum.x <= bounds.minimum.x ||
        contact.minimum.x >= bounds.maximum.x ||
        contact.maximum.z <= bounds.minimum.z ||
        contact.minimum.z >= bounds.maximum.z
      ) {
        continue
      }

      const surface = this.findSupport(base.volume.center, contact.minimum.y, threshold)

      if (surface && (!requiredSurface || requiredSurface === surface)) {
        return surface
      }
    }
  }

  private canSupport(
    path: string,
    start: Vector3,
    end: Vector3,
    requiredSurface?: Binding,
    supportHeight?: number
  ): boolean {
    const entity = this.entities.get(path)!
    const body = this.getBody(path)
    const volume = body.volume as Cuboid
    const bounds = calculateColliderBoundingBox(volume)
    const height =
      supportHeight ??
      (requiredSurface
        ? requiredSurface.entity.translation.y + (requiredSurface.settings as SupportMechanic).height
        : bounds.minimum.y - (this.controlledBody === body ? this.stackOffset : 0))
    const surfaces = (requiredSurface ? [requiredSurface] : this.bindings).flatMap(
      ({ settings, entity, path: surfacePath }) => {
        if (
          settings.type !== 'support' ||
          Math.abs(entity.translation.y + settings.height - height) >= tolerance ||
          this.isTurning(surfacePath)
        ) {
          return []
        }

        return [{ ...getSurfaceFrame(entity, settings), halfSize: settings.halfSize }]
      }
    )

    // Cover each support trace with a continuous union of surface intervals.
    // Endpoint-only tests would allow fast drags across gaps.
    for (const [x, z] of [
      [-1, -1],
      [-1, 1],
      [1, -1],
      [1, 1],
      [0, 0]
    ]) {
      const intervals: Array<[number, number]> = []

      for (const { cosine, sine, centerX, centerZ, halfSize } of surfaces) {
        let lower = 0
        let upper = 1

        const originX =
          volume.center.x + (start.x - entity.translation.x) + x * (bounds.maximum.x - volume.center.x) - centerX
        const originZ =
          volume.center.z + (start.z - entity.translation.z) + z * (bounds.maximum.z - volume.center.z) - centerZ
        const deltaX = end.x - start.x
        const deltaZ = end.z - start.z

        for (const [origin, delta, extent] of [
          [cosine * originX - sine * originZ, cosine * deltaX - sine * deltaZ, halfSize[0]],
          [sine * originX + cosine * originZ, sine * deltaX + cosine * deltaZ, halfSize[1]]
        ]) {
          const minimum = -extent - 1e-6
          const maximum = extent + 1e-6

          if (Math.abs(delta) < 1e-9) {
            if (origin < minimum || origin > maximum) {
              upper = -1
            }
          } else {
            const entry = (minimum - origin) / delta
            const exit = (maximum - origin) / delta

            lower = Math.max(lower, Math.min(entry, exit))
            upper = Math.min(upper, Math.max(entry, exit))
          }
        }

        if (upper >= lower) {
          intervals.push([lower, upper])
        }
      }

      intervals.sort((left, right) => left[0] - right[0])

      let covered = 0

      for (const [lower, upper] of intervals) {
        if (lower > covered + 1e-8) {
          break
        }

        covered = Math.max(covered, upper)
      }

      if (covered < 1 - 1e-8) {
        return false
      }
    }

    return true
  }

  private findDragHit(probe: Cuboid, displacement: Vector3, blockers: Collider[]): SweepHit | undefined {
    let nearestHit: SweepHit | undefined

    for (const collider of blockers) {
      const hit = sweepVolume(probe, displacement, collider)

      if (!hit || hit.fraction >= (nearestHit?.fraction ?? 1)) {
        continue
      }

      // At contact a distance sweep can have a noisy normal, or none when starting inside.
      // Sample just beyond the sweep tolerance to recover the actual surface normal.
      const padding = new Vector3([0.00005, 0.00005, 0.00005])
      const contactProbe = new Cuboid({ extents: Vector3.add(probe.extents, padding) })

      contactProbe.axes.forEach((axis, index) => axis.set(probe.axes[index]))
      contactProbe.center.set(Vector3.add(probe.center, Vector3.scale(displacement, hit.fraction)))

      const contacts = this.dispatcher.detectCollisions(contactProbe, collider)

      if (contacts?.length) {
        if (
          hit.fraction === 0 &&
          contacts.every((contact) => Vector3.calculateDotProduct(displacement, contact.normal) <= 0)
        ) {
          continue
        }

        hit.normal.set(contacts[0].normal)
        hit.normal.scale(-1)
      }

      nearestHit = hit
    }

    return nearestHit
  }

  private calculatePushFraction(probe: Cuboid, displacement: Vector3, dynamicBodies: Body[]): number {
    let fraction = 1

    for (const candidate of dynamicBodies) {
      const contacts = this.dispatcher.detectCollisions(probe, candidate.volume) ?? []

      // A small bounded overlap lets the solver maintain pushing contact across fixed steps.
      const contactAllowance = 0.02

      if (contacts.length) {
        for (const contact of contacts) {
          const closingDistance = Vector3.calculateDotProduct(displacement, contact.normal)

          if (closingDistance > 0) {
            fraction = Math.min(fraction, Math.max(0, contactAllowance - contact.penetrationDepth) / closingDistance)
          }
        }
      } else {
        const hit = sweepVolume(probe, displacement, candidate.volume)

        if (hit) {
          const closingDistance = -Vector3.calculateDotProduct(displacement, hit.normal)

          if (closingDistance > 0) {
            fraction = Math.min(fraction, hit.fraction + contactAllowance / closingDistance)
          }
        }
      }
    }

    return fraction
  }

  private findSupportSlide(path: string, start: Vector3, target: Vector3, hasLanding: boolean): Vector3 | undefined {
    const support = this.supports.get(path)

    if (!support || this.isTurning(support)) {
      return
    }

    const { entity, settings } = this.getBinding(support, 'support')
    const { cosine, sine } = getSurfaceFrame(entity, settings as SupportMechanic)
    const displacement = Vector3.subtract(target, start)

    // While the pointer is still crossing the seam, allow lateral movement
    // only if the footprint actually reaches a second docked surface.
    if (!hasLanding) {
      const volume = this.getBody(path).volume
      const bounds = calculateColliderBoundingBox(volume)
      const bottom = bounds.minimum.y - this.stackOffset
      const center = Vector3.add(volume.center, displacement)

      if (this.findSupport(center, bottom, tolerance)?.path !== support) {
        return
      }

      const doesSpanSeam = [bounds.minimum.x, bounds.maximum.x].some((x) =>
        [bounds.minimum.z, bounds.maximum.z].some((z) => {
          const point = new Vector3([x + displacement.x, center.y, z + displacement.z])
          const neighbor = this.findSupport(point, bottom, tolerance)

          return neighbor && neighbor.path !== support && !this.isTurning(neighbor.path)
        })
      )

      if (!doesSpanSeam) {
        return
      }
    }

    // Align along the dock before crossing its lip. Both legs need continuous support.
    for (const [x, z] of [
      [cosine, -sine],
      [sine, cosine]
    ]) {
      const distance = x * displacement.x + z * displacement.z

      if (Math.abs(distance) < 1e-6) {
        continue
      }

      const corner = new Vector3([start.x + x * distance, start.y, start.z + z * distance])

      if (this.canSupport(path, start, corner) && (!hasLanding || this.canSupport(path, corner, target))) {
        return corner
      }
    }
  }

  private canRetreat(path: string, start: Vector3, end: Vector3): boolean {
    const support = this.supports.get(path)

    if (!support || this.isTurning(support) || this.canSupport(path, start, start)) {
      return false
    }

    const { entity, settings } = this.getBinding(support, 'support')
    const volume = this.getBody(path).volume
    const bounds = calculateColliderBoundingBox(volume)

    if (
      settings.type !== 'support' ||
      Math.abs(entity.translation.y + settings.height - (bounds.minimum.y - this.stackOffset)) >= tolerance
    ) {
      return false
    }

    // A departing deck can leave a box straddling the edge. Keep its center on the
    // original deck and shrink the overhang without creating one on another edge.
    const { cosine, sine, centerX, centerZ } = getSurfaceFrame(entity, settings)
    const origin = this.entities.get(path)!.translation
    const offsetX = volume.center.x - origin.x - centerX
    const offsetZ = volume.center.z - origin.z - centerZ

    let isImproving = false

    for (const [x, z, extent] of [
      [cosine, -sine, settings.halfSize[0]],
      [sine, cosine, settings.halfSize[1]]
    ]) {
      const radius =
        Math.abs(x) * (bounds.maximum.x - volume.center.x) + Math.abs(z) * (bounds.maximum.z - volume.center.z)
      const before = x * (start.x + offsetX) + z * (start.z + offsetZ)
      const after = x * (end.x + offsetX) + z * (end.z + offsetZ)
      const limit = extent - radius + 1e-6

      if (
        limit < 0 ||
        Math.abs(before) > extent + 1e-6 ||
        after > Math.max(limit, before) ||
        after < Math.min(-limit, before)
      ) {
        return false
      }

      if (Math.abs(before) > limit && Math.abs(after) < Math.abs(before)) {
        isImproving = true
      }
    }

    return isImproving
  }

  slide(path: string, x: number, z: number): boolean {
    if (this.heldPath !== path || !Number.isFinite(x) || !Number.isFinite(z)) {
      return false
    }

    const entity = this.entities.get(path)!
    const body = this.getBody(path)
    const volume = body.volume as Cuboid
    const binding = this.getBinding(path, 'interaction')
    const settings = binding.settings as Drag
    const target = new Vector3([x, entity.translation.y, z])
    const snapStep = settings.snapStep ?? 0

    for (const axis of ['x', 'z'] as const) {
      if (!(settings.movementAxes ?? 'xz').includes(axis)) {
        target[axis] = entity.translation[axis]
      } else if (snapStep > 0) {
        const origin = binding.initialPosition[axis]

        target[axis] = origin + Math.round((target[axis] - origin) / snapStep) * snapStep
      }
    }

    if (!target.every(Number.isFinite)) {
      return false
    }

    const displacement = Vector3.subtract(target, entity.translation)
    const margin = Math.min(0.001, Math.min(...volume.extents) * 0.1)
    const probe = new Cuboid({
      extents: Vector3.subtract(volume.extents, new Vector3([margin, margin, margin]))
    })

    if (displacement.magnitude < 1e-8) {
      return true
    }

    const canSlide = !snapStep && (settings.movementAxes ?? 'xz') === 'xz'

    let isAligning = false

    if (!this.canSupport(path, entity.translation, target)) {
      const hasLanding = this.canSupport(path, target, target)
      const corner = canSlide ? this.findSupportSlide(path, entity.translation, target, hasLanding) : undefined

      if (corner) {
        displacement.set(Vector3.subtract(corner, entity.translation))

        isAligning = hasLanding
      } else if (!this.canRetreat(path, entity.translation, target)) {
        this.blockedReasons.set(path, 'unsupported')

        return false
      }
    }

    probe.applyTransform(entity)
    probe.center.set(volume.center)

    const dynamicBodies: Body[] = []
    const blockers = [
      ...this.colliders.filter((collider) => canCollide(volume, collider)),
      ...Array.from(this.entities.values()).flatMap((other) => {
        return Object.values(other.components)
          .filter(isBody)
          .filter((candidate) => candidate !== body && canCollide(volume, candidate.volume))
          .map((candidate) => {
            candidate.applyTransform(other)

            if (candidate.isDynamic) {
              dynamicBodies.push(candidate)
            }

            return candidate
          })
          .filter((candidate) => !candidate.isDynamic)
          .map((candidate) => candidate.volume)
      })
    ]

    const position = entity.translation.clone()

    let isPushing = false

    // Sweep each leg separately so sliding cannot cut through a second wall or a gap.
    for (let leg = 0; leg < 3; leg++) {
      const hit = this.findDragHit(probe, displacement, blockers)

      let tangent: Vector3 | undefined

      if (hit) {
        if (!canSlide) {
          break
        }

        const normal = hit.normal.clone()

        normal.y = 0

        if (normal.magnitude < 1e-6) {
          break
        }

        normal.normalize()

        const approach = -Vector3.calculateDotProduct(displacement, normal)

        if (approach <= 0) {
          break
        }

        tangent = Vector3.add(displacement, normal.scale(approach)).scale(1 - hit.fraction)

        if (tangent.magnitude < 1e-5) {
          break
        }

        // Leave enough clearance for the next sweep to distinguish sliding from initial overlap.
        displacement.scale(Math.max(0, hit.fraction - 0.0001 / approach))
      }

      const fraction = this.calculatePushFraction(probe, displacement, dynamicBodies)

      isPushing = fraction < 1

      displacement.scale(fraction)

      const destination = Vector3.add(position, displacement)

      if (!this.canSupport(path, position, destination) && !this.canRetreat(path, position, destination)) {
        this.blockedReasons.set(path, 'unsupported')

        return false
      }

      position.set(destination)
      probe.center.add(displacement)

      if (isAligning && !hit && !isPushing) {
        tangent = Vector3.subtract(target, position)
      }

      isAligning = false

      if (!tangent || isPushing) {
        break
      }

      displacement.set(tangent)
    }

    if (!isPushing && Vector3.subtract(position, entity.translation).magnitude < 1e-8) {
      this.blockedReasons.set(path, 'collision')

      return false
    }

    target.set(position)

    const center = Vector3.add(volume.center, Vector3.subtract(target, entity.translation))
    const surface = this.findSupport(
      center,
      calculateColliderBoundingBox(volume).minimum.y - this.stackOffset,
      tolerance
    )

    if (!surface) {
      this.blockedReasons.set(path, 'unsupported')

      return false
    }

    if (!this.dragOrigins.has(path)) {
      this.dragOrigins.set(path, entity.translation.clone())
    }

    this.blockedReasons.delete(path)
    entity.translation.set(target)
    refreshBody(entity)
    this.supports.set(path, surface.path)

    return true
  }

  private countOccupants(binding: Binding, settings: Extract<SensorMechanic, { subtype: 'presence' }>): number {
    const sensor = new Cuboid({ origin: new Vector3(settings.offset), extents: new Vector3(settings.shape.extents) })

    sensor.applyTransform(binding.entity)

    const bounds = calculateColliderBoundingBox(sensor)

    const evaluation: SensorEvaluation = { count: 0, candidates: [] }

    for (const path of settings.acceptedPaths) {
      const entity = this.entities.get(path)!
      const body = Object.values(entity.components).find(isBody)!

      body.applyTransform(entity)

      const isSupported = settings.isSupportRequired
        ? this.canSupport(path, entity.translation, entity.translation)
        : null

      const volume = body.volume
      const bodyBounds = calculateColliderBoundingBox(volume)

      let isInside = false
      let point: Tuple3 | undefined

      if (settings.test === 'overlap') {
        isInside = (this.dispatcher.detectCollisions(sensor, volume)?.length ?? 0) > 0
      } else if (settings.test === 'contained') {
        isInside = [0, 1, 2].every(
          (axis) => bodyBounds.minimum[axis] >= bounds.minimum[axis] && bodyBounds.maximum[axis] <= bounds.maximum[axis]
        )
      } else {
        const testedPoint = volume.center.clone()

        if (settings.test === 'footPoint') {
          testedPoint.y = bodyBounds.minimum.y
        }

        isInside = [0, 1, 2].every(
          (axis) => testedPoint[axis] >= bounds.minimum[axis] && testedPoint[axis] <= bounds.maximum[axis]
        )
      }

      if (settings.test === 'center' || settings.test === 'footPoint') {
        point = [
          volume.center.x,
          settings.test === 'footPoint' ? bodyBounds.minimum.y : volume.center.y,
          volume.center.z
        ]
      }

      const isHeld = path === this.heldPath
      const isCounted = isInside && !(settings.isReleaseRequired && isHeld) && isSupported !== false

      evaluation.candidates.push({ path, isInside, isHeld, isSupported, isCounted, point })

      evaluation.count += Number(isCounted)
    }

    binding.sensor = evaluation

    return evaluation.count
  }

  private updateSignal(binding: Binding, isDesired: boolean, delay: number, deltaTime: number): void {
    binding.isDesired = isDesired

    if (isDesired === binding.isActive) {
      binding.elapsed = 0

      return
    }

    binding.elapsed += deltaTime

    if (binding.elapsed + 1e-8 >= delay) {
      binding.isActive = isDesired
      binding.elapsed = 0
    }
  }

  private updateAppearance(): void {
    for (const binding of this.bindings) {
      const { settings, lightTargets, materialTargets, materialOverrides } = binding

      if (settings.subtype !== 'material' && settings.subtype !== 'light') {
        continue
      }

      const weight = binding.weight

      if (settings.subtype === 'material') {
        if (materialOverrides) {
          materialOverrides.blendWeight = weight

          if (materialOverrides.emissionSweep && settings.emissionSweep) {
            if (!binding.isDesired) {
              binding.isSweepSuppressed = false
            }

            materialOverrides.emissionSweep[3] =
              binding.isDesired && !binding.isSweepSuppressed && weight < 1 ? settings.emissionSweep.width : 0
          }

          materialOverrides.emissionMultiplier = interpolate(1, settings.activeEmissionMultiplier ?? 1, weight)
        }

        for (const model of materialTargets ?? []) {
          if (weight > 0 && materialOverrides) {
            model.materialOverrides.set(settings.material, materialOverrides)
          } else {
            model.materialOverrides.delete(settings.material)
          }
        }
      } else {
        for (const target of lightTargets ?? []) {
          applyLight(target, weight)
        }
      }
    }
  }

  // Deliver variable-step model events immediately. Only consume pulses here when fixed ticks are disabled.
  synchronizeAnimations(isPhysicsEnabled: boolean): void {
    if (!this.animations.length) {
      return
    }

    if (!isPhysicsEnabled) {
      for (const animation of this.animations) {
        animation.sample()
      }
    }

    for (const binding of this.audioBindings) {
      const { settings } = binding

      if (settings.subtype === 'audio' && this.resolveSignal(settings.source).animation) {
        this.updateAudio(binding, 'signal')
      }
    }
  }

  update(deltaTime: number): void {
    if (!Number.isFinite(deltaTime) || deltaTime < 0) {
      throw new Error('Mechanics delta time must be finite and nonnegative')
    }

    const read = (reference: SignalReference) => this.getOutput(reference)

    if (deltaTime > 0) {
      for (const binding of this.bindings) {
        binding.sequence?.publish()
      }
    }

    const isSceneStart = !this.hasStarted

    this.hasStarted = true
    this.tick++
    this.time += deltaTime

    this.optics?.trace()

    for (const binding of this.bindings) {
      const settings = binding.settings

      if (binding.animation) {
        binding.animation.sample()
      } else if (binding.walk) {
        binding.walk.advance(deltaTime)

        binding.isActive = binding.walk.isComplete
      } else if (settings.subtype === 'receiver' || settings.subtype === 'splitter') {
        this.updateSignal(binding, this.optics?.hits.has(settings) ?? false, 0, deltaTime)
      } else if (settings.subtype === 'impact') {
        binding.impactCooldown = Math.max(0, (binding.impactCooldown ?? 0) - deltaTime)

        const body = binding.impactBody!
        const isHit =
          deltaTime > 0 &&
          !binding.isActive &&
          binding.impactCooldown <= 1e-8 &&
          body.isDynamic &&
          body.impactSpeed >= settings.minimumSpeed

        this.updateSignal(binding, isHit, 0, deltaTime)

        if (isHit) {
          binding.impactCooldown = settings.cooldown
        }
      } else if (settings.subtype === 'presence') {
        const isOccupied = this.countOccupants(binding, settings) >= settings.minimumCount

        this.updateSignal(binding, isOccupied, isOccupied ? settings.activationDelay : settings.releaseDelay, deltaTime)
      }
    }

    for (const binding of this.signalOrder) {
      const settings = binding.settings

      if (settings.type === 'actuator') {
        if (settings.subtype === 'audio') {
          this.updateAudio(binding, 'signal')
        } else if (settings.subtype === 'magnet') {
          binding.isActive = binding.magnet!.setPower(read(settings.source))
          binding.weight = Number(binding.isActive)
        } else if (settings.subtype === 'transform' && settings.targets) {
          binding.motion!.advance(settings, deltaTime, read)
        } else if (settings.subtype === 'set' || settings.subtype === 'message') {
          const wasActive = binding.isActive

          binding.isActive = settings.source === 'sceneStart' ? isSceneStart : this.getOutput(settings.source)

          if (binding.isActive && !wasActive) {
            if (settings.subtype === 'message') {
              this.onMessage?.(settings)
            } else {
              this.onSetRequest?.(settings)
            }
          }
        } else {
          const previousWeight = binding.weight

          binding.isDesired = this.getOutput(settings.source)
          binding.weight = advanceActivation(binding, settings, binding.isDesired, deltaTime)

          if (settings.subtype === 'transform' && settings.isYawIncremental) {
            // Both edges of a toggle turn the same way. Preserve the eased distance on partial reversals.
            binding.yawTravel = (binding.yawTravel ?? 0) + Math.abs(binding.weight - previousWeight)
          }

          binding.isActive = binding.weight === 1
        }

        continue
      }

      if (settings.subtype !== 'signal') {
        continue
      }

      const values = settings.inputs.map((input) => this.getOutput(input))
      const isDesired =
        settings.operation === 'all'
          ? values.every(Boolean)
          : settings.operation === 'any'
            ? values.some(Boolean)
            : !values[0]

      binding.isDesired = isDesired

      if (settings.isLatched && binding.isActive) {
        continue
      }

      this.updateSignal(binding, isDesired, isDesired ? settings.activationDelay : settings.releaseDelay, deltaTime)
    }

    for (const binding of this.bindings) {
      if (binding.settings.type !== 'actuator' || binding.settings.subtype !== 'transform') {
        continue
      }

      const settings = binding.settings
      const target = (
        this.interactions.has(binding.path) ? binding.entity.translation : binding.initialPosition
      ).clone()
      const weight = binding.weight

      if (binding.motion) {
        target.add(binding.motion.offset)
      } else if (weight > 0 && settings.offset) {
        target.add(new Vector3(settings.offset).scale(weight))
      }

      const displacement = Vector3.subtract(target, binding.entity.translation)
      const yawWeight = settings.isYawIncremental ? (binding.yawTravel ?? 0) : weight
      const yaw = ((binding.motion?.yaw ?? (settings.yawOffset ?? 0) * yawWeight) * Math.PI) / 180
      const deltaYaw = yaw - (binding.appliedYaw ?? 0)

      if (displacement.magnitude < 1e-8 && !deltaYaw) {
        continue
      }

      const pivot = binding.entity.translation.clone()

      if (deltaYaw) {
        binding.appliedYaw = yaw

        Quaternion.multiply(Quaternion.setFromAxisAngle(upAxis, yaw), binding.initialRotation, binding.entity.rotation)
      }

      binding.entity.translation.set(target)
      refreshBody(binding.entity)

      for (const [path, surfacePath] of this.supports) {
        if (surfacePath === binding.path && !this.getBody(path).isDynamic) {
          const entity = this.entities.get(path)!

          if (deltaYaw) {
            const x = entity.translation.x - pivot.x
            const z = entity.translation.z - pivot.z
            const sine = Math.sin(deltaYaw)
            const cosine = Math.cos(deltaYaw)

            entity.translation.x = target.x + cosine * x + sine * z
            entity.translation.z = target.z - sine * x + cosine * z
            entity.translation.y += displacement.y

            Quaternion.multiply(
              Quaternion.setFromAxisAngle(upAxis, deltaYaw),
              entity.rotation,
              entity.rotation
            ).normalize()
          } else {
            entity.translation.add(displacement)
          }

          refreshBody(entity)
        }
      }
    }

    for (const binding of this.bindings) {
      binding.magnet?.follow()
    }

    if (deltaTime > 0) {
      for (const binding of this.bindings) {
        binding.sequence?.schedule(read)
      }

      this.advanceConveyors(deltaTime)

      for (const path of this.interactions.keys()) {
        const entity = this.entities.get(path)!
        const body = this.getBody(path)

        if (body.isDynamic) {
          continue
        }

        const origin = this.dragOrigins.get(path)

        // Drag poses are already applied; expose their velocity without integrating the displacement twice.
        body.setKinematicTarget(entity.translation, entity.rotation, deltaTime)

        if (origin) {
          body.linearVelocity.set(Vector3.subtract(entity.translation, origin).scale(1 / deltaTime))
        }
      }

      this.dragOrigins.clear()
    }

    this.updateAppearance()
    this.recordSignals()
  }
}

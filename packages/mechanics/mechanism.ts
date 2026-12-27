import { Component } from '@luz/core'
import type { Transform } from '@luz/core'
import type { MechanismSettings, SignalReference } from '@luz/formats'
import { Register, Serialize, readDefinition } from '@luz/serialization'

export function validateSignalReference(value: unknown): asserts value is SignalReference {
  const reference = readDefinition(value, 'Signal reference')

  if (
    typeof reference.entityPath !== 'string' ||
    !reference.entityPath ||
    typeof reference.mechanic !== 'string' ||
    !reference.mechanic ||
    typeof reference.output !== 'string' ||
    (![
      'active',
      'inactive',
      'transition',
      'aligned',
      'crossing',
      'step',
      'atTarget',
      'completed',
      'started',
      'playing',
      'looped'
    ].includes(reference.output) &&
      !/^(step|target):.+$/.test(reference.output)) ||
    Object.keys(reference).some((key) => !['entityPath', 'mechanic', 'output'].includes(key))
  ) {
    throw new Error('Signal reference requires entityPath, mechanic, and a valid output')
  }
}

function validateRoute(points: unknown): asserts points is number[][] {
  if (
    !Array.isArray(points) ||
    points.length < 2 ||
    points.some((point) => !Array.isArray(point) || point.length !== 3 || !point.every(Number.isFinite))
  ) {
    throw new Error('A route needs at least two finite 3D points')
  }
}

export function validateMechanismSettings(value: unknown): asserts value is MechanismSettings {
  const data = readDefinition(value, 'Mechanism settings')
  const fields = new Set(['type', 'subtype'])
  const requireNumber = (key: string, minimum = 0, isStrict = false): void => {
    const number = data[key]

    fields.add(key)

    if (typeof number !== 'number' || !Number.isFinite(number) || (isStrict ? number <= minimum : number < minimum)) {
      throw new Error(`Invalid mechanism ${key}`)
    }
  }

  const requireBoolean = (key: string): void => {
    fields.add(key)

    if (typeof data[key] !== 'boolean') {
      throw new Error(`Invalid mechanism ${key}`)
    }
  }

  const requireChoice = (key: string, choices: string[]): void => {
    fields.add(key)

    if (typeof data[key] !== 'string' || !choices.includes(data[key] as string)) {
      throw new Error(`Invalid mechanism ${key}`)
    }
  }

  const requireVector = (key: string, length: number, isPositive = false): void => {
    const vector = data[key]

    fields.add(key)

    if (
      !Array.isArray(vector) ||
      vector.length !== length ||
      vector.some((number) => typeof number !== 'number' || !Number.isFinite(number) || (isPositive && number <= 0))
    ) {
      throw new Error(`Invalid mechanism ${key}`)
    }
  }

  const requireColor = (key: string): void => {
    requireVector(key, 3)

    if ((data[key] as number[]).some((value) => value < 0 || value > 1)) {
      throw new Error(`Invalid mechanism ${key}`)
    }
  }

  const requireDirection = (key: string): void => {
    requireVector(key, 3)

    if (!(data[key] as number[]).some((value) => value !== 0)) {
      throw new Error('Invalid mechanism direction')
    }
  }

  const requirePath = (key: string): void => {
    fields.add(key)

    if (typeof data[key] !== 'string' || !data[key]) {
      throw new Error(`Invalid mechanism ${key}`)
    }
  }

  const requireAcceptedPaths = (): string[] => {
    const paths = data.acceptedPaths

    if (
      !Array.isArray(paths) ||
      !paths.length ||
      paths.some((path) => typeof path !== 'string' || !path) ||
      new Set(paths).size !== paths.length
    ) {
      throw new Error('Invalid acceptedPaths')
    }

    return paths
  }

  const requireNamedItems = (key: string, allowed: string[]) => {
    fields.add(key)

    const items = data[key]

    if (!Array.isArray(items) || items.length === 0) {
      throw new Error('Expected at least one ' + key + ' entry')
    }

    const names = new Set<string>()

    return items.map((value) => {
      const item = readDefinition(value, key)

      if (
        typeof item.name !== 'string' ||
        !item.name.trim() ||
        names.has(item.name) ||
        Object.keys(item).some((field) => field !== 'name' && !allowed.includes(field))
      ) {
        throw new Error('Invalid or duplicate ' + key + ' entry')
      }

      names.add(item.name)

      return item
    })
  }

  switch (data.type) {
    case 'path':
      requireChoice('subtype', ['polyline'])
      fields.add('points')
      validateRoute(data.points)

      for (let index = 1; index < data.points.length; index++) {
        const previous = data.points[index - 1]

        if (data.points[index].every((value, axis) => value === previous[axis])) {
          throw new Error('Path segments must have positive length')
        }
      }

      break
    case 'crossing':
      requireChoice('subtype', ['perspective'])
      requirePath('fromPath')
      requirePath('toPath')
      requireNumber('snapAngle')
      requireNumber('approachClearance')
      requireNumber('departureClearance')

      if ('revealSurface' in data || 'occluderPath' in data) {
        requirePath('occluderPath')
        fields.add('revealSurface')
        validateRoute(data.revealSurface)

        if (data.revealSurface.length !== 4) {
          throw new Error('A reveal surface requires four corners')
        }
      }

      if ((data.snapAngle as number) > 45 || data.fromPath === data.toPath) {
        throw new Error('Invalid crossing paths or snap angle')
      }

      break
    case 'support':
      requireChoice('subtype', ['surface', 'conveyor'])

      if (data.subtype === 'conveyor') {
        requireNumber('speed', 0, true)
        fields.add('route')
        validateRoute(data.route)

        if ('diverter' in data) {
          fields.add('diverter')

          const diverter = readDefinition(data.diverter, 'Conveyor diverter')
          const { index, returnRoute } = diverter

          validateSignalReference(diverter.source)
          validateRoute(returnRoute)

          if (
            Object.keys(diverter).some((key) => !['source', 'index', 'returnRoute'].includes(key)) ||
            typeof index !== 'number' ||
            !Number.isInteger(index) ||
            index < 0 ||
            index >= data.route.length - 1
          ) {
            throw new Error('Invalid conveyor junction')
          }

          const junction = data.route[index]
          const start = data.route[0]

          if (
            returnRoute[0].some((value, axis) => value !== junction[axis]) ||
            returnRoute[returnRoute.length - 1].some((value, axis) => value !== start[axis]) ||
            ![...data.route.slice(0, index + 1), ...returnRoute].some((point) =>
              point.some((value, axis) => value !== start[axis])
            )
          ) {
            throw new Error('Conveyor return route must connect the junction to the start and have positive length')
          }
        }
      }

      requireVector('halfSize', 2, true)

      if ('offset' in data) {
        requireVector('offset', 2)
      }

      requireNumber('height', -Infinity)
      break
    case 'emitter':
      requireChoice('subtype', ['ray'])
      requireDirection('direction')
      requireVector('offset', 3)
      requireNumber('range', 0, true)
      fields.add('segmentPaths')

      if (
        !Array.isArray(data.segmentPaths) ||
        !data.segmentPaths.length ||
        data.segmentPaths.some((path) => typeof path !== 'string' || !path) ||
        new Set(data.segmentPaths).size !== data.segmentPaths.length
      ) {
        throw new Error('Ray requires unique segment paths')
      }

      break
    case 'optic':
      requireChoice('subtype', ['mirror', 'splitter'])
      requireVector('offset', 3)
      requireNumber('radius', 0, true)

      if (data.subtype === 'mirror') {
        requireDirection('normal')
      } else {
        requireDirection('firstDirection')
        requireDirection('secondDirection')

        if ('thirdDirection' in data) {
          requireDirection('thirdDirection')

          if ('acceptanceAngle' in data) {
            requireNumber('acceptanceAngle', 0, true)

            if ((data.acceptanceAngle as number) > 90) {
              throw new Error('Splitter acceptance angle cannot exceed 90 degrees')
            }
          }
        }
      }

      break
    case 'interaction':
      requireChoice('subtype', ['drag', 'tap', 'walk'])

      if (data.subtype === 'walk') {
        for (const key of ['speed', 'stepLength', 'pickRadius']) {
          requireNumber(key, 0, true)
        }

        requirePath('path')

        if ('slopeSpeed' in data) {
          requireNumber('slopeSpeed', 0, true)
        }

        if ('isStepAligned' in data) {
          requireBoolean('isStepAligned')
        }

        if (
          'isStepAligned' in data ||
          'walkAction' in data ||
          'idleAction' in data ||
          'ascendAction' in data ||
          'descendAction' in data
        ) {
          requirePath('walkAction')
        }

        for (const key of [
          'markerPath',
          'leftLegPath',
          'rightLegPath',
          'leftArmPath',
          'rightArmPath',
          'idleAction',
          'ascendAction',
          'descendAction'
        ]) {
          if (key in data) {
            requirePath(key)
          }
        }

        break
      }

      if (data.subtype === 'tap') {
        break
      }

      requireChoice('mode', ['surface'])

      for (const key of ['liftOffset', 'liftDuration', 'settleDuration', 'touchRadius', 'snapStep']) {
        if (key in data) {
          requireNumber(key)
        }
      }

      if ('movementAxes' in data) {
        requireChoice('movementAxes', ['xz', 'x', 'z'])
      }

      fields.add('surfacePath')

      if (typeof data.surfacePath !== 'string' || !data.surfacePath) {
        throw new Error('Invalid starting surface')
      }

      break
    case 'sensor': {
      requireChoice('subtype', ['presence', 'impact', 'receiver', 'animation'])

      if (data.subtype === 'animation') {
        for (const key of ['animation', ...('model' in data ? ['model'] : [])]) {
          fields.add(key)

          if (typeof data[key] !== 'string' || !data[key].trim()) {
            throw new Error('Invalid animation sensor ' + key)
          }
        }

        break
      }

      if (data.subtype === 'receiver') {
        requireVector('offset', 3)
        requireDirection('normal')
        requireNumber('radius', 0, true)
        break
      }

      if (data.subtype === 'impact') {
        requireNumber('minimumSpeed', 0, true)
        requireNumber('cooldown')
        break
      }

      fields.add('shape')
      fields.add('acceptedPaths')

      const shape = readDefinition(data.shape, 'Sensor shape')
      const extents = shape.extents

      if (
        shape.type !== 'box' ||
        Object.keys(shape).some((key) => !['type', 'extents'].includes(key)) ||
        !Array.isArray(extents) ||
        extents.length !== 3 ||
        extents.some((number) => typeof number !== 'number' || !Number.isFinite(number) || number <= 0)
      ) {
        throw new Error('Invalid sensor box')
      }

      requireAcceptedPaths()
      requireVector('offset', 3)
      requireChoice('test', ['center', 'footPoint', 'overlap', 'contained'])
      requireNumber('minimumCount', 1)

      if (!Number.isInteger(data.minimumCount)) {
        throw new Error('minimumCount must be an integer')
      }

      requireBoolean('isReleaseRequired')
      requireBoolean('isSupportRequired')
      requireNumber('activationDelay')
      requireNumber('releaseDelay')
      break
    }
    case 'condition':
      requireChoice('subtype', ['signal', 'sequence'])

      if (data.subtype === 'sequence') {
        requirePath('initialStep')

        const steps = requireNamedItems('steps', ['transitions'])
        const names = new Set(steps.map((step) => step.name))

        if (!names.has(data.initialStep)) {
          throw new Error('Unknown initial step')
        }

        for (const step of steps) {
          if (!Array.isArray(step.transitions)) {
            throw new Error('Expected sequence transitions')
          }

          for (const value of step.transitions) {
            const transition = readDefinition(value, 'Sequence transition')

            if (
              !names.has(transition.target) ||
              Object.keys(transition).some((key) => key !== 'target' && key !== 'source')
            ) {
              throw new Error('Invalid sequence transition target')
            }

            validateSignalReference(transition.source)
          }
        }

        break
      }

      requireChoice('operation', ['all', 'any', 'not'])
      fields.add('inputs')

      if (
        !Array.isArray(data.inputs) ||
        !data.inputs.length ||
        (data.operation === 'not' && data.inputs.length !== 1)
      ) {
        throw new Error('Invalid signal condition inputs')
      }

      data.inputs.forEach(validateSignalReference)
      requireBoolean('isLatched')
      requireNumber('activationDelay')
      requireNumber('releaseDelay')
      break
    case 'actuator':
      requireChoice('subtype', ['magnet', 'transform', 'light', 'material', 'audio', 'message', 'set'])

      if (data.subtype !== 'transform' || !('targets' in data)) {
        fields.add('source')

        if (data.subtype !== 'message' || data.source !== 'sceneStart') {
          validateSignalReference(data.source)
        }
      }

      if (data.subtype === 'magnet') {
        fields.add('acceptedPaths')
        requireAcceptedPaths()
        requireNumber('captureDistance', 0, true)
        break
      }

      if (data.subtype === 'message') {
        fields.add('text')
        fields.add('title')

        if (typeof data.text !== 'string' || !data.text.trim()) {
          throw new Error('Message actuator requires text')
        }

        if ('title' in data && (typeof data.title !== 'string' || !data.title.trim())) {
          throw new Error('Message actuator requires a nonempty title when provided')
        }

        break
      }

      if ('activationDuration' in data) {
        requireNumber('activationDuration')
      }

      if ('easing' in data) {
        requireChoice('easing', ['linear', 'easeIn', 'easeOut', 'easeInOut'])
      }

      if (data.subtype === 'transform' && 'targets' in data) {
        for (const target of requireNamedItems('targets', ['source', 'offset', 'yawOffset'])) {
          validateSignalReference(target.source)

          if (
            !Array.isArray(target.offset) ||
            target.offset.length !== 3 ||
            !target.offset.every(Number.isFinite) ||
            ('yawOffset' in target && !Number.isFinite(target.yawOffset))
          ) {
            throw new Error('Invalid transform target pose')
          }
        }
      } else if (data.subtype === 'transform') {
        requireVector('offset', 3)

        if ('yawOffset' in data) {
          requireNumber('yawOffset', -Infinity)
        }

        if ('isYawIncremental' in data) {
          requireBoolean('isYawIncremental')
        }
      } else if (data.subtype === 'set') {
        fields.add('target')

        if (typeof data.target !== 'string' || !data.target.trim()) {
          throw new Error('Set actuator requires a target')
        }

        if ('transition' in data) {
          requireChoice('transition', ['instant', 'fade'])
        }
      } else if (data.subtype === 'audio') {
        requireChoice('playback', ['onActivate', 'onDeactivate', 'whileActive'])
        fields.add('sound')

        if (typeof data.sound !== 'string' || !data.sound.trim()) {
          throw new Error('Audio actuator requires a sound component name')
        }
      } else if (data.subtype === 'material') {
        fields.add('material')

        if (typeof data.material !== 'string' || !data.material.trim()) {
          throw new Error('Material actuator requires a material name')
        }

        if ('emissionSweep' in data) {
          fields.add('emissionSweep')

          const sweep = readDefinition(data.emissionSweep, 'Emission sweep')

          if (
            typeof data.activationDuration !== 'number' ||
            data.activationDuration <= 0 ||
            !Array.isArray(sweep.color) ||
            sweep.color.length !== 3 ||
            !sweep.color.every((channel) => Number.isFinite(channel) && channel >= 0 && channel <= 1) ||
            typeof sweep.width !== 'number' ||
            !Number.isFinite(sweep.width) ||
            sweep.width <= 0 ||
            typeof sweep.intensity !== 'number' ||
            !Number.isFinite(sweep.intensity) ||
            sweep.intensity < 0 ||
            !Number.isFinite(sweep.center) ||
            Object.keys(sweep).some((key) => !['color', 'intensity', 'width', 'center'].includes(key))
          ) {
            throw new Error('Invalid emissionSweep or missing positive activationDuration')
          }
        }

        if ('activeEmissionMultiplier' in data) {
          requireNumber('activeEmissionMultiplier')
        }

        for (const key of ['activeBaseColor', 'activeEmissionColor']) {
          if (key in data) {
            requireColor(key)
          }
        }

        for (const key of ['activeRoughness', 'activeMetallic']) {
          if (key in data) {
            requireNumber(key)

            if ((data[key] as number) > 1) {
              throw new Error(`Invalid mechanism ${key}`)
            }
          }
        }
      } else {
        if ('activeIntensity' in data) {
          requireNumber('activeIntensity')
        }

        if ('activeColor' in data) {
          requireColor('activeColor')
        }

        if ('activeRange' in data) {
          requireNumber('activeRange', 0, true)
        }

        for (const key of ['activeConeAngle', 'activeConeFalloff']) {
          if (key in data) {
            requireNumber(key, 0, key === 'activeConeAngle')

            if ((data[key] as number) >= 180) {
              throw new Error(`Invalid mechanism ${key}`)
            }
          }
        }

        const { activeConeAngle, activeConeFalloff } = data

        if (
          typeof activeConeAngle === 'number' &&
          typeof activeConeFalloff === 'number' &&
          activeConeFalloff > activeConeAngle
        ) {
          throw new Error('Light actuator cone falloff must not exceed its angle')
        }
      }

      break
    default:
      throw new Error(`Unknown mechanism type: ${String(data.type)}`)
  }

  if (Object.keys(data).some((key) => !fields.has(key))) {
    throw new Error('Unknown mechanism setting')
  }
}

@Register('mechanism')
export class Mechanism extends Component {
  readonly type = 'mechanism'
  readonly timestep: Component.Timestep = 'fixed'

  @Serialize()
  readonly schemaVersion = 4

  @Serialize()
  settings: MechanismSettings

  constructor(settings: MechanismSettings = { type: 'support', subtype: 'surface', halfSize: [1, 1], height: 0 }) {
    super()
    validateMechanismSettings(settings)

    this.settings = settings
  }

  update(_transform: Transform, _deltaTime: number): void {}

  static async deserialize(value: unknown): Promise<Mechanism> {
    const data = readDefinition(value, 'Mechanism')

    if (data.schemaVersion !== 4) {
      throw new Error('Mechanism requires schemaVersion 4; re-export the scene')
    }

    validateMechanismSettings(data.settings)

    return (await super.deserialize(data)) as Mechanism
  }
}

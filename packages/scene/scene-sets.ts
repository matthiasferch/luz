import type { SetActuator } from '@luz/formats'
import { readDefinition } from '@luz/serialization'

export function validateSets(definition: Record<string, unknown>) {
  if (definition.sets === undefined && definition.initialSet === undefined) {
    return
  }

  const sets = readDefinition(definition.sets, 'Scene sets')

  if (typeof definition.initialSet !== 'string' || !Object.prototype.hasOwnProperty.call(sets, definition.initialSet)) {
    throw new Error('initialSet must identify an existing set')
  }

  for (const [key, value] of Object.entries(sets)) {
    const set = readDefinition(value, 'Scene set')

    if (!key.trim() || typeof set.name !== 'string' || !set.name.trim()) {
      throw new Error('Scene set keys and names must be nonempty')
    }

    if (set.camera !== undefined && (typeof set.camera !== 'string' || !set.camera.trim())) {
      throw new Error('Invalid set camera')
    }

    if (Object.keys(set).some((field) => !['name', 'camera', 'entities', 'colliders', 'signals'].includes(field))) {
      throw new Error('Unknown scene set property')
    }

    for (const field of ['entities', 'colliders', 'signals']) {
      if (field !== 'entities' && set[field] === undefined) {
        continue
      }

      const entries = readDefinition(set[field], 'Set ' + field)
      const shared = readDefinition(definition[field] ?? {}, 'Scene ' + field)

      if ([entries, shared].some((map) => Object.prototype.hasOwnProperty.call(map, '__proto__'))) {
        throw new Error('Invalid scene key: __proto__')
      }

      for (const name of Object.keys(entries)) {
        if (Object.prototype.hasOwnProperty.call(shared, name)) {
          throw new Error('Set ' + key + ' conflicts with shared ' + field + ': ' + name)
        }
      }
    }
  }
}

export class SetTransition {
  private elapsed = 0

  private readonly halfDuration: number

  isIncoming = false
  isLoading = false
  constructor(readonly settings: SetActuator) {
    this.halfDuration = settings.transition === 'fade' ? (settings.activationDuration ?? 0.8) / 2 : 0
  }

  get opacity() {
    if (!this.halfDuration) {
      return 0
    }

    const progress = this.elapsed / this.halfDuration
    const weight = this.isIncoming ? 1 - progress : progress

    switch (this.settings.easing) {
      case 'easeIn':
        return weight * weight
      case 'easeOut':
        return weight * (2 - weight)
      case 'easeInOut':
        return weight * weight * (3 - 2 * weight)
      default:
        return weight
    }
  }

  advance(deltaTime: number) {
    this.elapsed = Math.min(this.elapsed + deltaTime, this.halfDuration)

    return this.elapsed >= this.halfDuration
  }

  reveal() {
    this.isLoading = false
    this.isIncoming = true
    this.elapsed = 0

    return this.halfDuration > 0
  }
}

import type { TransformActuator } from '@luz/formats'

export function easeProgress(progress: number, easing: TransformActuator['easing']): number {
  switch (easing) {
    case 'easeIn':
      return progress * progress
    case 'easeOut':
      return progress * (2 - progress)
    case 'easeInOut':
      return progress * progress * (3 - 2 * progress)
    default:
      return progress
  }
}

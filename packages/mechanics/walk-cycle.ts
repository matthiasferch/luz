import type { Component, Entity, PlaybackController } from '@luz/core'
import type { InteractionMechanic } from '@luz/formats'

type Walk = Extract<InteractionMechanic, { subtype: 'walk' }>

interface AnimatedModel extends Component {
  readonly animationMixer: PlaybackController
}

export class WalkCycle {
  private readonly mixer: PlaybackController

  private movement = 0
  private incline = 0

  constructor(
    actor: Entity,
    private readonly settings: Walk
  ) {
    const { walkAction, idleAction, ascendAction, descendAction } = settings
    const models = Object.values(actor.components).filter(
      (component): component is AnimatedModel => component.type === 'model' && 'animationMixer' in component
    )
    const actions = [walkAction, idleAction, ascendAction, descendAction]
    const targets = models.filter(({ animationMixer }) =>
      actions.every((name) => !name || Object.prototype.hasOwnProperty.call(animationMixer.animations, name))
    )

    if (targets.length !== 1) {
      throw new Error('Walking actions must belong to one animated model on the walker')
    }

    this.mixer = targets[0].animationMixer
  }

  reset(): void {
    this.movement = 0
    this.incline = 0

    if (this.settings.idleAction) {
      this.mixer.setPlaybackMode(this.settings.idleAction, 'loop')
      this.mixer.play(this.settings.idleAction)
      this.mixer.seekProgress(0)
      this.mixer.resume()
    } else {
      this.mixer.stop()
    }
  }

  advance(steps: number, stride: number, rise: number, remaining: number): void {
    const { walkAction, idleAction, ascendAction, descendAction, stepLength } = this.settings

    if (!walkAction) {
      return
    }

    if (!remaining) {
      if (this.movement) {
        this.reset()
      }

      return
    }

    if (!stride) {
      return
    }

    const slope = rise > 1e-5 && ascendAction ? 1 : rise < -1e-5 && descendAction ? -1 : 0
    const blendDistance = stepLength * 0.4
    const blend = stride / blendDistance

    this.incline += Math.min(blend, Math.max(-blend, slope - this.incline))
    this.movement = idleAction ? Math.min(1, this.movement + blend, remaining / blendDistance) : 1

    const weights: Record<string, number> = Object.create(null)
    const slopeAction = this.incline > 0 ? ascendAction : descendAction
    const slopeWeight = Math.abs(this.incline) * this.movement

    weights[walkAction] = this.movement - slopeWeight

    if (slopeAction && slopeWeight) {
      weights[slopeAction] = (weights[slopeAction] ?? 0) + slopeWeight
    }

    if (idleAction && this.movement < 1) {
      weights[idleAction] = (weights[idleAction] ?? 0) + 1 - this.movement
    }

    // A locomotion clip contains two contacts. Sample by distance so transitions
    // and perspective crossings preserve the planted foot at any frame rate.
    this.mixer.setMix(weights)
    this.mixer.seekProgress((((steps % 2) + 2) % 2) / 2)
  }
}

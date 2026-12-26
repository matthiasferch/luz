import type { Entity } from '@luz/core'
import { Vector3 } from '@luz/math'

export class Magnet {
  private readonly initial = new Map<Entity, Vector3>()
  private readonly offset = Vector3.createZero()

  private held?: Entity

  constructor(
    private readonly anchor: Entity,
    loads: Entity[],
    private readonly captureDistance: number,
    private readonly refresh: (entity: Entity) => void
  ) {
    for (const item of loads) {
      this.initial.set(item, item.translation.clone())
    }
  }

  reset(): void {
    this.held = undefined

    for (const [item, position] of this.initial) {
      item.translation.set(position)
      this.refresh(item)
    }
  }

  setPower(isPowered: boolean): boolean {
    if (!isPowered) {
      this.held = undefined
    } else if (!this.held) {
      this.anchor.refreshWorldTransform()

      const point = this.anchor.worldTranslation

      let nearest = this.captureDistance

      for (const item of this.initial.keys()) {
        const distance = Vector3.subtract(item.translation, point).magnitude

        if (distance <= nearest) {
          this.held = item
          nearest = distance
        }
      }

      if (this.held) {
        this.offset.set(Vector3.subtract(this.held.translation, point))
      }
    }

    return !!this.held
  }

  follow(): void {
    if (this.held) {
      this.anchor.refreshWorldTransform()
      this.held.translation.set(this.anchor.worldTranslation)
      this.held.translation.add(this.offset)
      this.refresh(this.held)
    }
  }
}

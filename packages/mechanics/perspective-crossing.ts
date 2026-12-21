import type { Camera } from '@luz/core'
import type { CrossingMechanic } from '@luz/formats'
import { Vector3 } from '@luz/math'
import type { PathConnection } from './walk-path'

export class PerspectiveCrossing implements PathConnection {
  private readonly offset: Vector3

  private isNextNearer = false

  isAligned = false

  constructor(
    private readonly settings: CrossingMechanic,
    start: Vector3,
    end: Vector3
  ) {
    this.offset = Vector3.subtract(end, start)

    if (Math.hypot(this.offset.x, this.offset.z) < 1e-5) {
      throw new Error('Perspective crossings need horizontal separation')
    }
  }

  get toPath(): string {
    return this.settings.toPath
  }

  get isOpen(): boolean {
    return this.isAligned
  }

  get clearance(): number {
    return this.settings.clearance
  }

  getSnap(yaw: number, pitch: number): number | undefined {
    const { x, y, z } = this.offset
    const elevation = Math.atan2(y, Math.hypot(x, z))

    for (const sign of [1, -1]) {
      if (Math.abs(elevation * sign + pitch) > 0.0001) {
        continue
      }

      const difference = Math.atan2(sign * x, sign * z) - yaw
      const angle = Math.atan2(Math.sin(difference), Math.cos(difference))

      if (Math.abs(angle) <= (this.settings.snapAngle * Math.PI) / 180) {
        return angle
      }
    }
  }

  updateView(camera: Camera): void {
    const view = camera.viewMatrix
    const { x, y, z } = this.offset
    const separation = Math.hypot(view[0] * x + view[4] * y + view[8] * z, view[1] * x + view[5] * y + view[9] * z)

    this.isNextNearer = view[2] * x + view[6] * y + view[10] * z > 0
    this.isAligned = camera.orthographicHeight > 0 && separation < 0.0005
  }

  applyPosition(position: Vector3, isNextSection: boolean): void {
    // Hold the nearer landing's depth so foreground stone cannot occlude the walker.
    if (this.isNextNearer && !isNextSection) {
      position.add(this.offset)
    } else if (!this.isNextNearer && isNextSection) {
      position.subtract(this.offset)
    }
  }
}

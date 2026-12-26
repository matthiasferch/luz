import type { SignalReference, TransformActuator, TransformTarget } from '@luz/formats'
import { Vector3 } from '@luz/math'
import { easeProgress } from './easing'

export class TargetMotion {
  readonly offset = Vector3.createZero()

  private readonly start = Vector3.createZero()

  private startYaw = 0
  private elapsed = 0
  private duration = 0

  target?: TransformTarget
  yaw = 0
  progress = 1

  get isTurning(): boolean {
    return this.progress < 1 && this.startYaw !== (this.target?.yawOffset ?? 0)
  }

  reset(): void {
    this.offset.set(Vector3.createZero())

    this.target = undefined
    this.yaw = 0
    this.progress = 1
  }

  advance(settings: TransformActuator, seconds: number, read: (source: SignalReference) => boolean): void {
    let desired: TransformTarget | undefined

    for (const pose of settings.targets!) {
      if (read(pose.source)) {
        if (desired) {
          desired = this.target
          break
        }

        desired = pose
      }
    }

    if (desired !== this.target) {
      this.start.set(this.offset)

      this.startYaw = this.yaw
      this.target = desired
      this.elapsed = 0
      this.progress = 0

      const angle = Math.abs((desired?.yawOffset ?? 0) - this.startYaw)
      const isRotation = angle > 0 && !this.start.magnitude && !desired?.offset.some(Boolean)

      this.duration = (settings.activationDuration ?? 0) * (isRotation ? angle / 90 : 1)
    }

    if (this.progress === 1) {
      return
    }

    this.elapsed += seconds

    const t = this.elapsed >= this.duration - 1e-9 ? 1 : this.elapsed / this.duration

    this.progress = easeProgress(t, settings.easing)

    const end = desired?.offset ?? [0, 0, 0]

    this.offset.x = this.start.x + (end[0] - this.start.x) * this.progress
    this.offset.y = this.start.y + (end[1] - this.start.y) * this.progress
    this.offset.z = this.start.z + (end[2] - this.start.z) * this.progress
    this.yaw = this.startYaw + ((desired?.yawOffset ?? 0) - this.startYaw) * this.progress
  }
}

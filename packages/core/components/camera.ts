import { Register, Serialize, Uniform } from '@luz/serialization'
import { Matrix4, Vector3 } from '@luz/math'
import type { Component } from '../component'
import type { Transform } from '../transform'
import { Projector } from '../projector'

@Register('camera')
export class Camera extends Projector {
  readonly type = 'camera'
  readonly timestep: Component.Timestep = 'variable'

  @Serialize()
  trackTargetPath?: string

  trackingTarget?: Transform

  @Uniform()
  @Serialize()
  isDepthOfFieldEnabled: boolean = false

  @Uniform()
  @Serialize()
  focusDistance: number = 10.0 // in engine world units

  @Uniform()
  @Serialize()
  focalLength: number = 50.0 // in millimeters

  @Uniform()
  @Serialize()
  sensorHeight: number = 32.0 // in millimeters

  @Uniform()
  @Serialize()
  fStop: number = 2.8

  update(transform: Transform, deltaTime: number): void {
    const position = transform.worldTranslation
    const target = this.trackingTarget?.worldTranslation

    if (!this.trackTargetPath || !target || position.equals(target)) {
      super.update(transform, deltaTime)

      return
    }

    const direction = Vector3.subtract(target, position).normalize()

    // Blender uses its world Y axis (luz −Z) when looking straight up or down.
    const upDirection = Math.hypot(direction.x, direction.z) < 1e-6 ? Vector3.createBackward() : Vector3.createUp()

    Matrix4.createLookAtTransform(position, target, upDirection, this.correctedModelMatrix)
    this.updateFromMatrix(this.correctedModelMatrix)
  }

  static async deserialize(data: unknown): Promise<Camera> {
    const camera = (await super.deserialize(data)) as Camera

    if (
      camera.trackTargetPath !== undefined &&
      (typeof camera.trackTargetPath !== 'string' ||
        !/^(0|[1-9][0-9]*)(\/([^~/]|~[01])+)*$/.test(camera.trackTargetPath))
    ) {
      throw new Error('Camera trackTargetPath must be a relative entity path')
    }

    if (!Number.isFinite(camera.fieldOfView) || camera.fieldOfView <= 0 || camera.fieldOfView >= 180) {
      throw new Error('Camera fieldOfView must be between 0 and 180 degrees, exclusively')
    }

    return camera
  }
}

export const isCamera = (component: Component): component is Camera => {
  return component.type === 'camera'
}

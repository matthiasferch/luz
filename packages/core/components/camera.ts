import { Register, Serialize, Uniform } from '@luz/serialization'
import { Matrix4, Vector3 } from '@luz/math'
import type { CameraNavigation } from '@luz/formats'
import type { Component } from '../component'
import type { Transform } from '../transform'
import { Projector } from '../projector'

const validateNavigation = (navigation: CameraNavigation, isOrthographic: boolean): void => {
  if (!navigation || typeof navigation !== 'object' || Array.isArray(navigation)) {
    throw new Error('Invalid camera navigation')
  }

  if (navigation.mode === 'free' && Object.keys(navigation).length === 1) {
    return
  }

  if (navigation.mode !== 'orbit') {
    throw new Error('Invalid camera navigation mode or options')
  }

  const { pivot, minimumPitch, maximumPitch, panLimit, verticalPanLimit } = navigation
  const minimumZoom = isOrthographic ? navigation.minimumOrthographicScale : navigation.minimumDistance
  const maximumZoom = isOrthographic ? navigation.maximumOrthographicScale : navigation.maximumDistance

  if (
    Object.keys(navigation).length !== 8 ||
    !Array.isArray(pivot) ||
    pivot.length !== 3 ||
    !pivot.every(Number.isFinite) ||
    minimumZoom === undefined ||
    maximumZoom === undefined ||
    ![minimumPitch, maximumPitch, minimumZoom, maximumZoom, panLimit, verticalPanLimit].every(Number.isFinite) ||
    minimumPitch <= -90 ||
    maximumPitch >= 90 ||
    minimumPitch > maximumPitch ||
    minimumZoom <= 0 ||
    minimumZoom > maximumZoom ||
    panLimit < 0 ||
    panLimit > 1 ||
    verticalPanLimit < 0 ||
    verticalPanLimit > 1
  ) {
    throw new Error('Invalid camera navigation pivot or orbit limits')
  }
}

@Register('camera')
export class Camera extends Projector {
  readonly type = 'camera'
  readonly timestep: Component.Timestep = 'variable'

  @Serialize()
  override orthographicHeight = 0

  @Serialize()
  navigation?: CameraNavigation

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

  applyTransform(transform: Transform): void {
    const position = transform.worldTranslation
    const target = this.trackingTarget?.worldTranslation

    if (!this.trackTargetPath || !target || position.equals(target)) {
      super.applyTransform(transform)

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

    if (!Number.isFinite(camera.orthographicHeight) || camera.orthographicHeight < 0) {
      throw new Error('Camera orthographicHeight must be finite and nonnegative')
    }

    if (camera.navigation !== undefined) {
      validateNavigation(camera.navigation, camera.orthographicHeight > 0)
    }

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

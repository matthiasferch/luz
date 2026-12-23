import { BoundingBox } from '@luz/core'
import type { Camera, RevealMask, Transform } from '@luz/core'
import type { BoundingBoxDefinition, CrossingMechanic } from '@luz/formats'
import { Vector3 } from '@luz/math'
import type { PathConnection } from './walk-path'

// A small separation avoids coplanar landing tops fighting in the depth buffer.
const depthClearance = 1.01

export interface Occluder {
  readonly meshes: Readonly<Record<string, { boundingBox?: BoundingBoxDefinition }>>
  revealMask?: RevealMask
}

class RevealSurface {
  private readonly minimum: Vector3
  private readonly maximum: Vector3
  private readonly fadeWidth: number
  private readonly distance: number

  private mask?: RevealMask

  constructor(
    corners: NonNullable<CrossingMechanic['revealSurface']>,
    private readonly targets: Occluder[],
    start: Vector3,
    end: Vector3,
    snapRange: number,
    transform?: Transform
  ) {
    const origin = new Vector3(corners[0])
    const edge = Vector3.subtract(new Vector3(corners[1]), origin)
    const span = Vector3.subtract(new Vector3(corners[3]), origin)

    const normal = Vector3.calculateCrossProduct(edge, span)
    const area = normal.magnitude

    if (area < 1e-7) {
      throw new Error('A reveal surface requires two independent edges')
    }

    normal.normalize()

    const diagonal = Vector3.subtract(new Vector3(corners[2]), origin)
    const u = Vector3.calculateDotProduct(Vector3.calculateCrossProduct(diagonal, span), normal) / area
    const v = Vector3.calculateDotProduct(Vector3.calculateCrossProduct(edge, diagonal), normal) / area

    if (Math.abs(Vector3.calculateDotProduct(diagonal, normal)) > 0.0001 || u <= 0 || v <= 0 || u + v <= 1) {
      throw new Error('A reveal surface requires a planar convex quad')
    }

    const guide = new BoundingBox([start, ...corners.map((point) => new Vector3(point))])
    const points = [end]

    if (transform) {
      transform.refreshWorldTransform()

      for (const target of targets) {
        for (const { boundingBox } of Object.values(target.meshes)) {
          if (!boundingBox) {
            continue
          }

          const { minimum, maximum } = boundingBox

          for (const x of [minimum[0], maximum[0]]) {
            for (const y of [minimum[1], maximum[1]]) {
              for (const z of [minimum[2], maximum[2]]) {
                points.push(transform.modelMatrix.transformVector3(new Vector3([x, y, z])))
              }
            }
          }
        }
      }
    }

    // Every ray between the guide and the mesh lies within these displacement bounds.
    const occluder = new BoundingBox(points)
    const offset = Vector3.subtract(end, start)

    this.minimum = Vector3.subtract(occluder.minimum, guide.maximum)
    this.maximum = Vector3.subtract(occluder.maximum, guide.minimum)
    this.fadeWidth = Math.max(1e-5, Math.hypot(offset.x, offset.z) * Math.sin(snapRange / 2))
    this.distance = offset.magnitude
  }

  clear(): void {
    for (const target of this.targets) {
      if (target.revealMask === this.mask) {
        target.revealMask = undefined
      }
    }
  }

  update(camera: Camera): void {
    const view = camera.viewMatrix
    const x = view[2]
    const z = view[10]
    const { minimum, maximum } = this
    const farthestX = x < 0 ? minimum.x : maximum.x
    const farthestZ = z < 0 ? minimum.z : maximum.z

    // Project the displacement bounds onto the camera's right axis. Fade only
    // outside the overlap, when changing depth cannot slice a visible landing.
    const rightX = view[0]
    const rightZ = view[8]
    const leftEdge = rightX * (rightX < 0 ? maximum.x : minimum.x) + rightZ * (rightZ < 0 ? maximum.z : minimum.z)
    const rightEdge = rightX * (rightX < 0 ? minimum.x : maximum.x) + rightZ * (rightZ < 0 ? minimum.z : maximum.z)
    const gap = Math.max(0, leftEdge, -rightEdge)

    if (gap >= this.fadeWidth || x * farthestX < 0 || z * farthestZ < 0) {
      this.clear()

      return
    }

    // The last possible intersection along the orthographic sightline sets
    // the depth needed to keep the whole occluder behind the guide.
    const limitX = x === 0 ? Infinity : farthestX / x
    const limitZ = z === 0 ? Infinity : farthestZ / z
    const depth = Math.max(this.distance, Math.min(limitX, limitZ))
    const fade = gap / this.fadeWidth
    const weight = 1 - fade * fade * (3 - 2 * fade)

    this.mask ??= { camera, depthOffset: 0 }
    this.mask.camera = camera
    this.mask.depthOffset = depth * depthClearance * weight

    for (const target of this.targets) {
      target.revealMask = this.mask
    }
  }
}

export class PerspectiveCrossing implements PathConnection {
  private readonly offset: Vector3
  private readonly surface?: RevealSurface
  private readonly snapRange: number

  private isNextNearer = false

  isAligned = false

  constructor(
    private readonly settings: CrossingMechanic,
    start: Vector3,
    end: Vector3,
    occluders: Occluder[] = [],
    transform?: Transform
  ) {
    this.offset = Vector3.subtract(end, start)
    this.snapRange = (settings.snapAngle * Math.PI) / 180

    if (Math.hypot(this.offset.x, this.offset.z) < 1e-5) {
      throw new Error('Perspective crossings need horizontal separation')
    }

    if (settings.revealSurface) {
      this.surface = new RevealSurface(settings.revealSurface, occluders, start, end, this.snapRange, transform)
    }
  }

  reset(): void {
    this.isAligned = false

    this.surface?.clear()
  }

  get toPath(): string {
    return this.settings.toPath
  }

  get isOpen(): boolean {
    return this.isAligned
  }

  get approachClearance(): number {
    return this.settings.approachClearance
  }

  get departureClearance(): number {
    return this.settings.departureClearance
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

      if (Math.abs(angle) <= this.snapRange) {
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

    if (!this.surface) {
      return
    }

    const elevation = Math.atan2(y, Math.hypot(x, z))

    if (camera.orthographicHeight > 0 && (this.isAligned || Math.abs(Math.asin(view[6]) - elevation) < 0.0001)) {
      this.surface.update(camera)
    } else {
      this.surface.clear()
    }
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

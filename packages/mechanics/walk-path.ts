import type { PathMechanic } from '@luz/formats'
import { Vector3 } from '@luz/math'

export interface PathConnection {
  readonly toPath: string
  readonly approachClearance: number
  readonly departureClearance: number
  readonly isOpen: boolean
  applyPosition(position: Vector3, isNextSection: boolean): void
}

interface Segment {
  start: Vector3
  end: Vector3
  length: number
}

export class WalkPath {
  readonly segments: Segment[] = []

  length = 0
  entry?: PathConnection
  exit?: PathConnection

  constructor(settings: PathMechanic) {
    let start = new Vector3(settings.points[0])

    for (const point of settings.points.slice(1)) {
      const end = new Vector3(point)
      const length = Vector3.subtract(end, start).magnitude

      if (length < 1e-5) {
        throw new Error('Path segment is too short')
      }

      this.segments.push({ start, end, length })

      this.length += length
      start = end
    }
  }

  validate(): void {
    if ((this.entry?.departureClearance ?? 0) + (this.exit?.approachClearance ?? 0) >= this.length) {
      throw new Error('Path is too short for crossing clearance')
    }
  }
}

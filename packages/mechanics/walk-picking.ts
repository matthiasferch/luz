import type { Camera } from '@luz/core'
import { Vector3 } from '@luz/math'

export interface Span {
  start: Vector3
  end: Vector3
  length: number
  distance: number
  section: number
}

interface Destination {
  span: Span
  distance: number
}

function clipSegment(start: Vector3, end: Vector3, camera: Camera): [number, number] | undefined {
  const [nearPlane, farPlane] = camera.clipPlanes
  const depthChange = start.z - end.z

  if (!depthChange) {
    return -start.z >= nearPlane && -start.z <= farPlane ? [0, 1] : undefined
  }

  const nearFraction = (nearPlane + start.z) / depthChange
  const farFraction = (farPlane + start.z) / depthChange
  const lower = Math.max(0, Math.min(nearFraction, farFraction))
  const upper = Math.min(1, Math.max(nearFraction, farFraction))

  return lower <= upper ? [lower, upper] : undefined
}

export function pickDestination(
  camera: Camera,
  x: number,
  y: number,
  spans: Span[],
  radius: number
): Destination | undefined {
  const isPerspective = !camera.orthographicHeight
  const halfHeight = isPerspective ? Math.tan((camera.fieldOfView * Math.PI) / 360) : camera.orthographicHeight / 2

  x *= halfHeight * camera.aspect
  y *= halfHeight

  let bestSeparation = Infinity
  let bestDepth = Infinity
  let destination: Destination | undefined

  for (const span of spans) {
    const start = camera.viewMatrix.transformVector3(span.start)
    const end = camera.viewMatrix.transformVector3(span.end)
    const range = isPerspective ? clipSegment(start, end, camera) : [0, 1]

    if (!range) {
      continue
    }

    const [lower, upper] = range
    const clippedStart = lower === 0 ? start : Vector3.interpolateClamped(start, end, lower)
    const clippedEnd = upper === 1 ? end : Vector3.interpolateClamped(start, end, upper)
    const startDepth = isPerspective ? -clippedStart.z : 1
    const endDepth = isPerspective ? -clippedEnd.z : 1
    const startX = clippedStart.x / startDepth
    const startY = clippedStart.y / startDepth
    const dx = clippedEnd.x / endDepth - startX
    const dy = clippedEnd.y / endDepth - startY
    const squaredLength = dx * dx + dy * dy
    const fraction =
      squaredLength < 1e-14
        ? Number(endDepth < startDepth)
        : Math.max(0, Math.min(1, ((x - startX) * dx + (y - startY) * dy) / squaredLength))
    const separation = Math.hypot(x - startX - dx * fraction, y - startY - dy * fraction)

    // The screen fraction is nonlinear along a receding world-space segment.
    const weight = (fraction * startDepth) / ((1 - fraction) * endDepth + fraction * startDepth)
    const depth = startDepth + weight * (endDepth - startDepth)

    if (
      separation * depth < radius &&
      (separation < bestSeparation - 1e-9 || (Math.abs(separation - bestSeparation) < 1e-9 && depth < bestDepth))
    ) {
      bestSeparation = separation
      bestDepth = depth
      destination = { span, distance: span.distance + span.length * (lower + (upper - lower) * weight) }
    }
  }

  // A vertical exit at the end can also be tapped above its threshold.
  const lastSpan = spans[spans.length - 1]
  const goal = camera.viewMatrix.transformVector3(lastSpan.end)
  const goalDepth = isPerspective ? -goal.z : 1

  if (
    (!isPerspective ||
      (goalDepth >= camera.clipPlanes.x && goalDepth <= camera.clipPlanes.y && goalDepth <= bestDepth + radius)) &&
    Math.hypot(x * goalDepth - goal.x, Math.max(0, Math.abs(y * goalDepth - goal.y - radius * 0.6) - radius * 0.6)) <
      radius
  ) {
    return { span: lastSpan, distance: lastSpan.distance + lastSpan.length }
  }

  return destination
}

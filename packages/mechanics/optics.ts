import type { Entity, Component } from '@luz/core'
import type { EmitterMechanic, MechanismSettings, OpticMechanic, SensorMechanic, Tuple3 } from '@luz/formats'
import { Quaternion, Vector3 } from '@luz/math'
import { Ray, isBody, raycastCollider } from '@luz/physics'
import type { Collider } from '@luz/physics'

type Receiver = Extract<SensorMechanic, { subtype: 'receiver' }>
type Splitter = Extract<OpticMechanic, { subtype: 'splitter' }>
interface Target {
  entity: Entity
  settings: OpticMechanic | Receiver
}
interface Segment {
  entity: Entity
  models: (Component & { isVisible: boolean })[]
}

interface Emitter {
  entity: Entity
  settings: EmitterMechanic
  segments: Segment[]
}
interface Branch {
  ray: Ray
  remaining: number
  previous?: Target
}

const dot = Vector3.calculateDotProduct
const epsilon = 1e-5

function rotate(entity: Entity, direction: Tuple3): Vector3 {
  return entity.rotation.transformVector3(new Vector3(direction))
}

function place(segment: Entity, ray: Ray, distance: number): void {
  const { direction, origin } = ray

  segment.translation.set(Vector3.scale(direction, distance / 2).add(origin))

  const axis = new Vector3([direction.z, 0, -direction.x])

  if (axis.magnitude < epsilon) {
    Quaternion.setFromAxisAngle(new Vector3([1, 0, 0]), direction.y < 0 ? Math.PI : 0, segment.rotation)
  } else {
    Quaternion.setFromAxisAngle(axis.normalize(), Math.acos(Math.max(-1, Math.min(1, direction.y))), segment.rotation)
  }

  segment.scale.y = distance

  segment.updateTransform()
}

// Trace breadth first. Each rendered span consumes one pool entry, bounding work even for mirror cycles.
export class OpticalSystem {
  readonly hits: Set<Receiver | Splitter> = new Set()

  private readonly emitters: Emitter[] = []
  private readonly targets: Target[] = []
  private readonly blockers: Collider[]
  constructor(
    entities: Map<string, Entity>,
    bindings: { entity: Entity; settings: MechanismSettings }[],
    colliders: Collider[]
  ) {
    const used = new Set<Entity>()
    const optical = new Set<Entity>()

    for (const { entity, settings } of bindings) {
      if (settings.subtype === 'ray') {
        const segments = settings.segmentPaths.map((path) => {
          const segment = entities.get(path)

          if (
            !segment ||
            segment.parent ||
            used.has(segment) ||
            segment.animationMixer?.hasActiveAnimations ||
            Object.values(segment.components).some((component) => isBody(component) || component.type === 'mechanism')
          ) {
            throw new Error('Ray segment must be a unique undriven root: ' + path)
          }

          used.add(segment)

          return {
            entity: segment,
            models: Object.values(segment.components).filter(
              (component): component is Component & { isVisible: boolean } => component.type === 'model'
            )
          }
        })

        this.emitters.push({ entity, settings, segments })
      } else if (settings.type === 'optic' || settings.subtype === 'receiver') {
        this.targets.push({ entity, settings })
      } else {
        continue
      }

      optical.add(entity)
    }

    this.blockers = [...colliders]

    for (const entity of entities.values()) {
      if (optical.has(entity)) {
        continue
      }

      for (const component of Object.values(entity.components)) {
        if (isBody(component)) {
          this.blockers.push(component.volume)
        }
      }
    }
  }

  trace(): void {
    this.hits.clear()

    for (const { settings, entity, segments } of this.emitters) {
      const origin = rotate(entity, settings.offset).add(entity.translation)
      const branches: Branch[] = [
        { ray: new Ray({ origin, direction: rotate(entity, settings.direction) }), remaining: settings.range }
      ]

      for (const [index, segment] of segments.entries()) {
        const branch = branches[index]

        for (const model of segment.models) {
          model.isVisible = !!branch
        }

        if (branch) {
          this.traceBranch(branch, segment.entity, branches)
        }
      }
    }
  }

  private traceBranch({ ray, remaining, previous }: Branch, segment: Entity, branches: Branch[]): void {
    let distance = remaining
    let hit: Target | undefined

    for (const collider of this.blockers) {
      const blocker = raycastCollider(ray, collider, distance)

      if (blocker) {
        distance = blocker.distance
      }
    }

    for (const target of this.targets) {
      if (target === previous) {
        continue
      }

      const { settings, entity } = target
      const relative = rotate(entity, settings.offset).add(entity.translation).subtract(ray.origin)
      // Splitters collect from any direction. Mirrors are two-sided, receivers are front-facing.
      const normal = settings.subtype === 'splitter' ? ray.direction : rotate(entity, settings.normal).normalize()
      const incidence = dot(ray.direction, normal)

      if (Math.abs(incidence) < epsilon || (settings.subtype === 'receiver' && incidence >= 0)) {
        continue
      }

      const t = dot(relative, normal) / incidence

      if (
        t <= epsilon ||
        t > distance ||
        relative.subtract(Vector3.scale(ray.direction, t)).magnitude > settings.radius
      ) {
        continue
      }

      distance = t
      hit = target
    }

    // Test only the nearest hit so an intervening body also cuts power to the splitter.
    let outlets: Vector3[] | undefined

    if (hit?.settings.subtype === 'splitter') {
      const { entity, settings } = hit

      outlets = [rotate(entity, settings.firstDirection), rotate(entity, settings.secondDirection)]

      if (settings.thirdDirection) {
        outlets.push(rotate(entity, settings.thirdDirection))

        const scores = outlets.map((direction) => -dot(ray.direction, direction.normalize()))
        const best = Math.max(...scores)

        if (best < Math.cos(((settings.acceptanceAngle ?? 6) * Math.PI) / 180)) {
          // A closed face absorbs the incoming beam at the housing, before the optical center.
          const center = rotate(entity, settings.offset).add(entity.translation)
          const miss = center.subtract(ray.origin).subtract(Vector3.scale(ray.direction, distance))

          distance -= Math.sqrt(Math.max(0, settings.radius ** 2 - dot(miss, miss)))
          hit = undefined
        } else {
          outlets.splice(scores.indexOf(best), 1)
        }
      }

      if (hit) {
        this.hits.add(settings)
      }
    }

    place(segment, ray, Math.max(epsilon, distance))

    if (!hit) {
      return
    }

    const { settings, entity } = hit

    if (settings.subtype === 'receiver') {
      this.hits.add(settings)

      return
    }

    if (remaining - distance <= epsilon) {
      return
    }

    const origin = Vector3.scale(ray.direction, distance).add(ray.origin)
    const spawn = (direction: Vector3): void => {
      branches.push({ ray: new Ray({ origin, direction }), previous: hit, remaining: remaining - distance })
    }

    if (settings.subtype === 'mirror') {
      const normal = rotate(entity, settings.normal).normalize()

      spawn(Vector3.subtract(ray.direction, normal.scale(2 * dot(ray.direction, normal))))
    } else {
      outlets?.forEach(spawn)
    }
  }
}

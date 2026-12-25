import type { Camera, Component, Entity, RevealMask } from '@luz/core'
import type { InteractionMechanic } from '@luz/formats'
import { Quaternion, Vector3 } from '@luz/math'
import { WalkCycle } from './walk-cycle'
import { pickDestination } from './walk-picking'
import type { Span } from './walk-picking'
import type { PathConnection, WalkPath } from './walk-path'

type Walk = Extract<InteractionMechanic, { subtype: 'walk' }>

interface WalkSpan extends Span {
  startStep: number
  stepCount: number
}

interface Junction {
  link: PathConnection
  approachLimit: number
  departureLimit: number
  distance: number
  section: number
}

type DepthModel = Component & { revealMask?: RevealMask }

function isModel(component: Component): component is DepthModel {
  return component.type === 'model'
}

class WalkDepth {
  private readonly models: DepthModel[] = []

  private mask?: RevealMask

  constructor(entity: Entity) {
    for (const [, part] of entity.iterateEntries()) {
      this.models.push(...Object.values(part.components).filter(isModel))
    }
  }

  apply(mask?: RevealMask): void {
    if (mask === this.mask) {
      return
    }

    for (const model of this.models) {
      if (model.revealMask === this.mask) {
        model.revealMask = mask
      }
    }

    this.mask = mask
  }
}

export class WalkRoute {
  private readonly spans: WalkSpan[] = []
  private readonly crossings: Junction[] = []
  private readonly limbs: { entity: Entity; rotation: Quaternion; amplitude: number }[] = []
  private readonly cycle?: WalkCycle
  private readonly marker?: Entity
  private readonly markerScale?: Vector3
  private readonly surfaces: (DepthModel | undefined)[] = []
  private readonly actorDepth?: WalkDepth
  private readonly markerDepth?: WalkDepth

  private length = 0
  private distance = 0
  private destination = 0
  private destinationSection = 0
  private section = 0
  private travel = 0
  private pace = 0
  private markerAge = Infinity
  private crossing?: Junction

  hasStepped = false

  constructor(
    private readonly actor: Entity,
    private readonly settings: Walk,
    entities: Map<string, Entity>,
    paths: Map<string, WalkPath>
  ) {
    let startStep = 0
    let pathName: string | undefined = settings.path

    const visited = new Set<string>()

    while (pathName) {
      const path = paths.get(pathName)

      if (!path || visited.has(pathName)) {
        throw new Error(`Missing or cyclic walk path '${pathName}'`)
      }

      visited.add(pathName)

      const parent = entities.get(pathName)?.parent
      const section = this.crossings.length

      this.surfaces.push(parent && Object.values(parent.components).find(isModel))

      for (const segment of path.segments) {
        const stepCount = Math.max(1, Math.round(segment.length / settings.stepLength))

        this.spans.push({ ...segment, distance: this.length, section, startStep, stepCount })

        this.length += segment.length
        startStep += stepCount
      }

      if (path.exit) {
        this.crossings.push({
          link: path.exit,
          distance: this.length,
          section,
          approachLimit: this.length - path.exit.approachClearance,
          departureLimit: this.length + path.exit.departureClearance
        })
      }

      pathName = path.exit?.toPath
    }

    if (settings.walkAction) {
      this.cycle = new WalkCycle(actor, settings)
    }

    if (settings.markerPath) {
      this.marker = entities.get(settings.markerPath)

      if (!this.marker || this.marker.parent || this.marker === actor) {
        throw new Error('Walk marker must be a separate scene root')
      }

      this.markerScale = this.marker.scale.clone()
    }

    if (this.surfaces.some(Boolean)) {
      this.actorDepth = new WalkDepth(actor)
      this.markerDepth = this.marker && new WalkDepth(this.marker)
    }

    const addLimb = (path: string | undefined, amplitude: number) => {
      if (!path) {
        return
      }

      const entity = entities.get(path)

      if (!entity || entity.parent !== actor) {
        throw new Error('Walking limbs must be children of the walker')
      }

      this.limbs.push({ entity, amplitude, rotation: entity.rotation.clone() })
    }

    addLimb(settings.leftLegPath, 0.42)
    addLimb(settings.rightLegPath, -0.42)
    addLimb(settings.leftArmPath, -0.28)
    addLimb(settings.rightArmPath, 0.28)
  }

  get currentCrossing(): PathConnection | undefined {
    return this.crossing?.link
  }

  get isComplete(): boolean {
    return this.distance === this.length
  }

  private get isBetweenLandings(): boolean {
    return (
      !!this.crossing && this.distance > this.crossing.approachLimit && this.distance < this.crossing.departureLimit
    )
  }

  updateDepth(): void {
    // On a crossing, applyPosition already places the walker on the nearer landing.
    this.actorDepth?.apply(this.isBetweenLandings ? undefined : this.surfaces[this.section]?.revealMask)
    this.markerDepth?.apply(this.surfaces[this.destinationSection]?.revealMask)
  }

  clearDepth(): void {
    this.actorDepth?.apply()
    this.markerDepth?.apply()
  }

  reset(): void {
    this.clearDepth()

    this.distance = this.destination = this.travel = 0
    this.section = this.destinationSection = 0

    this.actor.translation.set(this.spans[0].start)

    this.pace = 0
    this.markerAge = Infinity
    this.hasStepped = false
    this.crossing = undefined

    this.cycle?.reset()
    this.updatePose(0)
  }

  private getSpan(distance: number, section: number): WalkSpan {
    return (
      this.spans.find((span) => span.section === section && distance <= span.distance + span.length) ??
      this.spans[this.spans.length - 1]
    )
  }

  private getPosition(span: Span, distance: number): Vector3 {
    return Vector3.interpolateClamped(span.start, span.end, (distance - span.distance) / span.length)
  }

  selectDestination(camera: Camera, x: number, y: number): boolean {
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      return false
    }

    const hit = pickDestination(camera, x, y, this.spans, this.settings.pickRadius)

    if (!hit) {
      return false
    }

    const { distance, span: target } = hit

    const isStep = this.settings.isStepAligned && target.start.y !== target.end.y

    this.destination = isStep
      ? target.distance + (distance - target.distance >= target.length / 2 ? target.length : 0)
      : distance
    this.destinationSection = target.section

    this.limitDestination(true)

    if (this.marker) {
      const span = this.getSpan(this.destination, this.destinationSection)

      this.marker.translation.set(this.getPosition(span, this.destination))
      this.markerDepth?.apply(this.surfaces[this.destinationSection]?.revealMask)

      this.markerAge = 0
    }

    return true
  }

  private limitDestination(isSelecting = false): void {
    for (const { link, section, approachLimit, departureLimit } of this.crossings) {
      const isApproaching = this.section <= section

      if (link.isOpen) {
        const isOnApproach = this.destinationSection === section && this.destination > approachLimit
        const isOnDeparture = this.destinationSection === section + 1 && this.destination < departureLimit

        if (isSelecting && (isOnApproach || isOnDeparture)) {
          this.destination = isApproaching ? departureLimit : approachLimit
          this.destinationSection = isApproaching ? section + 1 : section
        }
      } else if (isApproaching && (this.destination > approachLimit || this.destinationSection > section)) {
        this.destination = approachLimit
        this.destinationSection = section
      } else if (!isApproaching && (this.destination < departureLimit || this.destinationSection <= section)) {
        this.destination = departureLimit
        this.destinationSection = section + 1
      }
    }
  }

  private shouldHoldView(crossing: Junction, distance: number): boolean {
    const { stepLength } = this.settings

    return (
      distance >= Math.min(crossing.approachLimit, crossing.distance - stepLength) &&
      distance <= Math.max(crossing.departureLimit, crossing.distance + stepLength)
    )
  }

  private getPace(deltaTime: number, direction: number, remaining: number): number {
    const { speed, stepLength } = this.settings

    if (!this.cycle) {
      return speed
    }

    // Accelerate over part of a step and brake early enough to settle at the destination.
    const acceleration = (speed * speed) / (stepLength * 0.58)

    if (direction && Math.sign(this.pace) !== direction) {
      this.pace = 0
    }

    this.pace =
      direction *
      Math.min(speed, Math.abs(this.pace) + acceleration * deltaTime, Math.sqrt(2 * acceleration * remaining))

    return Math.abs(this.pace)
  }

  private getStride(deltaTime: number, direction: number, remaining: number): number {
    const { speed, slopeSpeed } = this.settings
    const pace = this.getPace(deltaTime, direction, remaining)

    if (slopeSpeed === undefined || !direction) {
      return Math.min(remaining, deltaTime * pace)
    }

    // Spend any time left at a landing at the speed of the next span.
    let time = deltaTime * (pace / speed)
    let stride = 0
    let index = this.spans.findIndex((span) => this.distance <= span.distance + span.length)

    while (index >= 0 && index < this.spans.length) {
      const span = this.spans[index]
      const spanSpeed = Math.abs(span.end.y - span.start.y) > 1e-5 ? slopeSpeed : speed
      const boundary = direction > 0 ? span.distance + span.length : span.distance
      const limit = Math.min(remaining, Math.abs(boundary - this.distance))
      const duration = (limit - stride) / spanSpeed

      if (time < duration) {
        return stride + time * spanSpeed
      }

      if (limit === remaining) {
        return remaining
      }

      time -= duration
      stride = limit
      index += direction
    }

    return remaining
  }

  advance(deltaTime: number): void {
    this.hasStepped = false

    if (this.distance === this.destination && (!this.marker || this.markerAge >= 0.7)) {
      return
    }

    this.markerAge += deltaTime

    this.limitDestination()

    const direction = Math.sign(this.destination - this.distance)
    const remaining = Math.abs(this.destination - this.distance)
    const stride = this.getStride(deltaTime, direction, remaining)
    const previousDistance = this.distance
    const previousSection = this.section
    const nextDistance = stride === remaining ? this.destination : this.distance + direction * stride

    for (const crossing of this.crossings) {
      const { section, distance } = crossing
      const isForward = this.section <= section && this.destinationSection > section
      const isBackward = this.section > section && this.destinationSection <= section

      if (!isForward && !isBackward) {
        continue
      }

      if (this.shouldHoldView(crossing, nextDistance)) {
        this.crossing = crossing
      }

      if (isForward && nextDistance > distance) {
        this.section = section + 1
      } else if (isBackward && nextDistance < distance) {
        this.section = section
      }
    }

    this.distance = nextDistance

    if (this.distance === this.destination) {
      // A zero clearance can put the destination exactly on the shared route distance.
      this.section = this.destinationSection
      this.pace = 0
    }

    if (this.crossing && (this.distance === this.destination || !this.shouldHoldView(this.crossing, this.distance))) {
      this.crossing = undefined
    }

    const span = this.getSpan(this.distance, this.section)

    this.actor.translation.set(this.getPosition(span, this.distance))

    if (this.crossing && this.isBetweenLandings) {
      this.crossing.link.applyPosition(this.actor.translation, this.section > this.crossing.section)
    }

    this.updateDepth()

    if (stride > 0) {
      const difference = Vector3.subtract(span.end, span.start).scale(direction)

      if (difference.x || difference.z) {
        const facing = Quaternion.setFromAxisAngle(Vector3.createUp(), Math.atan2(-difference.z, difference.x))

        if (this.cycle) {
          this.actor.rotation.interpolateSpherical(facing, 1 - Math.exp(-deltaTime * 10))
        } else {
          this.actor.rotation.set(facing)
        }
      }

      if (this.settings.isStepAligned) {
        const previousSpan = this.getSpan(previousDistance, previousSection)
        const previousStep = this.getStep(previousSpan, previousDistance)
        const step = this.getStep(span, this.distance)

        this.hasStepped = Math.floor(step + 0.5) !== Math.floor(previousStep + 0.5)
      } else {
        this.hasStepped =
          Math.floor((this.travel + stride) / this.settings.stepLength) >
          Math.floor(this.travel / this.settings.stepLength)
      }

      this.travel += stride
    }

    const swing =
      Math.sin((Math.PI * this.travel) / this.settings.stepLength) *
      Math.min(1, (Math.abs(this.destination - this.distance) / this.settings.stepLength) * 2)

    this.cycle?.advance(
      this.settings.isStepAligned
        ? 0.5 + direction * this.getStep(span, this.distance)
        : this.travel / this.settings.stepLength,
      stride,
      (span.end.y - span.start.y) * direction,
      Math.abs(this.destination - this.distance)
    )
    this.updatePose(swing)
  }

  private getStep(span: WalkSpan, distance: number): number {
    return span.startStep + ((distance - span.distance) / span.length) * span.stepCount
  }

  private updatePose(swing: number): void {
    for (const { entity, rotation, amplitude } of this.limbs) {
      Quaternion.multiply(
        Quaternion.setFromAxisAngle(Vector3.createForward(), swing * amplitude),
        rotation,
        entity.rotation
      )
    }

    if (this.marker && this.markerScale) {
      const size = this.markerAge < 0.7 ? Math.sin(Math.PI * Math.sqrt(this.markerAge / 0.7)) : 0

      this.marker.scale.set(this.markerScale)
      this.marker.scale.scale(Math.max(0.0001, size))
    }
  }
}

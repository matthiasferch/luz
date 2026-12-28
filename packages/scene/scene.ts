import { Serializable, Serialize, readDefinition } from '@luz/serialization'
import { MechanicsRuntime, Mechanism } from '@luz/mechanics'
import { SynchronizationPolicy } from '@luz/formats'
import { SetTransition, validateSets } from './scene-sets'
import type {
  AtmosphereDefinition,
  MessageActuator,
  SignalReference,
  EnvironmentDefinition,
  SceneSetDefinition
} from '@luz/formats'
import { Quaternion, Vector3 } from '@luz/math'
import { Entity, isTransformAnimation, isCamera } from '@luz/core'
import type { RigidPose, Camera } from '@luz/core'
import type { Body, CollisionManifold } from '@luz/physics'
import { Collider, PhysicsWorld, isBiped, isBody } from '@luz/physics'

function validateAtmosphere(value: unknown): void {
  for (const [layer, definition] of Object.entries(readDefinition(value, 'Scene atmosphere'))) {
    const data = readDefinition(definition, 'Atmosphere layer')
    const fields = new Set<string>()
    const requireNumber = (key: string, minimum = -Infinity, maximum = Infinity) => {
      fields.add(key)

      const number = data[key]

      if (typeof number !== 'number' || !Number.isFinite(number) || number < minimum || number > maximum) {
        throw new Error('Invalid atmosphere ' + layer + '.' + key)
      }
    }

    const requireColor = (key: string) => {
      fields.add(key)

      const color = data[key]

      if (
        !Array.isArray(color) ||
        color.length !== 3 ||
        !color.every((channel) => Number.isFinite(channel) && channel >= 0 && channel <= 1)
      ) {
        throw new Error('Invalid atmosphere color for ' + layer)
      }
    }

    switch (layer) {
      case 'viewportAnchor': {
        fields.add('translation')
        fields.add('rotation')

        const { translation, rotation } = data

        if (
          !Array.isArray(translation) ||
          translation.length !== 3 ||
          !translation.every(Number.isFinite) ||
          !Array.isArray(rotation) ||
          rotation.length !== 4 ||
          !rotation.every(Number.isFinite) ||
          !rotation.some((value) => value !== 0)
        ) {
          throw new Error('Invalid atmosphere viewport anchor')
        }

        break
      }
      case 'aurora':
        requireColor('color')
        requireColor('secondaryColor')
        requireNumber('intensity', 0)
        requireNumber('rotation')
        requireNumber('elevation', -90, 90)
        requireNumber('speed')
        break
      case 'stardust':
        requireColor('color')
        requireNumber('density', 0, 1)
        requireNumber('speed')
        break
      case 'heightFog':
        requireColor('color')
        requireNumber('depth', Number.MIN_VALUE)
        requireNumber('height')
        requireNumber('opacity', 0, 1)
        requireNumber('backgroundDistance', Number.MIN_VALUE)
        break
      default:
        throw new Error('Unknown atmosphere layer ' + layer)
    }

    if (Object.keys(data).some((key) => !fields.has(key))) {
      throw new Error('Unknown atmosphere field in ' + layer)
    }
  }
}

const { exp } = Math

interface SimulationSnapshot {
  entity: Entity
  translation: Vector3
  rotation: Quaternion
  scale: Vector3
}

export class Scene extends Serializable {
  *iterateEntries(): IterableIterator<[string, Entity]> {
    for (const [name, root] of Object.entries(this.entities)) {
      root.parent = undefined
      yield* root.iterateEntries(Entity.escapePath(name))
    }
  }

  collectEntities(): Entity[] {
    return Array.from(this.iterateEntries(), ([, entity]) => entity)
  }

  findEntity(path: string): Entity | undefined {
    if (Object.prototype.hasOwnProperty.call(this.entities, path)) {
      return this.entities[path]
    }

    return Array.from(this.iterateEntries()).find(([key]) => key === path)?.[1]
  }

  updateTransforms(): void {
    for (const [, entity] of this.iterateEntries()) {
      entity.updateTransform()
    }
  }

  private resolveCameraTarget(owner: Entity, path: string): Entity | undefined {
    const [count, ...names] = path.split('/')
    const ancestorCount = Number(count)

    let entity: Entity | undefined = owner

    for (let index = 0; index < ancestorCount; index++) {
      if (!entity) {
        return undefined
      }

      entity = entity.parent
    }

    for (const token of names) {
      const name = token.replace(/~1/g, '/').replace(/~0/g, '~')
      const children: Record<string, Entity> = entity ? entity.children : this.entities

      if (!Object.prototype.hasOwnProperty.call(children, name)) {
        return undefined
      }

      entity = children[name]
    }

    return entity
  }

  private updateComponents(entities: Entity[], deltaTime?: number): void {
    for (const entity of entities) {
      for (const component of Object.values(entity.components)) {
        if (isCamera(component) && component.trackTargetPath !== undefined) {
          component.trackingTarget = this.resolveCameraTarget(entity, component.trackTargetPath)

          if (deltaTime === undefined) {
            component.update(entity, 0)
          }
        }
      }

      if (deltaTime !== undefined) {
        entity.update(deltaTime)
      }
    }
  }

  selectCamera(): { entity: Entity; camera: Camera } {
    const findCameras = (entity: Entity) => Object.values(entity.components).filter(isCamera)
    const path = this.activeSet && this.sets?.[this.activeSet].camera

    if (path) {
      const entity = this.findEntity(path)
      const cameras = entity && findCameras(entity)

      if (!entity || cameras?.length !== 1) {
        throw new Error('Invalid set camera: ' + path)
      }

      return { entity, camera: cameras[0] }
    }

    const root = this.entities.Camera
    const preferredCameras = root && findCameras(root)

    if (preferredCameras?.length === 1) {
      return { entity: root, camera: preferredCameras[0] }
    }

    const candidates = this.collectEntities().flatMap((entity) =>
      findCameras(entity).map((camera) => ({ entity, camera }))
    )

    if (candidates.length !== 1) {
      throw new Error(
        `Expected one camera or a root named 'Camera'; found ${candidates.length} cameras. Name the desired root 'Camera'.`
      )
    }

    return candidates[0]
  }

  @Serialize()
  atmosphere?: AtmosphereDefinition

  @Serialize()
  environment?: EnvironmentDefinition & { rotation: number }

  @Serialize()
  readonly gravity: Vector3

  @Serialize()
  isRigidBodyInteractionEnabled = true

  @Serialize()
  readonly linearDamping: number = 0.02

  @Serialize()
  readonly angularDamping: number = 0.05

  @Serialize(Entity)
  readonly entities: Record<string, Entity> = {}

  @Serialize(Collider)
  readonly colliders: Record<string, Collider> = {}

  readonly physics = new PhysicsWorld()

  private currentMechanics = new MechanicsRuntime()
  get mechanics() {
    return this.currentMechanics
  }

  @Serialize()
  sets?: Record<string, SceneSetDefinition>

  @Serialize()
  initialSet?: string

  private currentSet?: string
  private localContent?: Scene
  private sharedContent?: Scene
  private transition?: SetTransition
  private isLoadingSet = false
  private loadSetEntities?: (nodes: SceneSetDefinition['entities']) => Promise<Record<string, Entity>>

  private readonly setListeners = new Set<() => void>()

  onMessage?: (settings: MessageActuator) => void
  onPrepareSet?: (content: Scene, candidate: Scene) => Promise<void>
  onReleaseSet?: (content: Scene) => void
  onSetError?: (error: unknown) => void
  get activeSet() {
    return this.currentSet
  }

  get isChangingSet() {
    return this.isLoadingSet || !!this.transition
  }

  get setFade() {
    return this.transition?.opacity ?? 0
  }

  subscribeToSets(listener: () => void) {
    this.setListeners.add(listener)

    return () => this.setListeners.delete(listener)
  }

  @Serialize()
  readonly signals: Record<string, SignalReference> = {}

  get collisionManifolds(): readonly CollisionManifold[] {
    return this.physics.collisionManifolds
  }

  @Serialize()
  fixedTimeStep = 1 / 60

  @Serialize()
  maximumSubsteps = 4

  @Serialize()
  synchronizationPolicy: SynchronizationPolicy = 'drop'

  onBeforePhysicsStep: ((deltaTime: number) => void) | undefined = undefined
  droppedSimulationTime = 0
  get interpolationAlpha(): number {
    return Math.min(1, this.elapsedTime / this.fixedTimeStep)
  }
  private readonly previousPhysicsPoses = new Map<Entity, RigidPose>()
  private readonly poseEntities = new Set<Entity>()

  interpolatePose(entity: Entity): RigidPose {
    const previousPose = this.previousPhysicsPoses.get(entity)

    if (!previousPose) {
      return { translation: entity.translation.clone(), rotation: entity.rotation.clone() }
    }

    const alpha = this.interpolationAlpha
    const translation = Vector3.scale(previousPose.translation, 1 - alpha).add(Vector3.scale(entity.translation, alpha))

    let dot = 0

    for (let index = 0; index < 4; index++) {
      dot += previousPose.rotation[index] * entity.rotation[index]
    }

    const rotation = new Quaternion()

    for (let index = 0; index < 4; index++) {
      rotation[index] = previousPose.rotation[index] * (1 - alpha) + entity.rotation[index] * alpha * (dot < 0 ? -1 : 1)
    }

    return { translation, rotation: rotation.normalize() }
  }

  private wasPhysicsEnabled = false
  private elapsedTime: number = 0
  private simulationState: SimulationSnapshot[] = []

  get collisionStatistics() {
    return this.physics.collisionStatistics
  }

  constructor() {
    super()

    this.gravity = new Vector3([0, -9.81, 0])
  }

  static async deserialize(
    data: unknown,
    loadSetEntities?: (nodes: SceneSetDefinition['entities']) => Promise<Record<string, Entity>>
  ): Promise<Scene> {
    const definition = { ...readDefinition(data, 'Scene') }

    for (const key of ['entities', 'colliders']) {
      if (definition[key] !== undefined) {
        readDefinition(definition[key], `Scene ${key}`)
      }
    }

    if (definition.atmosphere !== undefined) {
      validateAtmosphere(definition.atmosphere)
    }

    if (definition.environment !== undefined) {
      const environment = readDefinition(definition.environment, 'Scene environment')

      for (const key of ['sky', 'radiance', 'irradiance']) {
        if (typeof environment[key] !== 'string' || !environment[key]) {
          throw new Error(`Scene environment ${key} must be a nonempty string`)
        }
      }

      if (
        environment.rotation !== undefined &&
        (typeof environment.rotation !== 'number' || !Number.isFinite(environment.rotation))
      ) {
        throw new Error('Scene environment rotation must be finite')
      }

      const { projection, fit, intensity } = environment

      if (projection !== undefined && projection !== 'environment' && projection !== 'viewport') {
        throw new Error('Scene environment projection must be environment or viewport')
      }

      if (fit !== undefined && fit !== 'cover' && fit !== 'contain' && fit !== 'stretch') {
        throw new Error('Scene environment fit must be cover, contain or stretch')
      }

      if (intensity !== undefined && (typeof intensity !== 'number' || !Number.isFinite(intensity) || intensity < 0)) {
        throw new Error('Scene environment intensity must be finite and nonnegative')
      }

      definition.environment = { ...environment, rotation: environment.rotation ?? 0 }
    }

    if (
      definition.isRigidBodyInteractionEnabled !== undefined &&
      typeof definition.isRigidBodyInteractionEnabled !== 'boolean'
    ) {
      throw new Error('Scene isRigidBodyInteractionEnabled must be a boolean')
    }

    validateSets(definition)

    const scene = (await super.deserialize(definition)) as Scene

    scene.loadSetEntities = loadSetEntities

    if (scene.initialSet) {
      const shared = new Scene()

      Object.assign(shared.entities, scene.entities)
      Object.assign(shared.colliders, scene.colliders)
      Object.assign(shared.signals, scene.signals)

      scene.sharedContent = shared

      scene.validateSimulationSettings()
      // Shared mechanics must resolve without reaching into a particular set.
      scene.updateTransforms()
      scene.captureSimulationState()

      await scene.activateSet(scene.initialSet)

      return scene
    }

    scene.validateSimulationSettings()

    for (const [name, entity] of Object.entries(scene.entities)) {
      entity.validateHierarchy(name)
    }

    scene.updateTransforms()
    scene.updateComponents(scene.collectEntities())
    scene.captureSimulationState()

    return scene
  }

  serialize(): Record<string, unknown> {
    const document = super.serialize()

    if (this.sharedContent) {
      const shared = this.sharedContent.serialize()

      for (const field of ['entities', 'colliders', 'signals']) {
        document[field] = shared[field]
      }
    }

    return document
  }

  private static async createContent(set: SceneSetDefinition, loadEntities: Scene['loadSetEntities']) {
    const entities = loadEntities ? await loadEntities(set.entities) : set.entities

    return (await super.deserialize({ entities, colliders: set.colliders, signals: set.signals })) as Scene
  }

  async activateSet(key: string): Promise<void> {
    if (this.isChangingSet) {
      throw new Error('Set transition already in progress')
    }

    await this.switchSet(key)
  }

  async resetSet(): Promise<void> {
    if (this.currentSet) {
      await this.activateSet(this.currentSet)
    } else {
      this.resetSimulation()
    }
  }

  async restart(): Promise<void> {
    if (this.initialSet) {
      await this.activateSet(this.initialSet)
    }

    this.restoreSimulation(true)
  }

  private async switchSet(key: string): Promise<void> {
    if (!this.sets || !Object.prototype.hasOwnProperty.call(this.sets, key) || !this.sharedContent) {
      throw new Error('Unknown scene set: ' + key)
    }

    this.isLoadingSet = true

    this.mechanics.endDrag(true)

    try {
      const set = this.sets[key]
      const content = await Scene.createContent(set, this.loadSetEntities)
      const candidate = new Scene()

      candidate.sets = this.sets
      candidate.currentSet = key

      for (const field of ['entities', 'colliders', 'signals'] as const) {
        Object.assign(candidate[field], this.sharedContent[field], content[field])
      }

      for (const [name, entity] of Object.entries(candidate.entities)) {
        entity.validateHierarchy(name)
      }

      candidate.updateTransforms()
      candidate.updateComponents(candidate.collectEntities())

      if (set.camera) {
        candidate.selectCamera()
      }

      candidate.captureState(this)

      await this.onPrepareSet?.(content, candidate)

      const outgoing = this.localContent

      this.localContent = content
      this.currentSet = key
      this.elapsedTime = 0
      this.droppedSimulationTime = 0

      this.previousPhysicsPoses.clear()
      this.poseEntities.clear()
      this.physics.reset()

      for (const field of ['entities', 'colliders', 'signals'] as const) {
        for (const name of Object.keys(this[field])) {
          delete this[field][name]
        }

        Object.assign(this[field], candidate[field])
      }

      this.currentMechanics.releaseCrossings(candidate.mechanics)

      this.currentMechanics = candidate.mechanics
      this.simulationState = candidate.simulationState

      this.bindActuatorRequests()

      if (outgoing) {
        this.onReleaseSet?.(outgoing)
      }

      for (const listener of this.setListeners) {
        listener()
      }
    } finally {
      this.isLoadingSet = false
    }
  }

  private bindActuatorRequests() {
    this.mechanics.onMessage = (settings) => this.onMessage?.(settings)
    this.mechanics.onSetRequest = (settings) => {
      if (!this.isChangingSet) {
        this.transition = new SetTransition(settings)
      }
    }
  }

  private advanceTransition(deltaTime: number) {
    const transition = this.transition

    if (!transition || transition.isLoading || !transition.advance(deltaTime)) {
      return
    }

    if (transition.isIncoming) {
      this.transition = undefined

      return
    }

    transition.isLoading = true

    void this.switchSet(transition.settings.target)
      .catch((error: unknown) => {
        if (this.onSetError) {
          this.onSetError(error)
        } else {
          console.error('Could not activate scene set', error)
        }
      })
      .finally(() => {
        if (!transition.reveal()) {
          this.transition = undefined
        }
      })
  }

  private validateSimulationSettings(): void {
    if (
      !Number.isFinite(this.linearDamping) ||
      this.linearDamping < 0 ||
      !Number.isFinite(this.angularDamping) ||
      this.angularDamping < 0
    ) {
      throw new Error('Scene damping must be finite and nonnegative')
    }

    if (
      !Number.isFinite(this.fixedTimeStep) ||
      this.fixedTimeStep <= 0 ||
      !Number.isInteger(this.maximumSubsteps) ||
      this.maximumSubsteps <= 0 ||
      !['drop', 'retain'].includes(this.synchronizationPolicy)
    ) {
      throw new Error('Invalid fixed-step configuration')
    }
  }

  captureSimulationState() {
    this.captureState()
  }

  private captureState(previous?: Scene) {
    for (const entity of this.collectEntities()) {
      for (const component of Object.values(entity.components)) {
        if (
          component instanceof Mechanism &&
          component.settings.subtype === 'set' &&
          (!this.sets || !Object.prototype.hasOwnProperty.call(this.sets, component.settings.target))
        ) {
          throw new Error('Unknown scene set: ' + component.settings.target)
        }
      }
    }

    this.mechanics.bind(this.iterateEntries(), Object.values(this.colliders), this.signals, previous?.mechanics)
    this.bindActuatorRequests()

    const snapshots = new Map(previous?.simulationState.map((snapshot) => [snapshot.entity, snapshot]))

    this.simulationState = this.collectEntities()
      .filter((entity) =>
        Object.values(entity.components).some(
          (component) => isBody(component) || isTransformAnimation(component) || component instanceof Mechanism
        )
      )
      .map(
        (entity) =>
          snapshots.get(entity) ?? {
            entity,
            translation: entity.translation.clone(),
            rotation: entity.rotation.clone(),
            scale: entity.scale.clone()
          }
      )

    for (const { entity } of this.simulationState) {
      if (!snapshots.has(entity)) {
        entity.validateHierarchy()
        entity.animationMixer?.reset()
      }
    }
  }

  resetSimulation() {
    this.restoreSimulation(false)
  }

  private restoreSimulation(isSceneRestart: boolean) {
    if (this.isLoadingSet) {
      return
    }

    this.transition = undefined
    this.elapsedTime = 0
    this.droppedSimulationTime = 0

    this.previousPhysicsPoses.clear()
    this.poseEntities.clear()
    this.physics.reset()
    this.mechanics.reset(isSceneRestart)
    this.simulationState.forEach(({ entity, translation, rotation, scale }) => {
      entity.translation.set(translation)
      entity.rotation.set(rotation)
      entity.scale.set(scale)
      entity.updateTransform()
      entity.animationMixer?.reset()
      Object.values(entity.components).forEach((component) => {
        if (!isBody(component)) {
          return
        }

        component.resetMotion()
        component.applyTransform(entity)

        if (isBiped(component)) {
          component.isGrounded = false
        }
      })
    })
    this.updateTransforms()
    this.updateComponents(this.collectEntities())
  }

  previewAnimations(entities: Entity[]): void {
    for (const entity of entities) {
      entity.animationMixer?.applyPose(entity, 0)

      for (const body of Object.values(entity.components).filter(isBody)) {
        body.resetMotion()
        body.applyTransform(entity)
      }
    }

    this.previousPhysicsPoses.clear()
    this.updateTransforms()
    this.updateComponents(this.collectEntities(), 0)
    this.mechanics.synchronizeAnimations(false)
  }

  stepSimulation(): void {
    this.validateSimulationSettings()

    this.elapsedTime = 0

    this.update(this.fixedTimeStep, true)

    this.elapsedTime = 0

    this.previousPhysicsPoses.clear()
  }

  update(deltaTime: number, isPhysicsEnabled: boolean = true) {
    if (!Number.isFinite(deltaTime) || deltaTime < 0) {
      throw new Error('Scene delta time must be finite and nonnegative')
    }

    if (this.isChangingSet) {
      this.advanceTransition(deltaTime)

      return
    }

    if (this.gravity.xyz.some((value) => !Number.isFinite(value))) {
      throw new Error('Gravity must be finite')
    }

    this.updateTransforms()

    const sceneEntities = this.collectEntities()

    if (isPhysicsEnabled !== this.wasPhysicsEnabled) {
      this.elapsedTime = 0
      this.wasPhysicsEnabled = isPhysicsEnabled

      this.previousPhysicsPoses.clear()

      for (const entity of sceneEntities) {
        if (entity.animationMixer) {
          for (const body of Object.values(entity.components).filter(isBody)) {
            body.resetMotion()
          }
        }
      }
    }

    if (!isPhysicsEnabled) {
      for (const entity of sceneEntities) {
        const mixer = entity.animationMixer

        if (mixer?.hasActiveAnimations) {
          mixer.applyPose(entity, deltaTime)
        }
      }

      this.updateTransforms()
    }

    this.validateSimulationSettings()
    this.poseEntities.clear()

    for (const entity of sceneEntities) {
      this.poseEntities.add(entity)
    }

    for (const entity of this.previousPhysicsPoses.keys()) {
      if (!this.poseEntities.has(entity)) {
        this.previousPhysicsPoses.delete(entity)
      }
    }

    if (isPhysicsEnabled) {
      this.elapsedTime += deltaTime

      if (this.synchronizationPolicy === 'drop') {
        const maximumElapsedTime = this.fixedTimeStep * this.maximumSubsteps

        this.droppedSimulationTime += Math.max(0, this.elapsedTime - maximumElapsedTime)
        this.elapsedTime = Math.min(this.elapsedTime, maximumElapsedTime)
      }
    }

    let fixedSteps = 0

    const bodies: Body[] = []
    const colliders = Object.values(this.colliders)

    for (const entity of sceneEntities) {
      const components = Object.values(entity.components)
      const requiresMotionReset = !isPhysicsEnabled && components.some(isTransformAnimation)

      for (const component of components) {
        if (!isBody(component)) {
          continue
        }

        if (requiresMotionReset) {
          component.resetMotion()
        }

        component.applyTransform(entity)
        bodies.push(component)
      }
    }

    this.physics.setObjects(bodies, colliders)

    while (isPhysicsEnabled && this.elapsedTime >= this.fixedTimeStep && fixedSteps++ < this.maximumSubsteps) {
      // Capture the old poses before any animation runs. Animation targets must
      // expose their velocities before prepare wakes sleeping contact islands.
      for (const entity of sceneEntities) {
        const previousPose = this.previousPhysicsPoses.get(entity)

        if (previousPose) {
          entity.translation.copyTo(previousPose.translation)
          entity.rotation.copyTo(previousPose.rotation)
        } else {
          this.previousPhysicsPoses.set(entity, {
            translation: entity.translation.clone(),
            rotation: entity.rotation.clone()
          })
        }

        const mixer = entity.animationMixer

        if (mixer?.hasActiveAnimations) {
          const entityBodies = Object.values(entity.components).filter(isBody)

          if (entityBodies.length) {
            const pose = mixer.advance(this.fixedTimeStep)

            for (const body of entityBodies) {
              body.setKinematicTarget(pose.translation, pose.rotation, this.fixedTimeStep)
            }
          } else {
            mixer.applyPose(entity, this.fixedTimeStep)
          }
        }
      }

      this.updateTransforms()
      this.mechanics.update(this.fixedTimeStep)
      this.onBeforePhysicsStep?.(this.fixedTimeStep)
      this.physics.prepare(bodies, colliders, this.gravity)
      this.applyGravity(bodies)
      this.applyDamping(bodies, this.fixedTimeStep)
      sceneEntities.forEach((entity) => {
        entity.updateTransform()
        entity.performFixedUpdate(this.fixedTimeStep)
      })
      this.physics.solve(bodies, colliders, this.fixedTimeStep)
      this.updateTransforms()

      this.elapsedTime -= this.fixedTimeStep

      if (this.transition) {
        this.mechanics.endDrag(true)
        this.advanceTransition(0)
        break
      }
    }

    this.updateTransforms()
    this.updateComponents(sceneEntities, deltaTime)
    this.mechanics.synchronizeAnimations(isPhysicsEnabled)
  }

  private applyGravity(bodies: Body[]) {
    const force = new Vector3()

    bodies.forEach((body) => {
      if (!body.isDynamic || body.isSleeping) {
        return
      }

      Vector3.scale(this.gravity, body.mass, force)
      body.force.add(force)
    })
  }

  private applyDamping(bodies: Body[], deltaTime: number) {
    const hasLinearDamping = this.linearDamping > 0
    const hasAngularDamping = this.angularDamping > 0

    if (!hasLinearDamping && !hasAngularDamping) {
      return
    }

    const linearDampingFactor = hasLinearDamping ? exp(-this.linearDamping * deltaTime) : 1
    const angularDampingFactor = hasAngularDamping ? exp(-this.angularDamping * deltaTime) : 1

    bodies.forEach((body) => {
      if (!body.isDynamic || body.isSleeping) {
        return
      }

      if (hasLinearDamping) {
        body.linearVelocity.scale(linearDampingFactor)
      }

      if (hasAngularDamping) {
        body.angularVelocity.scale(angularDampingFactor)
      }
    })
  }
}

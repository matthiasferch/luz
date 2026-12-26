import type { SequenceCondition, SequenceStep, SignalReference } from '@luz/formats'

export class Sequence {
  private readonly steps: Map<string, SequenceStep>

  private current: SequenceStep
  private pending?: SequenceStep

  constructor(private readonly settings: SequenceCondition) {
    this.steps = new Map(settings.steps.map((step) => [step.name, step]))
    this.current = this.steps.get(settings.initialStep)!
  }

  reset(): void {
    this.current = this.steps.get(this.settings.initialStep)!
    this.pending = undefined
  }

  read(output: SignalReference['output']): boolean {
    if (output === 'completed') {
      return this.current.transitions.length === 0
    }

    if (output === 'active') {
      return this.current.name !== this.settings.initialStep && this.current.transitions.length > 0
    }

    return output === 'step:' + this.current.name
  }

  publish(): void {
    if (this.pending) {
      this.current = this.pending
      this.pending = undefined
    }
  }

  schedule(read: (source: SignalReference) => boolean): void {
    const next = this.current.transitions.find((transition) => read(transition.source))

    if (next) {
      this.pending = this.steps.get(next.target)
    }
  }
}

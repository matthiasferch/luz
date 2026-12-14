import { readDefinition } from '@luz/serialization'

export const validateGuidance = (value: unknown, signals: unknown): void => {
  if (value === undefined) {
    return
  }

  const guidance = readDefinition(value, 'Scene guidance')
  const outputs = signals === undefined ? {} : readDefinition(signals, 'Scene signals')
  const validateText = (record: Record<string, unknown>, key: string, isRequired = false): void => {
    if (record[key] === undefined && !isRequired) {
      return
    }

    if (typeof record[key] !== 'string' || !(record[key] as string).trim()) {
      throw new Error(`Scene guidance ${key} must be a nonempty string`)
    }
  }

  const validateSignal = (record: Record<string, unknown>, key: string, isRequired = false): void => {
    validateText(record, key, isRequired)

    if (record[key] !== undefined && !Object.prototype.hasOwnProperty.call(outputs, record[key] as string)) {
      throw new Error(`Scene guidance references unknown signal '${String(record[key])}'`)
    }
  }

  for (const key of ['title', 'objective', 'instructions', 'completionText']) {
    validateText(guidance, key)
  }

  validateSignal(guidance, 'completionSignal')

  for (const key of ['hints', 'statuses']) {
    const entries = guidance[key]

    if (entries === undefined) {
      continue
    }

    if (!Array.isArray(entries)) {
      throw new Error(`Scene guidance ${key} must be an array`)
    }

    for (const entry of entries) {
      const item = readDefinition(entry, `Scene guidance ${key}`)

      validateSignal(item, 'signal', key === 'statuses')

      if (key === 'statuses') {
        validateText(item, 'activeText', true)
        validateText(item, 'inactiveText', true)
      } else {
        validateText(item, 'text', true)

        if (
          item.isSignalActive !== undefined &&
          (typeof item.isSignalActive !== 'boolean' || item.signal === undefined)
        ) {
          throw new Error('Scene guidance isSignalActive requires a signal and a boolean value')
        }
      }
    }
  }
}

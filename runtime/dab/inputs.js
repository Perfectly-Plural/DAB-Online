'use strict'

function configuredInputs(definition, options = {}) {
  if (!definition) return []
  try {
    const inputs = typeof definition.inputs === 'function'
      ? definition.inputs({ options })
      : definition.inputs
    return Array.isArray(inputs) ? inputs : []
  } catch {
    return []
  }
}

function isMultiInput(definition, id, options = {}) {
  return Boolean(configuredInputs(definition, options).find(input => input?.id === id)?.multiInput)
}

module.exports = { configuredInputs, isMultiInput }

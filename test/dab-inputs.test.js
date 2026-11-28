'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { isMultiInput } = require('../runtime/dab/inputs');

test('recognizes static DAB multi-input definitions', () => {
  const definition = {
    inputs: [
      { id: 'action', types: ['action'] },
      { id: 'embed', types: ['object'], multiInput: true }
    ]
  };

  assert.equal(isMultiInput(definition, 'embed'), true);
  assert.equal(isMultiInput(definition, 'action'), false);
  assert.equal(isMultiInput(definition, 'missing'), false);
});

test('recognizes dynamic DAB multi-input definitions using current options', () => {
  const definition = {
    inputs({ options }) {
      return [{ id: options.inputName, multiInput: options.multiple }];
    }
  };

  assert.equal(isMultiInput(definition, 'files', { inputName: 'files', multiple: true }), true);
  assert.equal(isMultiInput(definition, 'files', { inputName: 'files', multiple: false }), false);
});

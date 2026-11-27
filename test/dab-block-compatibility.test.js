'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadDefinitions } = require('../runtime/app');
const { normalizeDefinition } = require('../runtime/legacy');

const root = path.resolve(__dirname, '..');

test('classic DAB scalar types metadata is normalized as a one-item type list', () => {
  const definition = normalizeDefinition({
    name: 'Scalar Types',
    inputs: [{ id: 'action', types: 'ACTION' }],
    options: [
      { id: 'text', name: 'Text', types: 'TEXT' },
      { id: 'amount', name: 'Amount', types: 'NUMBER' }
    ],
    outputs: [{ id: 'value', types: 'TEXT' }],
    code() {}
  }, 'Scalar Types.js');

  assert.equal(definition.type, 'scalar_types');
  assert.equal(definition.inputPorts[0].kind, 'action');
  assert.deepEqual(definition.outputPorts[0].types, ['text']);
  assert.equal(definition.fields.find(field => field.key === 'text').type, 'text');
  assert.equal(definition.fields.find(field => field.key === 'amount').type, 'number');
});

test('dynamic DAB metadata, grouped selects, checkboxes, and multi-inputs are normalized', () => {
  const definition = normalizeDefinition({
    name: 'Dynamic',
    inputs: () => [{ id: 'values', types: ['text'], multiInput: true }],
    options: () => [
      { id: 'mode', type: 'SELECT', options: [{ type: 'GROUP', name: 'Modes', options: [{ id: 'one' }, { id: 'two' }] }] },
      { id: 'enabled', type: 'CHECKBOX', defaultValue: true }
    ],
    outputs: () => [{ id: 'action', types: ['action'], multiOutput: true }],
    code() {}
  }, 'dynamic.js');

  assert.deepEqual(definition.fields.find(field => field.key === 'mode').choices, ['one', 'two']);
  assert.equal(definition.fields.find(field => field.key === 'enabled').type, 'checkbox');
  assert.equal(definition.fields.find(field => field.key === 'enabled').default, true);
  assert.equal(definition.inputPorts[0].allowsMultipleConnections, true);
  assert.equal(definition.outputPorts[0].allowsMultipleConnections, true);
});

test('definition loading includes every classic DAB shape and excludes Phidias blocks', () => {
  const definitions = loadDefinitions(path.join(root, 'blocks'));

  assert.ok(definitions.size >= 500);
  assert.ok(definitions.has('modal_create_x1_wip_1'));
  assert.ok(definitions.has('surreal_connect'));
  assert.ok(definitions.has('auto-console-log'));
  assert.ok(definitions.has('get_modal_argument_2'));
  assert.ok(definitions.has('char_count'));
  assert.ok(definitions.has('check_if_user_banned'));
  assert.ok(!definitions.has('api_call'));
  for (const definition of definitions.values()) {
    assert.equal(definition.legacy, true);
    assert.equal(typeof definition.source.code, 'function');
    assert.ok(fs.existsSync(definition.sourceFile));
  }
});

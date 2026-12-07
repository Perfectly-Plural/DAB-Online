'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { Store } = require('../lib/store');
const { normalizeDefinition, executeLegacy } = require('../runtime/legacy');

test('legacy undefined select choices keep their label and return undefined', async () => {
  const definition = normalizeDefinition({
    name: 'Undefined option',
    inputs: [],
    options: [{ id: 'silent', type: 'SELECT', options: { undefined: 'False', true: 'True' } }],
    outputs: [{ id: 'value', types: ['undefined', 'text'] }],
    code(cache) {
      this.StoreOutputValue(this.GetOptionValue('silent', cache), 'value');
    }
  }, 'undefined_option.js');
  const field = definition.fields[0];

  assert.deepEqual(field.choices, [
    { value: 'undefined', label: 'False', unset: true },
    { value: 'true', label: 'True' }
  ]);
  assert.equal(field.default, undefined);

  const stored = await executeLegacy(definition, {
    render: value => value,
    values: new Map(),
    vars: {},
    shared: {},
    blockIDs: new Set()
  }, { id: 'option', options: {} }, {}, async () => {});
  assert.equal(Object.hasOwn(stored, 'value'), true);
  assert.equal(stored.value, undefined);
});

test('database SQL file fields survive a complete project save', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'dab-project-options-'));
  const repository = `${directory}-repo`;
  const store = new Store(directory, repository);

  try {
    await store.init();
    const project = await store.create('Project options test');
    const databaseOptions = {
      host: 'config/database/host.txt',
      port: 'config/database/port.txt',
      user: 'config/database/user.txt',
      password: 'config/database/password.txt',
      database: 'config/database/name.txt'
    };
    project.workspaces[0].blocks.push({
      id: 'database-files',
      numberId: 4,
      type: 'database_sql_file_option',
      x: 100,
      y: 560,
      width: 500,
      options: { ...databaseOptions }
    }, {
      id: 'send-message',
      numberId: 5,
      type: 'better_send_message',
      x: 650,
      y: 560,
      width: 500,
      options: { type: 'send', silent: 'undefined', text: '' }
    }, {
      id: 'embed-field-string-position',
      numberId: 6,
      type: 'better_add_message_embed_field',
      x: 100,
      y: 800,
      width: 500,
      options: { custom_position: ' 2 ' }
    }, {
      id: 'embed-field-empty-position',
      numberId: 7,
      type: 'better_add_message_embed_field',
      x: 650,
      y: 800,
      width: 500,
      options: { custom_position: null }
    });

    const saved = await store.save(project.id, project);
    const databaseBlock = saved.workspaces[0].blocks.find(block => block.id === 'database-files');
    const messageBlock = saved.workspaces[0].blocks.find(block => block.id === 'send-message');
    const stringPositionBlock = saved.workspaces[0].blocks.find(block => block.id === 'embed-field-string-position');
    const emptyPositionBlock = saved.workspaces[0].blocks.find(block => block.id === 'embed-field-empty-position');

    assert.deepEqual(databaseBlock.options, databaseOptions);
    assert.equal(Object.hasOwn(messageBlock.options, 'silent'), false);
    assert.equal(stringPositionBlock.options.custom_position, 2);
    assert.equal(emptyPositionBlock.options.custom_position, 0);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
    await fs.rm(repository, { recursive: true, force: true });
  }
});

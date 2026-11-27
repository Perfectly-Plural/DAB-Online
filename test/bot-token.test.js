'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { Store } = require('../lib/store');
const { entries } = require('../lib/zip');

test('stores bot tokens without a trailing line ending', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'dab-token-'));
  const repository = `${directory}-repo`;
  const store = new Store(directory, repository);

  try {
    await store.init();
    const project = await store.create('Token test');
    await store.saveBotToken(project.id, 'example-token\r\n');

    assert.equal(await fs.readFile(store.botTokenFile(project.id), 'utf8'), 'example-token');
    assert.equal(await store.botToken(project.id), 'example-token');

    const exportedNames = new Set(entries(await store.export(project.id)).map(([name]) => name));
    assert.equal(exportedNames.has('config/log.txt'), false);
    assert.equal(exportedNames.has('config/server.txt'), false);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
    await fs.rm(repository, { recursive: true, force: true });
  }
});

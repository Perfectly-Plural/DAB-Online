'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { Store } = require('../lib/store');
const { entries } = require('../lib/zip');

test('stores and injects separate RC and Prod bot tokens', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'dab-token-'));
  const repository = `${directory}-repo`;
  const store = new Store(directory, repository);

  try {
    await store.init();
    const project = await store.create('Token test');
    await store.saveBotToken(project.id, 'RC', 'rc-token\r\n');
    await store.saveBotToken(project.id, 'Prod', 'prod-token\n');

    assert.equal(await fs.readFile(store.botTokenFile(project.id, 'RC'), 'utf8'), 'rc-token');
    assert.equal(await fs.readFile(store.botTokenFile(project.id, 'Prod'), 'utf8'), 'prod-token');
    assert.equal(await store.botToken(project.id, 'RC'), 'rc-token');
    assert.equal(await store.botToken(project.id, 'Prod'), 'prod-token');
    assert.deepEqual(await store.botTokenStatus(project.id), {
      RC: { configured: true },
      Prod: { configured: true }
    });

    const exportedNames = new Set(entries(await store.export(project.id)).map(([name]) => name));
    assert.equal(exportedNames.has('data/token.txt'), false);
    assert.equal(exportedNames.has('config/log.txt'), false);
    assert.equal(exportedNames.has('config/server.txt'), false);

    const saved = await store.save(project.id, project);
    const [rcVersion] = await store.versions(project.id);
    const rcPath = new URL(rcVersion.rcUrl, 'https://builder.invalid').pathname.split('/').filter(Boolean);
    const publicRC = new Map(entries(await store.repositoryFile(rcPath[1], rcPath[2], false)));
    const authorizedRC = new Map(entries(await store.repositoryFile(rcPath[1], rcPath[2], true)));
    assert.equal(publicRC.has('data/token.txt'), false);
    assert.equal(authorizedRC.get('data/token.txt').toString('utf8'), 'rc-token');

    await store.promote(project.id, saved.revision);
    const [prodVersion] = await store.versions(project.id);
    const prodPath = new URL(prodVersion.prodUrl, 'https://builder.invalid').pathname.split('/').filter(Boolean);
    const authorizedProdArchive = await store.repositoryFile(prodPath[1], prodPath[2], true);
    const authorizedProd = new Map(entries(authorizedProdArchive));
    assert.equal(authorizedProd.get('data/token.txt').toString('utf8'), 'prod-token');

    const importedProd = await store.importArchive(authorizedProdArchive, { name: 'Imported Prod token' });
    assert.deepEqual(await store.botTokenStatus(importedProd.id), {
      RC: { configured: false },
      Prod: { configured: true }
    });
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
    await fs.rm(repository, { recursive: true, force: true });
  }
});

test('migrates a legacy bot token to both release channels', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'dab-token-migration-'));
  const repository = `${directory}-repo`;

  try {
    const initialStore = new Store(directory, repository);
    await initialStore.init();
    const project = await initialStore.create('Legacy token test');
    await Promise.all(['RC', 'Prod'].map(channel => fs.rm(initialStore.botTokenFile(project.id, channel))));
    await fs.writeFile(path.join(initialStore.location(project.id), 'bot-token.txt'), 'legacy-token\n');

    const migratedStore = new Store(directory, repository);
    await migratedStore.init();
    assert.equal(await migratedStore.botToken(project.id, 'RC'), 'legacy-token');
    assert.equal(await migratedStore.botToken(project.id, 'Prod'), 'legacy-token');
    await assert.rejects(fs.access(path.join(migratedStore.location(project.id), 'bot-token.txt')), error => error.code === 'ENOENT');
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
    await fs.rm(repository, { recursive: true, force: true });
  }
});

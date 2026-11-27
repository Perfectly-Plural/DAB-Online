'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createServer } = require('../server');
const { createLogger } = require('../lib/logger');
const { entries } = require('../lib/zip');

async function fixture(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'dab-builder-'));
  const logger = createLogger({ level: 0, directory: path.join(directory, 'logs') });
  const app = await createServer({ directory: path.join(directory, 'projects'), repositoryDirectory: path.join(directory, 'repo'), authDatabase: path.join(directory, 'auth.sqlite'), secureCookies: false, logger });
  await app.auth.createUser('tester', 'a-test-password-12345');
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await new Promise(resolve => { app.server.close(resolve); app.server.closeAllConnections(); }); await fs.rm(directory, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const raw = (route, options = {}) => fetch(base + route, options);
  const login = await raw('/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'tester', password: 'a-test-password-12345' }) });
  const session = await login.json();
  const headers = { cookie: login.headers.get('set-cookie').split(';')[0], 'x-csrf-token': session.csrfToken, 'content-type': 'application/json' };
  const api = (route, method = 'GET', body) => raw(route, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { ...app, base, raw, api, headers, directory };
}
const zipFiles = archive => new Map(entries(archive));

async function createAndPublish(api, name = 'DAB Test Bot') {
  const created = await (await api('/api/projects', 'POST', { name })).json();
  const savedResponse = await api(`/api/projects/${created.id}`, 'PUT', created);
  assert.equal(savedResponse.status, 200);
  return await savedResponse.json();
}

test('builder creates DAB projects and exports the legacy bot runtime without a token', async t => {
  const { api } = await fixture(t);
  const created = await (await api('/api/projects', 'POST', { name: 'My Discord Bot' })).json();
  assert.deepEqual(created.workspaces[0].blocks.map(block => block.type), ['bot_initialization_event', 'text', 'console_log']);
  const definitions = await (await api(`/api/projects/${created.id}/blocks`)).json();
  assert.ok(definitions.some(block => block.type === 'bot_initialization_event'));
  assert.equal(definitions.some(block => block.type === 'http'), false);

  const response = await api(`/api/projects/${created.id}/export`);
  assert.equal(response.status, 200);
  const files = zipFiles(Buffer.from(await response.arrayBuffer()));
  for (const name of ['bot.js', 'sharding.js', 'logger.js', 'token.js', 'package.json', 'package-lock.json', 'data/data.json', 'data/config.json', 'data/workspaces.json', 'data/INTENTS.txt', 'config/server.txt', 'config/log.txt', 'dab-build.json']) assert.ok(files.has(name), name);
  assert.equal(files.has('data/token.txt'), false);
  assert.equal(files.has('app.js'), false);
  const packageJSON = JSON.parse(files.get('package.json'));
  assert.equal(packageJSON.main, 'bot.js');
  assert.equal(packageJSON.scripts.start, 'node bot.js');
  assert.ok(packageJSON.dependencies['discord.js']);
  const groups = JSON.parse(files.get('data/workspaces.json'));
  assert.equal(groups[0].workspaces[0].blocks[0].name, 'bot_initialization_event');
  assert.equal(groups[0].workspaces[0].blocks[0].outputs.action, created.workspaces[0].connections[0].id);
});

test('bot token API is write-only and direct exports remain tokenless', async t => {
  const { api } = await fixture(t);
  const created = await (await api('/api/projects', 'POST', { name: 'Secret Bot' })).json();
  assert.deepEqual(await (await api(`/api/projects/${created.id}/bot-token`)).json(), { configured: false });
  assert.deepEqual(await (await api(`/api/projects/${created.id}/bot-token`, 'PUT', { token: 'abc.def.ghi' })).json(), { configured: true });
  const status = await (await api(`/api/projects/${created.id}/bot-token`)).json();
  assert.deepEqual(status, { configured: true });
  assert.equal(JSON.stringify(status).includes('abc.def.ghi'), false);
  const direct = zipFiles(Buffer.from(await (await api(`/api/projects/${created.id}/export`)).arrayBuffer()));
  assert.equal(direct.has('data/token.txt'), false);
  assert.equal((await api(`/api/projects/${created.id}/bot-token`, 'PUT', { token: 'contains whitespace' })).status, 400);
});

test('saved DAB revisions publish to RC, promote to Prod, and import again', async t => {
  const { api, raw, base, headers } = await fixture(t);
  const saved = await createAndPublish(api, 'Round Trip Bot');
  let versions = await (await api(`/api/projects/${saved.id}/versions`)).json();
  assert.equal(versions.length, 1);
  assert.deepEqual(versions[0].channels, ['RC']);
  let archive = zipFiles(Buffer.from(await (await raw(versions[0].rcUrl)).arrayBuffer()));
  assert.equal(JSON.parse(archive.get('dab-build.json'))['release-channel'], 'RC');
  assert.equal(archive.has('data/token.txt'), false);

  assert.equal((await api(`/api/projects/${saved.id}/versions/${saved.revision}/promote`, 'POST', {})).status, 200);
  versions = await (await api(`/api/projects/${saved.id}/versions`)).json();
  archive = zipFiles(Buffer.from(await (await raw(versions[0].prodUrl)).arrayBuffer()));
  assert.equal(JSON.parse(archive.get('dab-build.json'))['release-channel'], 'Prod');

  const direct = await api(`/api/projects/${saved.id}/export`);
  const imported = await fetch(`${base}/api/projects/import`, { method: 'POST', headers: { cookie: headers.cookie, 'x-csrf-token': headers['x-csrf-token'], 'content-type': 'application/zip' }, body: Buffer.from(await direct.arrayBuffer()) });
  assert.equal(imported.status, 201);
  const importedProject = await imported.json();
  assert.equal(importedProject.name, saved.name);
  assert.deepEqual(importedProject.workspaces[0].blocks.map(block => block.type), saved.workspaces[0].blocks.map(block => block.type));
});

test('editor exposes token settings and no Phidias deployment profile fields', async t => {
  const { api } = await fixture(t);
  const html = await (await api('/')).text();
  assert.match(html, /id="bot-token-form"/);
  assert.match(html, /data\/token\.txt/);
  assert.doesNotMatch(html, /data-deployment-channel/);
  assert.doesNotMatch(html, /Credential broker URL/);
  assert.doesNotMatch(html, /Application database credential set/);
});

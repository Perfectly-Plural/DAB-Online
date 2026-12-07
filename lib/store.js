'use strict';
const fs = require('node:fs/promises');
const { constants: fsConstants } = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { validate, ensureNumberIds, normalizeFieldValue } = require('../runtime/validate');
const { loadDefinitions } = require('../runtime/app');
const { zip, entries: zipEntries, replaceFile } = require('./zip');
const { decodePNGDataURL, pngToICO, validatePNG } = require('./app-icon');
const { importLegacyProject, runtimeEntries } = require('./dab-export');
const root = path.resolve(__dirname, '..');
const idPattern = /^[a-f0-9-]{36}$/;
const templateNamePattern = /^[a-zA-Z0-9][a-zA-Z0-9 _.-]{0,95}\.(?:html|css)$/i;
const defaultTemplateDirectory = path.join(root, 'defaults', 'templates');
const requiredTemplateNames = new Set(['login.html', 'register.html', 'change-password.html', 'login.css']);
const isProjectDocument = value => Boolean(value && !Array.isArray(value) && value.version === 1 && Array.isArray(value.workspaces));
const error = (message, status) => Object.assign(new Error(message), { status });
const releaseChannels = new Set(['RC', 'Prod']);
const releaseChannel = value => {
  if (!releaseChannels.has(value)) throw error('Release channel must be RC or Prod', 400);
  return value;
};
const json = value => JSON.stringify(value, null, 2) + '\n';
const safeName = name => String(name || 'application').normalize('NFKD').replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^[._-]+|[._-]+$/g, '').slice(0, 80) || 'application';
const atomicWrite = async (file, contents) => {
  const temp = `${file}.${randomUUID()}.tmp`;
  try { await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(temp, contents); await fs.rename(temp, file); }
  finally { await fs.rm(temp, { force: true }); }
};
const ensureDefaultTemplates = async directory => {
  await fs.mkdir(directory, { recursive: true });
  for (const name of requiredTemplateNames) {
    try { await fs.copyFile(path.join(defaultTemplateDirectory, name), path.join(directory, name), fsConstants.COPYFILE_EXCL); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
};
const writeDabBlocks = async (directory, definitions) => {
  await fs.mkdir(directory, { recursive: true });
  for (const [type, definition] of definitions) {
    if (!definition.legacy || !definition.sourceFile) continue;
    await fs.copyFile(definition.sourceFile, path.join(directory, `${type}.js`));
  }
};
const writeMissingDabBlocks = async (directory, shapes, definitions) => {
  if (!Array.isArray(shapes)) return;
  const actionPort = id => id === 'action' || /^action[_-]/i.test(id);
  for (const shape of shapes) {
    if (!shape || definitions.has(shape.type) || !/^[a-z0-9_-]{1,120}$/.test(shape.type)) continue;
    const port = id => ({ id, name: id, types: actionPort(id) ? ['action'] : ['unspecified'] });
    const metadata = {
      name: `Missing block: ${String(shape.name || shape.type)}`,
      description: 'The original block file was not included with this imported DAB project.',
      category: 'Missing Blocks',
      inputs: Array.isArray(shape.inputs) ? shape.inputs.map(port) : [],
      options: [],
      outputs: Array.isArray(shape.outputs) ? shape.outputs.map(port) : []
    };
    const source = `'use strict';\n\nconst definition = ${JSON.stringify(metadata, null, 2)};\ndefinition.code = function () {};\nmodule.exports = definition;\n`;
    await atomicWrite(path.join(directory, `${shape.type}.js`), source);
  }
};
class Store {
  constructor(directory, repositoryDirectory = path.join(path.dirname(path.resolve(directory)), 'repo'), { databaseCredential = null, authDatabase = null, applicationKey = null } = {}) {
    this.directory = path.resolve(directory); this.repositoryDirectory = path.resolve(repositoryDirectory); this.locks = new Map();
    this.databaseCredential = databaseCredential; this.authDatabase = authDatabase ? path.resolve(authDatabase) : null; this.applicationKey = applicationKey;
  }
  location(id) { if (!idPattern.test(id)) throw error('Invalid project ID', 400); return path.join(this.directory, id); }
  async init() {
    await Promise.all([fs.mkdir(this.directory, { recursive: true }), fs.mkdir(this.repositoryDirectory, { recursive: true })]);
    const looseWorkspaceFile = path.join(this.directory, 'workspaces.json');
    try {
      const looseDocument = JSON.parse(await fs.readFile(looseWorkspaceFile, 'utf8'));
      await this.importWorkspaceDocument(looseDocument);
      await fs.rm(looseWorkspaceFile, { force: true });
    } catch (failure) {
      if (failure.code !== 'ENOENT') throw failure;
    }
    for (const entry of await fs.readdir(this.directory, { withFileTypes: true })) {
      if (!entry.isDirectory() || !idPattern.test(entry.name)) continue;
      const filename = path.join(this.location(entry.name), 'workspaces.json');
      let project;
      let migrated = false;
      try { project = JSON.parse(await fs.readFile(filename, 'utf8')); }
      catch (error) { if (error.code === 'ENOENT') continue; throw error; }
      if (!isProjectDocument(project)) {
        const legacy = importLegacyProject(project);
        await writeMissingDabBlocks(path.join(this.location(entry.name), 'blocks'), legacy.legacyBlockShapes, this.definitions(entry.name));
        project = {
          version: 1,
          id: entry.name,
          name: 'Imported Discord bot',
          appConfig: null,
          workspaceCategories: legacy.workspaceCategories,
          revision: 1,
          updatedAt: new Date().toISOString(),
          workspaces: legacy.workspaces
        };
        migrated = true;
      }
      const before = JSON.stringify(project);
      this.sanitize(project, entry.name);
      if (migrated) validate(project, this.definitions(entry.name));
      if (migrated || JSON.stringify(project) !== before) await atomicWrite(filename, json(project));
      await ensureDefaultTemplates(this.templateDirectory(entry.name));
      await this.migrateBotTokens(entry.name);
    }
  }
  async repositoryFile(folder, filename, includeBotToken = false) {
    if (!/^[a-zA-Z0-9._-]{1,100}$/.test(folder) || !/^[a-zA-Z0-9._-]{1,120}\.zip$/.test(filename)) throw error('Repository file not found', 404);
    try {
      const file = path.join(this.repositoryDirectory, folder, filename), details = await fs.lstat(file);
      if (!details.isFile()) throw error('Repository file not found', 404);
      const archive = await fs.readFile(file);
      if (!includeBotToken) return archive;
      const buildEntry = zipEntries(archive).find(([name]) => name === 'dab-build.json');
      if (!buildEntry) throw error('Repository archive has no DAB build metadata', 500);
      const metadata = JSON.parse(buildEntry[1].toString('utf8'));
      const projectId = metadata['project-id'];
      const channel = metadata['release-channel'];
      if (typeof projectId !== 'string' || !idPattern.test(projectId)) throw error('Repository archive has an invalid project ID', 500);
      if (!releaseChannels.has(channel)) throw error('Repository archive has an invalid release channel', 500);
      return replaceFile(archive, 'data/token.txt', await this.botToken(projectId, channel));
    }
    catch (err) { if (err.code === 'ENOENT') throw error('Repository file not found', 404); throw err; }
  }
  async repositoryEntries(folder = null) {
    if (folder !== null && !/^[a-zA-Z0-9._-]{1,100}$/.test(folder)) throw error('Repository folder not found', 404);
    const directory = folder === null ? this.repositoryDirectory : path.join(this.repositoryDirectory, folder);
    try {
      const entries = await fs.readdir(directory, { withFileTypes: true });
      if (folder === null) return entries.filter(entry => entry.isDirectory() && /^[a-zA-Z0-9._-]{1,100}$/.test(entry.name)).map(entry => ({ name: entry.name, directory: true }));
      const files = entries.filter(entry => entry.isFile() && /^[a-zA-Z0-9._-]{1,120}\.zip$/.test(entry.name));
      return await Promise.all(files.map(async entry => {
        const details = await fs.stat(path.join(directory, entry.name));
        return { name: entry.name, directory: false, size: details.size, modifiedAt: details.mtime.toISOString() };
      }));
    } catch (err) { if (err.code === 'ENOENT' || err.code === 'ENOTDIR') throw error('Repository folder not found', 404); throw err; }
  }
  async list() {
    const result = [];
    for (const entry of await fs.readdir(this.directory, { withFileTypes: true })) {
      if (!entry.isDirectory() || !idPattern.test(entry.name)) continue;
      const project = await this.get(entry.name);
      result.push({ id: entry.name, name: project.name, revision: project.revision, updatedAt: project.updatedAt });
    }
    return result.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }
  async databaseCredentialUsage(_credentialId) { return []; }
  async get(id) {
    try { return this.sanitize(JSON.parse(await fs.readFile(path.join(this.location(id), 'workspaces.json'), 'utf8')), id); }
    catch (err) { if (err.code === 'ENOENT') throw error('Project not found', 404); throw err; }
  }
  definitions(id) {
    const definitions = loadDefinitions(path.join(root, 'blocks'));
    const local = loadDefinitions(path.join(this.location(id), 'blocks'));
    // DAB exports run the original Discord block contract. Phidias-only web
    // blocks use a different runtime and are deliberately hidden here.
    for (const [type, definition] of local) if (!definitions.has(type)) definitions.set(type, definition);
    return new Map([...definitions].filter(([, definition]) => definition.legacy));
  }
  async clearBlockCache(id) {
    await this.get(id);
    const directories = [path.join(root, 'blocks'), path.join(this.location(id), 'blocks')].map(directory => path.resolve(directory));
    let cleared = 0;
    for (const filename of Object.keys(require.cache)) {
      const resolved = path.resolve(filename);
      if (!directories.some(directory => resolved === directory || resolved.startsWith(directory + path.sep))) continue;
      delete require.cache[filename]; cleared++;
    }
    return { cleared, definitions: this.definitions(id) };
  }
  sanitize(project, id) {
    project.appConfig = null;
    if (project.workspaceCategories === undefined) project.workspaceCategories = [];
    ensureNumberIds(project);
    const definitions = this.definitions(id);
    for (const workspace of project.workspaces || []) for (const block of workspace.blocks || []) {
      const definition = definitions.get(block.type);
      if (!definition || !block.options || typeof block.options !== 'object') continue;
      const declared = new Set(definition.fields.map(field => field.key));
      for (const field of definition.fields) {
        const unsetChoice = field.choices?.find(choice => choice && typeof choice === 'object' && choice.unset);
        if (unsetChoice && block.options[field.key] === unsetChoice.value) delete block.options[field.key];
        if (!Object.hasOwn(block.options, field.key) && field.default !== undefined) {
          block.options[field.key] = block.type === 'respond' && field.key === 'format' ? 'Auto' : structuredClone(field.default);
        }
        if (Object.hasOwn(block.options, field.key)) {
          block.options[field.key] = normalizeFieldValue(field, block.options[field.key]);
        }
      }
      for (const input of definition.inputPorts.filter(port => port.kind === 'value')) {
        if (!declared.has(input.id)) delete block.options[input.id];
      }
    }
    return project;
  }
  async create(name) {
    if (typeof name !== 'string' || !name.trim() || name.length > 100) throw error('Use a project name of 1–100 characters', 400);
    const id = randomUUID(), staging = path.join(this.directory, `.creating-${id}`);
    await fs.mkdir(staging);
    try {
      await writeDabBlocks(path.join(staging, 'blocks'), loadDefinitions(path.join(root, 'blocks')));
      await ensureDefaultTemplates(path.join(staging, 'html'));
      const metadata = JSON.parse(await fs.readFile(path.join(root, 'runtime', 'dab', 'package.json'), 'utf8'));
      metadata.name = `discord-app-builder-${id}`;
      metadata.engines = { node: '>=22.13.0' };
      await fs.writeFile(path.join(staging, 'package.json'), json(metadata));
      await fs.copyFile(path.join(root, 'runtime', 'dab', 'package-lock.json'), path.join(staging, 'package-lock.json'));
      await fs.writeFile(path.join(staging, 'README.md'), '# Discord bot built with Discord App Builder\n\nRun `npm ci`, put the bot token in `data/token.txt`, and run `npm start`.\n');
      await Promise.all(['RC', 'Prod'].map(channel => fs.writeFile(path.join(staging, `bot-token-${channel.toLowerCase()}.txt`), '', { mode: 0o600 })));
      const project = { version: 1, id, name: name.trim(), appConfig: null, workspaceCategories: [], revision: 1, updatedAt: new Date().toISOString(), workspaces: [{ id: randomUUID(), numberId: 1, name: 'Main workspace', active: true, forceLog: false, logAllRunsToBlock: false, blocks: [
        { id: 'ready', numberId: 1, type: 'bot_initialization_event', x: 100, y: 120, options: {} },
        { id: 'message', numberId: 2, type: 'text', x: 100, y: 360, options: { text: 'Discord bot is ready' } },
        { id: 'log', numberId: 3, type: 'console_log', x: 480, y: 160, options: { level: 'info', value: '' } }
      ], connections: [
        { id: randomUUID(), from: 'ready', output: 'action', to: 'log', input: 'action' },
        { id: randomUUID(), from: 'message', output: 'text', to: 'log', input: 'value' }
      ] }] };
      await fs.writeFile(path.join(staging, 'workspaces.json'), json(project));
      await fs.writeFile(path.join(staging, 'deployment-configs.json'), json({ RC: null, Prod: null }));
      await fs.rename(staging, this.location(id));
      return project;
    } catch (err) { await fs.rm(staging, { recursive: true, force: true }); throw err; }
  }
  async importWorkspaceDocument(document, { name = null } = {}) {
    const source = isProjectDocument(document) ? document : importLegacyProject(document);
    const projectName = String(name || source.name || 'Imported Discord bot').trim();
    const created = await this.create(projectName);
    try {
      await writeMissingDabBlocks(
        path.join(this.location(created.id), 'blocks'),
        source.legacyBlockShapes,
        this.definitions(created.id)
      );
      const imported = {
        version: 1,
        id: created.id,
        name: projectName,
        appConfig: null,
        workspaceCategories: Array.isArray(source.workspaceCategories) ? source.workspaceCategories : [],
        revision: 1,
        updatedAt: new Date().toISOString(),
        workspaces: source.workspaces
      };
      if (!Array.isArray(imported.workspaces) || !imported.workspaces.length) throw error('The imported application has no workspaces', 400);
      this.sanitize(imported, created.id);
      validate(imported, this.definitions(created.id));
      await atomicWrite(path.join(this.location(created.id), 'workspaces.json'), json(imported));
      return imported;
    } catch (failure) {
      await fs.rm(this.location(created.id), { recursive: true, force: true });
      throw failure;
    }
  }
  async importArchive(archive, { name = null } = {}) {
    if (!Buffer.isBuffer(archive) || !archive.length) throw error('Choose a non-empty ZIP archive', 400);
    let entries;
    try { entries = zipEntries(archive, { maxFiles: 2000, maxEntrySize: 25 * 1024 * 1024, maxTotalSize: 100 * 1024 * 1024 }); }
    catch (failure) { throw error(`Could not read ZIP archive: ${failure.message}`, 400); }
    const clean = new Map();
    for (const [rawName, contents] of entries) {
      const entryName = String(rawName).replaceAll('\\', '/');
      if (!entryName || entryName.includes('\0') || entryName.startsWith('/') || /^[a-zA-Z]:/.test(entryName) || entryName.split('/').includes('..')) throw error('ZIP archive contains an unsafe path', 400);
      if (entryName.endsWith('/')) continue;
      if (clean.has(entryName)) throw error(`ZIP archive contains duplicate file ${entryName}`, 400);
      clean.set(entryName, contents);
    }
    if (!clean.has('workspaces.json')) {
      const legacyCandidates = [...clean.keys()].filter(value => value.endsWith('data/workspaces.json'));
      if (legacyCandidates.length === 1) {
        const legacyWorkspace = legacyCandidates[0];
        const legacyPrefix = legacyWorkspace.slice(0, -'data/workspaces.json'.length);
        let legacy;
        try { legacy = importLegacyProject(JSON.parse(clean.get(legacyWorkspace).toString('utf8'))); }
        catch (failure) { throw error(`Invalid DAB data/workspaces.json: ${failure.message}`, 400); }
        let applicationName = 'Imported Discord bot';
        try { applicationName = JSON.parse(clean.get(`${legacyPrefix}data/config.json`)?.toString('utf8') || '{}').application?.name || applicationName; } catch {}
        clean.set(`${legacyPrefix}workspaces.json`, Buffer.from(json({ name: applicationName, ...legacy })));
      }
    }
    let prefix = '';
    if (!clean.has('workspaces.json')) {
      const candidates = [...clean.keys()].filter(value => value.endsWith('/workspaces.json') && !value.endsWith('/data/workspaces.json'));
      if (candidates.length !== 1) throw error('ZIP archive must contain workspaces.json', 400);
      prefix = candidates[0].slice(0, -'workspaces.json'.length);
      if ([...clean.keys()].some(value => !value.startsWith(prefix))) throw error('ZIP archive must contain one application folder', 400);
    }
    const file = relative => clean.get(prefix + relative);
    const workspaceFile = file('workspaces.json');
    if (!workspaceFile || workspaceFile.length > 10 * 1024 * 1024) throw error('workspaces.json is missing or too large', 400);
    let source;
    try { source = JSON.parse(workspaceFile.toString('utf8')); } catch { throw error('workspaces.json does not contain valid JSON', 400); }
    const projectName = String(name || source?.name || 'Imported application').trim();
    const created = await this.create(projectName);
    try {
      for (const [entryName, contents] of clean) {
        const relative = entryName.slice(prefix.length);
        if (!/^blocks\/[^/]+\.(?:js|cjs)$/i.test(relative)) continue;
        if (contents.length > 2 * 1024 * 1024) throw error(`Imported block is too large: ${relative}`, 400);
        await atomicWrite(path.join(this.location(created.id), relative), contents);
      }
      await writeMissingDabBlocks(
        path.join(this.location(created.id), 'blocks'),
        source.legacyBlockShapes,
        this.definitions(created.id)
      );
      const imported = {
        version: 1, id: created.id, name: projectName, appConfig: null,
        workspaceCategories: Array.isArray(source.workspaceCategories) ? source.workspaceCategories : [],
        revision: 1, updatedAt: new Date().toISOString(), workspaces: source.workspaces
      };
      if (!Array.isArray(imported.workspaces) || !imported.workspaces.length) throw error('The imported application has no workspaces', 400);
      this.sanitize(imported, created.id); validate(imported, this.definitions(created.id));
      const htmlDirectory = this.templateDirectory(created.id);
      await fs.rm(htmlDirectory, { recursive: true, force: true }); await fs.mkdir(htmlDirectory, { recursive: true });
      for (const [entryName, contents] of clean) {
        const relative = entryName.slice(prefix.length);
        if (!relative.startsWith('html/')) continue;
        const templateName = relative.slice(5);
        if (!templateNamePattern.test(templateName) || templateName.includes('/')) throw error(`Invalid HTML template filename: ${templateName}`, 400);
        if (contents.length > 2 * 1024 * 1024) throw error(`HTML template is too large: ${templateName}`, 400);
        await atomicWrite(path.join(htmlDirectory, templateName), contents);
      }
      const importedLogo = file('logo.png');
      if (importedLogo) {
        const logo = validatePNG(importedLogo).png;
        await atomicWrite(path.join(this.location(created.id), 'logo.png'), logo);
        await atomicWrite(path.join(this.location(created.id), 'favicon.ico'), pngToICO(logo));
      }
      await ensureDefaultTemplates(htmlDirectory);
      const importedToken = file('data/token.txt');
      if (importedToken) {
        const token = importedToken.toString('utf8');
        let importedChannel = null;
        try {
          const metadata = JSON.parse(file('dab-build.json')?.toString('utf8') || '{}');
          if (releaseChannels.has(metadata['release-channel'])) importedChannel = metadata['release-channel'];
        } catch {}
        const channels = importedChannel ? [importedChannel] : ['RC', 'Prod'];
        for (const channel of channels) await this.saveBotToken(created.id, channel, token);
      }
      await atomicWrite(path.join(this.location(created.id), 'workspaces.json'), json(imported));
      await atomicWrite(this.deploymentConfigsFile(created.id), json({ RC: null, Prod: null }));
      return imported;
    } catch (failure) {
      await fs.rm(this.location(created.id), { recursive: true, force: true }); throw failure;
    }
  }
  async exclusive(id, action) {
    const previous = this.locks.get(id) || Promise.resolve();
    const next = previous.catch(() => {}).then(action); this.locks.set(id, next);
    try { return await next; } finally { if (this.locks.get(id) === next) this.locks.delete(id); }
  }
  async save(id, document) {
    return this.exclusive(id, async () => {
      const current = await this.get(id);
      this.sanitize(document, id);
      if (document.revision !== current.revision) throw error('This project changed in another editor. Reload the project before saving.', 409);
      validate(document, this.definitions(id));
      const next = { version: 1, id, name: document.name.trim(), appConfig: null, workspaceCategories: document.workspaceCategories || [], revision: current.revision + 1, updatedAt: new Date().toISOString(), workspaces: document.workspaces };
      const archive = await this.archive(id, next);
      await atomicWrite(path.join(this.location(id), 'workspaces.json'), json(next));
      await this.publishRevision(id, next, archive);
      return next;
    });
  }
  botTokenFile(id, channel) { return path.join(this.location(id), `bot-token-${releaseChannel(channel).toLowerCase()}.txt`); }
  async migrateBotTokens(id) {
    const legacyFile = path.join(this.location(id), 'bot-token.txt');
    let legacyToken = '';
    let hasLegacyToken = false;
    try { legacyToken = await fs.readFile(legacyFile, 'utf8'); hasLegacyToken = true; }
    catch (failure) { if (failure.code !== 'ENOENT') throw failure; }
    for (const channel of ['RC', 'Prod']) {
      const target = this.botTokenFile(id, channel);
      try { await fs.access(target); }
      catch (failure) {
        if (failure.code !== 'ENOENT') throw failure;
        await atomicWrite(target, hasLegacyToken ? legacyToken.trim() : '');
      }
      await fs.chmod(target, 0o600);
    }
    if (hasLegacyToken) await fs.rm(legacyFile, { force: true });
  }
  async botToken(id, channel) {
    await this.get(id);
    try { return await fs.readFile(this.botTokenFile(id, channel), 'utf8'); }
    catch (err) { if (err.code === 'ENOENT') return ''; throw err; }
  }
  async botTokenStatus(id) {
    const [rc, prod] = await Promise.all(['RC', 'Prod'].map(channel => this.botToken(id, channel)));
    return { RC: { configured: Boolean(rc.trim()) }, Prod: { configured: Boolean(prod.trim()) } };
  }
  async saveBotToken(id, channel, value) {
    channel = releaseChannel(channel);
    if (typeof value !== 'string') throw error('Bot token must be text', 400);
    const token = value.trim();
    if (token.length > 4096 || /\s/.test(token)) throw error('Bot token must not contain whitespace and must be at most 4096 characters', 400);
    await this.exclusive(id, async () => {
      await this.get(id);
      await atomicWrite(this.botTokenFile(id, channel), token);
      await fs.chmod(this.botTokenFile(id, channel), 0o600);
    });
    return { channel, configured: Boolean(token) };
  }
  deploymentConfigsFile(id) { return path.join(this.location(id), 'deployment-configs.json'); }
  async deploymentConfigs(id) { await this.get(id); return { RC: null, Prod: null }; }
  async configureArchive(archive, id, channel) {
    const entry = zipEntries(archive).find(([name]) => name === 'dab-build.json');
    if (!entry) throw error('DAB build metadata is missing', 500);
    const metadata = JSON.parse(entry[1].toString('utf8'));
    return replaceFile(archive, 'dab-build.json', json({ ...metadata, 'project-id': id, 'release-channel': channel }));
  }
  async archive(id, project, _config = undefined, _includeSecret = false) {
    const definitions = this.definitions(id);
    validate(project, definitions);
    const directory = this.location(id), files = await runtimeEntries(id, project, 'RC');
    for (const [type, definition] of definitions) {
      if (definition.legacy && definition.sourceFile) files.push([`blocks/${type}.js`, await fs.readFile(definition.sourceFile)]);
    }
    const htmlDirectory = this.templateDirectory(id);
    for (const entry of await fs.readdir(htmlDirectory, { withFileTypes: true })) {
      if (entry.isFile() && templateNamePattern.test(entry.name)) files.push([`html/${entry.name}`, await fs.readFile(path.join(htmlDirectory, entry.name))]);
    }
    for (const name of ['favicon.ico', 'logo.png']) {
      try { files.push([name, await fs.readFile(path.join(directory, name))]); }
      catch (failure) { if (failure.code !== 'ENOENT') throw failure; }
    }
    return zip(files);
  }
  async export(id) {
    return this.exclusive(id, async () => this.archive(id, await this.get(id)));
  }
  versionsFile(id) { return path.join(this.location(id), 'versions.json'); }
  snapshotFile(id, revision) { return path.join(this.location(id), 'versions', `rev${revision}.json`); }
  snapshotHTMLDirectory(id, revision) { return path.join(this.location(id), 'versions', `rev${revision}-html`); }
  snapshotAssetDirectory(id, revision) { return path.join(this.location(id), 'versions', `rev${revision}-assets`); }
  templateDirectory(id) { return path.join(this.location(id), 'html'); }
  templateFile(id, name) {
    if (typeof name !== 'string' || !templateNamePattern.test(name)) throw error('Template names must end in .html or .css and contain only letters, numbers, spaces, dots, underscores, or hyphens', 400);
    return path.join(this.templateDirectory(id), name);
  }
  async templates(id) {
    await this.get(id);
    await fs.mkdir(this.templateDirectory(id), { recursive: true });
    return (await fs.readdir(this.templateDirectory(id), { withFileTypes: true }))
      .filter(entry => entry.isFile() && templateNamePattern.test(entry.name)).map(entry => entry.name).sort((a, b) => a.localeCompare(b));
  }
  async template(id, name) {
    const project = await this.get(id);
    try {
      const file = this.templateFile(id, name), details = await fs.lstat(file);
      if (!details.isFile()) throw error('Template not found', 404);
      return { name, contents: await fs.readFile(file, 'utf8'), revision: project.revision };
    }
    catch (err) { if (err.code === 'ENOENT') throw error('Template not found', 404); throw err; }
  }
  async saveTemplate(id, name, contents, previousName, expectedRevision) {
    return this.exclusive(id, async () => {
      const current = await this.get(id);
      if (expectedRevision !== current.revision) throw error('This project changed in another editor. Reload the project before saving the template.', 409);
      if (typeof contents !== 'string') throw error('Template contents must be text', 400);
      if (Buffer.byteLength(contents, 'utf8') > 2 * 1024 * 1024) throw error('Template contents must not exceed 2 MiB', 413);
      const file = this.templateFile(id, name);
      const previousFile = previousName !== null && previousName !== undefined ? this.templateFile(id, previousName) : null;
      if (previousName && requiredTemplateNames.has(previousName) && previousName !== name) throw error(`${previousName} is a required authentication template and cannot be renamed`, 400);
      if (previousFile) {
        try { await fs.access(previousFile); } catch (err) { if (err.code === 'ENOENT') throw error('Template not found', 404); throw err; }
      }
      if (!previousFile || previousName !== name) {
        try { await fs.access(file); throw error('A template with that filename already exists', 409); }
        catch (err) { if (err.code !== 'ENOENT') throw err; }
      }
      await atomicWrite(file, contents);
      if (previousName && previousName !== name) await fs.rm(this.templateFile(id, previousName), { force: true });
      const next = { ...current, revision: current.revision + 1, updatedAt: new Date().toISOString() };
      const archive = await this.archive(id, next);
      await atomicWrite(path.join(this.location(id), 'workspaces.json'), json(next));
      await this.publishRevision(id, next, archive);
      // Confirm the final file after archive and revision publication. Returning
      // the request body here used to let the editor report success before it
      // knew that the on-disk template still contained the submitted text.
      const persistedContents = await fs.readFile(file, 'utf8');
      if (persistedContents !== contents) throw error('The template could not be verified after saving', 500);
      return { project: next, template: { name, contents: persistedContents } };
    });
  }
  async deleteTemplate(id, name, expectedRevision) {
    return this.exclusive(id, async () => {
      const current = await this.get(id);
      if (expectedRevision !== current.revision) throw error('This project changed in another editor. Reload the project before deleting the template.', 409);
      if (requiredTemplateNames.has(name)) throw error(`${name} is a required authentication template and cannot be deleted`, 400);
      const file = this.templateFile(id, name);
      try { await fs.access(file); } catch (err) { if (err.code === 'ENOENT') throw error('Template not found', 404); throw err; }
      await fs.rm(file);
      const next = { ...current, revision: current.revision + 1, updatedAt: new Date().toISOString() };
      const archive = await this.archive(id, next);
      await atomicWrite(path.join(this.location(id), 'workspaces.json'), json(next));
      await this.publishRevision(id, next, archive);
      return next;
    });
  }
  async icon(id) {
    const project = await this.get(id);
    try {
      const png = await fs.readFile(path.join(this.location(id), 'logo.png'));
      validatePNG(png);
      return { revision: project.revision, logo: `data:image/png;base64,${png.toString('base64')}` };
    } catch (failure) {
      if (failure.code === 'ENOENT') return { revision: project.revision, logo: null };
      throw failure;
    }
  }
  async saveIcon(id, dataURL, expectedRevision) {
    return this.exclusive(id, async () => {
      const current = await this.get(id);
      if (expectedRevision !== current.revision) throw error('This project changed in another editor. Reload the project before saving the icon.', 409);
      const png = decodePNGDataURL(dataURL);
      await atomicWrite(path.join(this.location(id), 'logo.png'), png);
      await atomicWrite(path.join(this.location(id), 'favicon.ico'), pngToICO(png));
      const next = { ...current, revision: current.revision + 1, updatedAt: new Date().toISOString() };
      const archive = await this.archive(id, next);
      await atomicWrite(path.join(this.location(id), 'workspaces.json'), json(next));
      await this.publishRevision(id, next, archive);
      return { project: next, logo: `data:image/png;base64,${png.toString('base64')}` };
    });
  }
  async readVersions(id) {
    await this.get(id);
    try {
      const entries = JSON.parse(await fs.readFile(this.versionsFile(id), 'utf8'));
      return Array.isArray(entries) ? entries : [];
    } catch (err) { if (err.code === 'ENOENT') return []; throw err; }
  }
  versionView(entry) {
    const filename = `${entry.slug.toLowerCase()}.rev${entry.revision}.zip`;
    return {
      revision: entry.revision, name: entry.name, createdAt: entry.createdAt, channels: entry.channels,
      rcUrl: entry.channels.includes('RC') ? `/repo/${entry.slug}RC/${filename}` : null,
      prodUrl: entry.channels.includes('Prod') ? `/repo/${entry.slug}Prod/${filename}` : null
    };
  }
  async versions(id) {
    return (await this.readVersions(id)).sort((a, b) => b.revision - a.revision).map(entry => this.versionView(entry));
  }
  archivePath(folder, filename) {
    if (!/^[a-zA-Z0-9._-]{1,100}$/.test(folder) || !/^[a-zA-Z0-9._-]{1,120}\.zip$/.test(filename)) throw error('Invalid repository path', 400);
    return path.join(this.repositoryDirectory, folder, filename);
  }
  revisionPaths(entry, channel) {
    const folder = `${entry.slug}${channel}`;
    return { revision: this.archivePath(folder, `${entry.slug.toLowerCase()}.rev${entry.revision}.zip`), latest: this.archivePath(folder, 'latest.zip') };
  }
  async publishRevision(id, project, archive) {
    const entries = await this.readVersions(id);
    const entry = { revision: project.revision, name: project.name, slug: safeName(project.name), createdAt: project.updatedAt, channels: ['RC'] };
    const paths = this.revisionPaths(entry, 'RC');
    await atomicWrite(paths.revision, archive);
    await atomicWrite(paths.latest, archive);
    await atomicWrite(this.snapshotFile(id, project.revision), json(project));
    const htmlSnapshot = this.snapshotHTMLDirectory(id, project.revision);
    await fs.rm(htmlSnapshot, { recursive: true, force: true });
    await fs.cp(this.templateDirectory(id), htmlSnapshot, { recursive: true });
    const assetSnapshot = this.snapshotAssetDirectory(id, project.revision);
    await fs.rm(assetSnapshot, { recursive: true, force: true });
    await fs.mkdir(assetSnapshot, { recursive: true });
    for (const name of ['favicon.ico', 'logo.png']) {
      try { await fs.copyFile(path.join(this.location(id), name), path.join(assetSnapshot, name)); }
      catch (failure) { if (failure.code !== 'ENOENT') throw failure; }
    }
    entries.push(entry);
    await atomicWrite(this.versionsFile(id), json(entries));
  }
  async promote(id, revision) {
    return this.exclusive(id, async () => {
      const entries = await this.readVersions(id), entry = entries.find(item => item.revision === revision);
      if (!entry) throw error('Revision not found', 404);
      let archive;
      try { archive = await fs.readFile(this.revisionPaths(entry, 'RC').revision); }
      catch (err) { if (err.code === 'ENOENT') throw error('The RC archive for this revision is missing', 409); throw err; }
      archive = await this.configureArchive(archive, id, 'Prod');
      const destination = this.revisionPaths(entry, 'Prod');
      await atomicWrite(destination.revision, archive);
      await atomicWrite(destination.latest, archive);
      if (!entry.channels.includes('Prod')) entry.channels.push('Prod');
      await atomicWrite(this.versionsFile(id), json(entries));
      return this.versionView(entry);
    });
  }
  async restore(id, revision, expectedRevision) {
    return this.exclusive(id, async () => {
      const current = await this.get(id);
      if (expectedRevision !== current.revision) throw error('This project changed in another editor. Reload the project before restoring.', 409);
      const entries = await this.readVersions(id);
      if (!entries.some(item => item.revision === revision)) throw error('Revision not found', 404);
      let snapshot;
      try { snapshot = JSON.parse(await fs.readFile(this.snapshotFile(id, revision), 'utf8')); }
      catch (err) { if (err.code === 'ENOENT') throw error('The recovery data for this revision is missing', 409); throw err; }
      const next = { ...snapshot, id, revision: current.revision + 1, updatedAt: new Date().toISOString() };
      this.sanitize(next, id); validate(next, this.definitions(id));
      const htmlSnapshot = this.snapshotHTMLDirectory(id, revision);
      try {
        const details = await fs.stat(htmlSnapshot);
        if (details.isDirectory()) {
          await fs.rm(this.templateDirectory(id), { recursive: true, force: true });
          await fs.cp(htmlSnapshot, this.templateDirectory(id), { recursive: true });
          await ensureDefaultTemplates(this.templateDirectory(id));
        }
      } catch (err) { if (err.code !== 'ENOENT') throw err; }
      const assetSnapshot = this.snapshotAssetDirectory(id, revision);
      try {
        await fs.access(assetSnapshot);
        await fs.rm(path.join(this.location(id), 'logo.png'), { force: true });
        for (const name of ['favicon.ico', 'logo.png']) {
          try { await fs.copyFile(path.join(assetSnapshot, name), path.join(this.location(id), name)); }
          catch (failure) { if (failure.code !== 'ENOENT') throw failure; }
        }
      } catch (err) { if (err.code !== 'ENOENT') throw err; }
      const archive = await this.archive(id, next);
      await atomicWrite(path.join(this.location(id), 'workspaces.json'), json(next));
      await this.publishRevision(id, next, archive);
      return next;
    });
  }
  async refreshLatest(entries, channel) {
    const latestEntry = entries.filter(entry => entry.channels.includes(channel)).sort((a, b) => b.revision - a.revision)[0];
    const folders = new Set(entries.map(entry => `${entry.slug}${channel}`));
    for (const folder of folders) await fs.rm(this.archivePath(folder, 'latest.zip'), { force: true });
    if (!latestEntry) return;
    const paths = this.revisionPaths(latestEntry, channel);
    await atomicWrite(paths.latest, await fs.readFile(paths.revision));
  }
  async deleteVersion(id, revision) {
    return this.exclusive(id, async () => {
      const current = await this.get(id), entries = await this.readVersions(id), index = entries.findIndex(item => item.revision === revision);
      if (index < 0) throw error('Revision not found', 404);
      if (revision === current.revision) throw error('The current revision cannot be deleted', 409);
      const [entry] = entries.splice(index, 1);
      for (const channel of entry.channels) {
        const paths = this.revisionPaths(entry, channel);
        await fs.rm(paths.revision, { force: true });
        await fs.rm(paths.latest, { force: true });
      }
      await fs.rm(this.snapshotFile(id, revision), { force: true });
      await fs.rm(this.snapshotHTMLDirectory(id, revision), { recursive: true, force: true });
      await fs.rm(this.snapshotAssetDirectory(id, revision), { recursive: true, force: true });
      await Promise.all(['RC', 'Prod'].map(channel => this.refreshLatest(entries, channel)));
      await atomicWrite(this.versionsFile(id), json(entries));
      return { ok: true };
    });
  }
  async deleteRCVersionsBefore(id, beforeRevision) {
    if (!Number.isInteger(beforeRevision) || beforeRevision < 1) throw error('Revision number must be a positive integer', 400);
    return this.exclusive(id, async () => {
      const current = await this.get(id), entries = await this.readVersions(id);
      const deleted = [], skippedProd = [], skippedCurrent = [];
      const kept = [];
      for (const entry of entries) {
        if (entry.revision >= beforeRevision) { kept.push(entry); continue; }
        if (entry.channels.includes('Prod')) { skippedProd.push(entry.revision); kept.push(entry); continue; }
        if (entry.revision === current.revision) { skippedCurrent.push(entry.revision); kept.push(entry); continue; }
        const paths = this.revisionPaths(entry, 'RC');
        await fs.rm(paths.revision, { force: true });
        await fs.rm(paths.latest, { force: true });
        await fs.rm(this.snapshotFile(id, entry.revision), { force: true });
        await fs.rm(this.snapshotHTMLDirectory(id, entry.revision), { recursive: true, force: true });
        await fs.rm(this.snapshotAssetDirectory(id, entry.revision), { recursive: true, force: true });
        deleted.push(entry.revision);
      }
      await this.refreshLatest(kept, 'RC');
      await atomicWrite(this.versionsFile(id), json(kept));
      return { deleted: deleted.sort((a, b) => a - b), skippedProd: skippedProd.sort((a, b) => a - b), skippedCurrent };
    });
  }
  async deleteProject(id) {
    return this.exclusive(id, async () => {
      const entries = await this.readVersions(id);
      const folders = new Set(entries.flatMap(entry => ['RC', 'Prod'].map(channel => `${entry.slug}${channel}`)));
      await fs.rm(this.location(id), { recursive: true, force: true });
      for (const folder of folders) await fs.rm(path.join(this.repositoryDirectory, folder), { recursive: true, force: true });
      return { ok: true };
    });
  }
}
module.exports = { Store };

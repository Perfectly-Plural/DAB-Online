'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { blockType } = require('../runtime/legacy');

const root = path.resolve(__dirname, '..');
const runtimeDirectory = path.join(root, 'runtime', 'dab');
const runtimeFiles = ['bot.js', 'sharding.js', 'logger.js', 'token.js'];

const json = value => JSON.stringify(value, null, 2) + '\n';
const appendWire = (target, key, id) => {
  if (!Object.hasOwn(target, key)) target[key] = id;
  else if (Array.isArray(target[key])) target[key].push(id);
  else target[key] = [target[key], id];
};

const legacyGroups = value => {
  if (!Array.isArray(value)) value = [value];
  if (value.every(item => item && Array.isArray(item.workspaces))) return value;
  if (value.every(item => item && Array.isArray(item.blocks))) {
    return [{ id: 'imported-workspaces', info: { title: 'Imported Workspaces', collapsed: false }, workspaces: value }];
  }
  throw new Error('data/workspaces.json is not a supported grouped, flat, or single-workspace DAB file');
};

const safeLegacyID = (value, fallback, used) => {
  let base = String(value || fallback).replace(/[^a-zA-Z0-9_-]+/g, '-').slice(0, 80);
  if (!base) base = String(fallback).replace(/[^a-zA-Z0-9_-]+/g, '-').slice(0, 80) || 'imported';
  let result = base;
  for (let suffix = 2; used.has(result); suffix++) {
    const marker = `-${suffix}`;
    result = base.slice(0, 80 - marker.length) + marker;
  }
  used.add(result);
  return result;
};

function convertProject(project) {
  const categories = Array.isArray(project.workspaceCategories) ? project.workspaceCategories : [];
  const groups = categories.map(category => ({
    id: category.id,
    info: { title: category.name || category.id, collapsed: Boolean(category.collapsed) },
    workspaces: []
  }));
  const byCategory = new Map(groups.map(group => [group.id, group]));
  const uncategorized = { id: 'workspaces', info: { title: 'Workspaces', collapsed: false }, workspaces: [] };

  for (const workspace of project.workspaces || []) {
    const blocks = (workspace.blocks || []).map(block => ({
      block_id: block.id,
      id: block.id,
      color: block.color || null,
      x: Number(block.x) || 0,
      y: Number(block.y) || 0,
      z: Number(block.z) || 0,
      width: Number(block.width) || 320,
      height: Number(block.height) || 180,
      lock: Boolean(block.locked || block.lock),
      name: block.type,
      inputs: {},
      options: block.options && typeof block.options === 'object' && !Array.isArray(block.options) ? structuredClone(block.options) : {},
      outputs: {},
      active: block.active !== false
    }));
    const byBlock = new Map(blocks.map(block => [block.id, block]));
    for (const connection of workspace.connections || []) {
      const source = byBlock.get(connection.from), destination = byBlock.get(connection.to);
      if (!source || !destination || !connection.output || !connection.input) continue;
      const wireID = String(connection.id || `${connection.from}:${connection.output}:${connection.to}:${connection.input}`);
      appendWire(source.outputs, connection.output, wireID);
      appendWire(destination.inputs, connection.input, wireID);
    }
    const converted = {
      id: workspace.id,
      active: workspace.active !== false,
      info: { title: workspace.name || workspace.id, description: workspace.description || '', thumbnail: workspace.thumbnail || null },
      blocks,
      notes: Array.isArray(workspace.notes) ? workspace.notes : []
    };
    (byCategory.get(workspace.categoryId) || uncategorized).workspaces.push(converted);
  }
  const populated = groups.filter(group => group.workspaces.length);
  if (uncategorized.workspaces.length || !populated.length) populated.unshift(uncategorized);
  return populated;
}

function importLegacyProject(groups) {
  groups = legacyGroups(groups);
  const categoryIDs = new Set();
  const workspaceIDs = new Set();
  const blockShapes = new Map();
  const workspaceCategories = groups.map((group, index) => ({
    id: safeLegacyID(group.id, `group-${index + 1}`, categoryIDs),
    name: group.info?.title || String(group.id || `Group ${index + 1}`),
    collapsed: Boolean(group.info?.collapsed)
  }));
  const workspaces = [];
  for (const [groupIndex, group] of groups.entries()) {
    const categoryId = workspaceCategories[groupIndex].id;
    for (const [workspaceIndex, workspace] of (group.workspaces || []).entries()) {
      const legacyBlocks = Array.isArray(workspace.blocks) ? workspace.blocks : [];
      const blockIDs = new Set();
      const blocks = legacyBlocks.map((block, blockIndex) => {
        const type = blockType(String(block.name || ''));
        if (!blockShapes.has(type)) blockShapes.set(type, { type, name: String(block.name || type), inputs: new Set(), outputs: new Set() });
        const shape = blockShapes.get(type);
        for (const id of Object.keys(block.inputs || {})) shape.inputs.add(id);
        for (const id of Object.keys(block.outputs || {})) shape.outputs.add(id);
        return {
          id: safeLegacyID(block.block_id || block.id, `block-${blockIndex + 1}`, blockIDs),
          type,
          x: Number(block.x) || 0,
          y: Number(block.y) || 0,
          z: Number(block.z) || 0,
          width: Math.max(240, Number(block.width) || 320),
          height: Math.max(120, Number(block.height) || 180),
          locked: Boolean(block.lock),
          active: block.active !== false,
          options: block.options && typeof block.options === 'object' && !Array.isArray(block.options) ? structuredClone(block.options) : {}
        };
      });
      const connections = [];
      const connectionIDs = new Set();
      const outputs = new Map();
      for (const [blockIndex, block] of legacyBlocks.entries()) {
        for (const [port, raw] of Object.entries(block.outputs || {})) {
          for (const wire of Array.isArray(raw) ? raw : raw ? [raw] : []) {
            const key = String(wire);
            if (!outputs.has(key)) outputs.set(key, []);
            outputs.get(key).push({ from: blocks[blockIndex].id, output: port });
          }
        }
      }
      for (const [blockIndex, block] of legacyBlocks.entries()) {
        for (const [port, raw] of Object.entries(block.inputs || {})) {
          for (const wire of Array.isArray(raw) ? raw : raw ? [raw] : []) {
            const sources = outputs.get(String(wire)) || [];
            for (const [sourceIndex, source] of sources.entries()) connections.push({
              id: safeLegacyID(
                sources.length === 1 ? String(wire) : `${wire}-${sourceIndex + 1}`,
                `wire-${connections.length + 1}`,
                connectionIDs
              ),
              ...source,
              to: blocks[blockIndex].id,
              input: port
            });
          }
        }
      }
      workspaces.push({
        id: safeLegacyID(workspace.id, `workspace-${workspaces.length + 1}`, workspaceIDs),
        name: workspace.info?.title || String(workspace.id || `Workspace ${workspaceIndex + 1}`),
        description: workspace.info?.description || '',
        thumbnail: workspace.info?.thumbnail || null,
        categoryId,
        active: workspace.active !== false,
        forceLog: false,
        logAllRunsToBlock: false,
        blocks,
        connections,
        notes: Array.isArray(workspace.notes) ? workspace.notes : []
      });
    }
  }
  const legacyBlockShapes = [...blockShapes.values()].map(shape => ({
    type: shape.type,
    name: shape.name,
    inputs: [...shape.inputs],
    outputs: [...shape.outputs]
  }));
  return { workspaceCategories, workspaces, legacyBlockShapes };
}

async function packageFiles(id, name) {
  const metadata = JSON.parse(await fs.readFile(path.join(runtimeDirectory, 'package.json'), 'utf8'));
  metadata.name = `discord-app-builder-${id}`;
  metadata.description = `${name} — Discord bot created with Discord App Builder.`;
  metadata.engines = { node: '>=22.13.0' };
  const lock = JSON.parse(await fs.readFile(path.join(runtimeDirectory, 'package-lock.json'), 'utf8'));
  lock.name = metadata.name;
  lock.version = metadata.version;
  lock.packages[''] = {
    ...(lock.packages[''] || {}),
    name: metadata.name,
    version: metadata.version,
    dependencies: metadata.dependencies,
    engines: metadata.engines
  };
  return { packageJSON: json(metadata), packageLock: json(lock) };
}

async function runtimeEntries(id, project, channel = 'RC') {
  const entries = [];
  for (const filename of runtimeFiles) entries.push([filename, await fs.readFile(path.join(runtimeDirectory, filename))]);
  const packages = await packageFiles(id, project.name);
  entries.push(['package.json', packages.packageJSON]);
  entries.push(['package-lock.json', packages.packageLock]);
  entries.push(['data/data.json', await fs.readFile(path.join(runtimeDirectory, 'data.json'))]);
  const config = JSON.parse(await fs.readFile(path.join(runtimeDirectory, 'config.json'), 'utf8'));
  config.application = { name: project.name, version: `1.0.${project.revision}` };
  entries.push(['data/config.json', json(config)]);
  entries.push(['data/workspaces.json', json(convertProject(project))]);
  entries.push(['data/INTENTS.txt', await fs.readFile(path.join(runtimeDirectory, 'INTENTS.txt'))]);
  entries.push(['config/server.txt', await fs.readFile(path.join(runtimeDirectory, 'server.txt'))]);
  entries.push(['config/log.txt', await fs.readFile(path.join(runtimeDirectory, 'log.txt'))]);
  entries.push(['dab-build.json', json({ 'project-id': id, revision: project.revision, 'release-channel': channel })]);
  entries.push(['README.md', '# Discord bot built with Discord App Builder\n\nRun `npm ci`, place the bot token in `data/token.txt`, then run `npm start`. Use `npm run start:sharded` when sharding is enabled in `data/config.json`.\n']);
  return entries;
}

module.exports = { convertProject, importLegacyProject, runtimeEntries, runtimeDirectory };

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { Store } = require('../lib/store');
const { zip, entries } = require('../lib/zip');

const fixture = path.resolve(__dirname, '..', 'old', 'example-bot');

async function temporaryStore() {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'dab-legacy-import-'));
    return {
        directory,
        repository: `${directory}-repo`,
        store: new Store(directory, `${directory}-repo`),
        async cleanup() {
            await fs.rm(directory, { recursive: true, force: true });
            await fs.rm(`${directory}-repo`, { recursive: true, force: true });
        }
    };
}

async function fixtureArchive() {
    const files = [];
    async function collect(directory, prefix = '') {
        for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
            if (entry.name === '.git') continue;
            const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
            const filename = path.join(directory, entry.name);
            if (entry.isDirectory()) await collect(filename, relative);
            else if (entry.isFile()) files.push([relative, await fs.readFile(filename)]);
        }
    }
    await collect(fixture, 'example-bot');
    return zip(files);
}

test('imports and re-exports the complete legacy example bot', async () => {
    const temporary = await temporaryStore();
    try {
        await temporary.store.init();
        const project = await temporary.store.importArchive(await fixtureArchive());

        assert.equal(project.name, 'PAL');
        assert.equal(project.workspaces.length, 55);
        assert.equal(project.workspaces.reduce((count, workspace) => count + workspace.blocks.length, 0), 2587);
        assert.equal(project.workspaces.reduce((count, workspace) => count + workspace.connections.length, 0), 5197);
        assert.ok(project.workspaces.flatMap(workspace => workspace.blocks).every(block => /^[a-zA-Z0-9_-]{1,80}$/.test(block.id)));
        assert.equal(temporary.store.definitions(project.id).get('send_message_multi')?.category, 'Message Stuff');

        const exported = new Map(entries(await temporary.store.export(project.id)));
        const exportedGroups = JSON.parse(exported.get('data/workspaces.json').toString('utf8'));
        assert.equal(exportedGroups.reduce((count, group) => count + group.workspaces.length, 0), 55);
        assert.equal(exportedGroups.reduce((count, group) => count + group.workspaces.reduce((total, workspace) => total + workspace.blocks.length, 0), 0), 2587);
        assert.ok(exported.has('blocks/send_message_multi.js'));
    } finally {
        await temporary.cleanup();
    }
});

test('discovers a loose projects/workspaces.json during startup', async () => {
    const temporary = await temporaryStore();
    try {
        await fs.mkdir(temporary.directory, { recursive: true });
        const document = [{
            id: 'group',
            info: { title: 'Imported', collapsed: false },
            workspaces: [{
                id: 'workspace',
                active: true,
                info: { title: 'Direct import', description: '', thumbnail: '' },
                blocks: [{
                    block_id: 'workspace:0',
                    name: 'missing_test_block',
                    x: 0,
                    y: 0,
                    width: 200,
                    height: 100,
                    inputs: {},
                    outputs: { action: [] },
                    options: {},
                    active: true
                }]
            }]
        }];
        await fs.writeFile(path.join(temporary.directory, 'workspaces.json'), JSON.stringify(document));

        await temporary.store.init();
        const projects = await temporary.store.list();

        assert.equal(projects.length, 1);
        const imported = await temporary.store.get(projects[0].id);
        assert.equal(imported.workspaces[0].name, 'Direct import');
        assert.match(imported.workspaces[0].blocks[0].id, /^[a-zA-Z0-9_-]+$/);
        assert.equal(imported.workspaces[0].blocks[0].width, 240);
        assert.equal(temporary.store.definitions(imported.id).get('missing_test_block')?.category, 'Missing Blocks');
        await assert.rejects(fs.access(path.join(temporary.directory, 'workspaces.json')), error => error.code === 'ENOENT');
    } finally {
        await temporary.cleanup();
    }
});

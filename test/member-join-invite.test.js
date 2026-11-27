'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const Module = require('node:module');
const definition = require('../blocks/member_join_server_event');

function invites(...items) {
    return new Map(items.map(item => [item.code, item]));
}

test('finds the invite whose use count increased', () => {
    const previous = new Map([['alpha', 0], ['beta', 0]]);
    const current = invites(
        { code: 'alpha', uses: 1 },
        { code: 'beta', uses: 0 }
    );

    assert.equal(definition.findUsedInvite(current, previous)?.code, 'alpha');
});

test('a refreshed snapshot prevents the previous invite from being reused', () => {
    const first = invites(
        { code: 'alpha', uses: 1 },
        { code: 'beta', uses: 0 }
    );
    const refreshed = definition.snapshotInvites(first);
    const second = invites(
        { code: 'alpha', uses: 1 },
        { code: 'beta', uses: 1 }
    );

    assert.equal(definition.findUsedInvite(second, refreshed)?.code, 'beta');
    assert.equal(definition.findUsedInvite(second, definition.snapshotInvites(second)), undefined);
});

test('does not guess when more than one invite count changed', () => {
    const previous = new Map([['alpha', 0], ['beta', 0]]);
    const current = invites(
        { code: 'alpha', uses: 1 },
        { code: 'beta', uses: 1 }
    );

    assert.equal(definition.findUsedInvite(current, previous), undefined);
});

test('does not attribute an invite without an earlier API snapshot', () => {
    const current = invites({ code: 'alpha', uses: 1 });
    assert.equal(definition.findUsedInvite(current, undefined), undefined);
});

test('fetches Discord invites for every join and advances the API snapshot', async () => {
    const events = {
        InviteDelete: 'inviteDelete',
        InviteCreate: 'inviteCreate',
        GuildCreate: 'guildCreate',
        GuildDelete: 'guildDelete',
        GuildMemberAdd: 'guildMemberAdd'
    };
    const responses = [
        invites({ code: 'alpha', uses: 0 }, { code: 'beta', uses: 0 }),
        invites({ code: 'alpha', uses: 1 }, { code: 'beta', uses: 0 }),
        invites({ code: 'alpha', uses: 1 }, { code: 'beta', uses: 1 })
    ];
    let fetchCount = 0;
    const guild = {
        id: 'guild-1',
        invites: {
            async fetch() {
                const response = responses[fetchCount++];
                assert.ok(response, 'unexpected extra Discord invite fetch');
                return response;
            }
        }
    };
    const emitter = new EventEmitter();
    emitter.guilds = { cache: new Map([[guild.id, guild]]) };
    const outputs = {};
    const attributedCodes = [];
    const runtime = {
        client: emitter,
        events: emitter,
        GetOptionValue: () => 'member',
        StoreOutputValue(value, id) {
            outputs[id] = value;
        },
        ClearOutputValue(id) {
            delete outputs[id];
        },
        async RunNextBlock() {
            attributedCodes.push(outputs.invite?.code);
        }
    };

    const originalLoad = Module._load;
    Module._load = function (request, parent, isMain) {
        if (request === 'discord.js') return { Events: events };
        return originalLoad.call(this, request, parent, isMain);
    };
    try {
        definition.code.call(runtime, { outputs: {}, name: definition.name });
    } finally {
        Module._load = originalLoad;
    }

    while (fetchCount < 1) await new Promise(resolve => setImmediate(resolve));

    emitter.emit(events.GuildMemberAdd, { guild, user: { bot: false, id: 'user-1' } });
    while (attributedCodes.length < 1) await new Promise(resolve => setImmediate(resolve));

    emitter.emit(events.GuildMemberAdd, { guild, user: { bot: false, id: 'user-2' } });
    while (attributedCodes.length < 2) await new Promise(resolve => setImmediate(resolve));

    assert.equal(fetchCount, 3, 'startup plus one API request for each join');
    assert.deepEqual(attributedCodes, ['alpha', 'beta']);
});

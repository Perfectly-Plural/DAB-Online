'use strict';

function snapshotInvites(collection) {
    const snapshot = new Map();
    if (!collection || typeof collection.values !== 'function') return snapshot;

    for (const invite of collection.values()) {
        if (!invite || !invite.code) continue;
        snapshot.set(invite.code, Number(invite.uses) || 0);
    }

    return snapshot;
}

function findUsedInvite(currentInvites, previousInvites) {
    if (!currentInvites || typeof currentInvites.values !== 'function' || !(previousInvites instanceof Map)) {
        return undefined;
    }

    const changedInvites = [];
    for (const invite of currentInvites.values()) {
        if (!invite || !invite.code) continue;

        const previousUses = previousInvites.has(invite.code)
            ? Number(previousInvites.get(invite.code)) || 0
            : 0;

        if ((Number(invite.uses) || 0) > previousUses) changedInvites.push(invite);
    }

    return changedInvites.length === 1 ? changedInvites[0] : undefined;
}

const definition = {
    name: 'Member Join Server [Event]',
    description: 'When a member joins a server, this event will trigger.',
    category: 'Events',
    auto_execute: true,
    inputs: [],

    options: [
        {
            id: 'react',
            name: 'React to Bots?',
            description: 'Description: \nIf this is set to "Bots Only" the block will return the invite as undefined, \nbecause we can\'t figure out who invited a bot!',
            type: 'SELECT',
            options: {
                member: 'Member Only',
                bots: 'Bots Only',
                both: 'Both'
            }
        }
    ],

    outputs: [
        {
            id: 'action',
            name: 'Action',
            description: 'Type: Action\n\nDescription: Executes the following blocks when this block finishes its task.',
            types: ['action']
        },
        {
            id: 'member',
            name: 'Member',
            description: 'Type: Object\n\nDescription: The member who joined the server.',
            types: ['object', 'unspecified']
        },
        {
            id: 'user',
            name: 'User',
            description: 'Type: Object\n\nDescription: The user who joined the server.',
            types: ['object', 'unspecified']
        },
        {
            id: 'guild',
            name: 'Server',
            description: 'Type: Object\n\nDescription: The Server which the Member joined!',
            types: ['object', 'unspecified']
        },
        {
            id: 'invite',
            name: 'Invite',
            description: 'Type: Object\n\nDescription: The Invite that the Member used to join!',
            types: ['object', 'unspecified']
        },
        {
            id: 'isbot',
            name: 'Is Bot?',
            description: 'Type: Boolean\n\nDescription: If the Invited Member is a bot!',
            types: ['boolean', 'unspecified']
        }
    ],

    code(cache) {
        const { Events } = require('discord.js');
        const react = String(this.GetOptionValue('react', cache) || 'member');
        const inviteSnapshots = new Map();
        const initializations = new Map();
        const joinQueues = new Map();

        const initializeGuild = guild => {
            if (!guild || !guild.id || !guild.invites || typeof guild.invites.fetch !== 'function') {
                return Promise.resolve();
            }

            const pending = Promise.resolve()
                .then(() => guild.invites.fetch())
                .then(currentInvites => {
                    inviteSnapshots.set(guild.id, snapshotInvites(currentInvites));
                })
                .catch(() => {
                    inviteSnapshots.delete(guild.id);
                })
                .finally(() => {
                    if (initializations.get(guild.id) === pending) initializations.delete(guild.id);
                });

            initializations.set(guild.id, pending);
            return pending;
        };

        this.client.guilds.cache.forEach(guild => {
            initializeGuild(guild);
        });

        this.client.on(Events.InviteDelete, invite => {
            inviteSnapshots.get(invite.guild.id)?.delete(invite.code);
        });

        this.client.on(Events.InviteCreate, invite => {
            if (!inviteSnapshots.has(invite.guild.id)) inviteSnapshots.set(invite.guild.id, new Map());
            inviteSnapshots.get(invite.guild.id).set(invite.code, Number(invite.uses) || 0);
        });

        this.client.on(Events.GuildCreate, guild => {
            initializeGuild(guild);
        });

        this.client.on(Events.GuildDelete, guild => {
            inviteSnapshots.delete(guild.id);
            initializations.delete(guild.id);
            joinQueues.delete(guild.id);
        });

        const shouldReact = member => {
            if (react === 'both') return true;
            if (react === 'bots') return member.user.bot;
            return !member.user.bot;
        };

        const processJoin = async member => {
            const guildID = member.guild.id;
            const pendingInitialization = initializations.get(guildID);
            if (pendingInitialization) await pendingInitialization;

            let usedInvite;
            try {
                // Discord is queried for every join. These counts become the
                // comparison baseline for the next join immediately afterward.
                const currentInvites = await member.guild.invites.fetch();
                usedInvite = member.user.bot
                    ? undefined
                    : findUsedInvite(currentInvites, inviteSnapshots.get(guildID));
                inviteSnapshots.set(guildID, snapshotInvites(currentInvites));
            } catch {
                // A failed fetch cannot be used as a safe comparison baseline.
                inviteSnapshots.delete(guildID);
            }

            if (!shouldReact(member)) return;

            this.StoreOutputValue(member, 'member', cache);
            this.StoreOutputValue(member.user, 'user', cache);
            this.StoreOutputValue(member.guild, 'guild', cache);
            this.StoreOutputValue(Boolean(member.user.bot), 'isbot', cache);

            if (usedInvite) {
                this.StoreOutputValue(usedInvite, 'invite', cache);
            } else if (typeof this.ClearOutputValue === 'function') {
                this.ClearOutputValue('invite', cache);
            } else {
                this.StoreOutputValue(undefined, 'invite', cache);
            }

            await this.RunNextBlock('action', cache);
        };

        this.events.on(Events.GuildMemberAdd, member => {
            const guildID = member.guild.id;
            const previous = joinQueues.get(guildID) || Promise.resolve();
            const queued = previous
                .catch(() => {})
                .then(() => processJoin(member))
                .catch(error => {
                    console.error('[Discord App Builder] Member join event failed:', error);
                })
                .finally(() => {
                    if (joinQueues.get(guildID) === queued) joinQueues.delete(guildID);
                });

            joinQueues.set(guildID, queued);
        });
    }
};

definition.snapshotInvites = snapshotInvites;
definition.findUsedInvite = findUsedInvite;

module.exports = definition;

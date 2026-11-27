# Discord App Builder

Discord App Builder is a server-hosted visual builder for Discord bots. It uses the same browser editor, login portal, version manager, repository, command-line console, web console, and optional SSH console as Phidias, while generated applications use the Discord App Builder bot runtime.

## Install

Requirements:

- Node.js 22.13 or newer
- npm

```sh
npm ci
npm start
```

The first launch creates `config.json`. By default the builder listens on `127.0.0.1:3000` and stores projects in `projects/`. Create or reset accounts with:

```sh
npm run user:create
npm run user:reset-password -- USERNAME
```

The builder supports SQLite or MySQL for its own accounts and access controls. It can also expose its administration console over SSH. Generated Discord bots do not use an authentication broker.

## Building and exporting bots

Projects use DAB-compatible blocks and are converted to the original grouped `data/workspaces.json` format when exported. A bot ZIP contains:

- `bot.js` and `sharding.js`
- `logger.js` and `token.js`
- `blocks/`
- `data/config.json`, `data/data.json`, `data/workspaces.json`, and `data/INTENTS.txt`
- `config/server.txt` and `config/log.txt`
- `package.json` and `package-lock.json`

Normal exports never contain the Discord bot token. After extracting a normal export, create `data/token.txt`, then run:

```sh
npm ci
npm start
```

Use `npm run start:sharded` for sharded bots.

## Bot token and repository downloads

Set the bot token in the project’s **Version manager**. The value is stored as a private project secret and is never returned to the browser.

Saved RC and Prod repository archives are always stored without `data/token.txt`. A request to `/repo/<channel>/<archive>.zip` receives `data/token.txt` only when its client address passes **Repository settings → Authorized download networks**. Every other repository request and every direct project export remains tokenless. Token-bearing responses use `Cache-Control: private, no-store`.

## Versions

Saving a changed project publishes an RC ZIP. Test that revision and promote it to Prod from the Version manager. Both numbered archives and `latest.zip` are available below `/repo/`.

## Configuration console

The local console, web console, and optional SSH console support `help`, `show running-config`, `show status`, `show version`, user administration, and configuration changes. Use `copy running-config startup-config` to persist changes.

## License

Discord App Builder is licensed under the GNU General Public License v3.0. See [LICENSE](LICENSE).

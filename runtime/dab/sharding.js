'use strict'

const path = require('path')
process.chdir(__dirname)

const { installConsoleLogger } = require('./logger')
installConsoleLogger()

const { ShardingManager } = require('discord.js')
const { readBotToken } = require('./token')

async function startShards() {
  const token = readBotToken()
  const manager = new ShardingManager(path.join(__dirname, 'bot.js'), { token })
  await manager.spawn()
}

startShards().catch(error => {
  console.error('[Discord App Builder] Sharded bot failed to start:', error.message)
  process.exitCode = 1
})

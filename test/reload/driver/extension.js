'use strict'
/**
 * Test driver, loaded next to the extension by test/reload/launch.js. It uses only public commands
 * and APIs, so the extension runs as it would for anyone, with real storage: a test run started with
 * --extensionTestsPath keeps workspace state in memory, which makes a real restore impossible to test.
 *
 * It reloads the window and then restarts the extension host, and is started again each time; the
 * file "stage" says where it is. Between steps it waits for launch.js, which looks at Rex from outside.
 */
const vscode = require('vscode')
const fs = require('fs')
const path = require('path')

const DIR = process.env.REX_TABS_TEST_DIR
const file = (name) => path.join(DIR, name)
const say = (line) => fs.appendFileSync(file('driver.log'), line + '\n')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function waitFor(what, ms, cond) {
  const until = Date.now() + ms
  while (!cond()) {
    if (Date.now() > until) {
      say(`TIMEOUT waiting for ${what}`)
      return false
    }
    await sleep(100)
  }
  return true
}

/** Tell launch.js a step is done, and wait until it has had its look. */
async function handOver(step) {
  fs.writeFileSync(file(`ready${step}`), '')
  await waitFor(`launch.js after step ${step}`, 60000, () => fs.existsSync(file(`go${step}`)))
}

function dump(title) {
  say(`-- ${title}`)
  say(`   terminals: ${vscode.window.terminals.map((t) => `${JSON.stringify(t.name)}${t === vscode.window.activeTerminal ? '*' : ''}`).join(' | ') || '(none)'}`)
  for (const g of vscode.window.tabGroups.all) say(`   group ${g.viewColumn} tabs: ${g.tabs.map((t) => `${t.label}${t.isActive ? '*' : ''}`).join(' | ') || '(none)'}`)
}

async function typeInto(label) {
  const terminals = vscode.window.terminals.slice()
  for (let i = 0; i < terminals.length; i++) {
    terminals[i].sendText(`echo ${label}-${i + 1}`)
    await sleep(300)
  }
  await sleep(1500)
}

async function main() {
  if (!DIR) return
  const stage = fs.existsSync(file('stage')) ? fs.readFileSync(file('stage'), 'utf8') : '1'
  if (stage === '1') {
    fs.writeFileSync(file('driver.log'), '')
    await waitFor('the first pane\'s terminal', 30000, () => vscode.window.terminals.length >= 1)
    await sleep(1500)
    for (const n of [2, 3]) {
      await vscode.commands.executeCommand('rexTabs.client.tab.new')
      await waitFor(`${n} terminals`, 15000, () => vscode.window.terminals.length >= n)
      await sleep(800)
    }
    await sleep(1500)
    // the last terminal goes to a second editor group, as when a tab is dragged or split to the side
    await vscode.commands.executeCommand('workbench.action.moveEditorToNextGroup')
    await sleep(2000)
    // Typing in a terminal makes its pane this window's own. The first pane of a new session is nobody's until then.
    await typeInto('before-reload')
    dump('three terminals open')
    await handOver(1)
    fs.writeFileSync(file('stage'), '2')
    vscode.commands.executeCommand('workbench.action.reloadWindow')
  } else if (stage === '2') {
    fs.writeFileSync(file('stage'), '2b')
    await waitFor('the terminals to come back after the reload', 20000, () => vscode.window.terminals.length >= 3)
    await sleep(2500)
    dump('after the window reload, nothing clicked')
    await handOver(2)
    await typeInto('after-reload')
    await handOver(3)
    fs.writeFileSync(file('stage'), '3')
    vscode.commands.executeCommand('workbench.action.restartExtensionHost')
  } else if (stage === '3') {
    fs.writeFileSync(file('stage'), '3b')
    await sleep(7000)
    dump('after the extension host restart')
    await handOver(4) // nothing typed yet: launch.js looks at who owns the panes
    await typeInto('after-restart')
    dump('end')
    fs.writeFileSync(file('ready5'), '')
  }
}

exports.activate = () => {
  main().catch((err) => {
    try {
      say(`DRIVER ERROR ${err && err.stack ? err.stack : err}`)
    } catch (_) {
      // nothing more to do
    }
  })
}

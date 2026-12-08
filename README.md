# Rex Tabs for VS Code

<img src="icon.png" alt="" width="96" align="right">

Unofficial. Shows a [Rex](https://www.superlogical.com/rex) session in VS Code: each pane of the
session opens as a VS Code terminal, and the session's tabs sit in the status bar.

This is a community project. It is not affiliated with or endorsed by Superlogical, who make Rex.
It is a client for a Rex server you already run; it contains no part of Rex.

**Status: early.** It is not on the VS Code Marketplace or Open VSX yet; install it from a
[GitHub release](https://github.com/jasperchan/vscode-rex-tabs/releases). It has been run on macOS
against Rex 1.0.1 (server API revision 31). The Linux socket locations follow Rex's documentation
and have not been tried. Windows and Rex servers on other machines are not supported.

## What it does

Rex keeps sessions on its server. A session has tabs, a tab has one or more panes, and a pane holds
a terminal. Rex Tabs links a VS Code workspace to one session and then:

- lists the session in the status bar: its label, then one entry per tab, named after the program
  running in it (`1:claude  2:zsh`). A split tab shows one entry per pane (`2.1`, `2.2`). Programs
  that report their status to Rex get an icon: working, waiting for you, done, failed;
- opens a pane as a VS Code terminal in the editor area when you click its entry, or brings that
  terminal to the front if it is already open;
- makes a new tab with the `+` entry or **Rex: New Tab**;
- reopens, when the window comes back, the panes it was showing, in the editor groups they were in,
  unless they were closed in Rex in the meantime;
- closes the VS Code terminal of a pane that ends in Rex, whether its program exited or another
  client closed it.

Closing a pane's VS Code terminal only stops showing it. The pane and its program keep running in
Rex, and its entry stays in the status bar. **Rex: Close the Focused Pane** closes it for real.

## What it does on your machine

- It connects to the local Rex server's Unix socket. Everything you type in a pane's terminal and
  everything the pane prints passes through that socket.
- It starts no program and opens no network connection.
- It creates a Rex session or tab only when you ask, or when `rexTabs.autoLink` is on and the
  workspace has no session yet.
- It declines requests from other Rex clients to perform actions, such as `rex open`.
- It is disabled in workspaces you have not trusted.

## One size per pane

In Rex a pane has one size for every client that shows it, set by the client that owns it. Rex Tabs
takes a pane for this window when you open it from the status bar, make it with New Tab, or type in
it. A pane that was only reopened asks for the window's size and gets it if no other client owns
the pane. While another client owns the pane at a smaller size, its terminal here is drawn at that
size; typing in it takes it back. VS Code cannot draw a terminal larger than its tab, so a pane
owned by a larger client can look wrongly wrapped until you type in it.

## Requirements

- Rex 1.0.1 or newer, with its server running on this machine
- VS Code 1.80 or newer

## Install

Download `rex-tabs-<version>.vsix` from the
[latest release](https://github.com/jasperchan/vscode-rex-tabs/releases/latest), then:

```sh
code --install-extension rex-tabs-<version>.vsix
```

or use **Extensions: Install from VSIX…** in the Command Palette. Then run
**Rex: Link Workspace to a Rex Session…**. Each release also carries a `.sha256` file for the package.

To run it from source instead:

```sh
git clone https://github.com/jasperchan/vscode-rex-tabs
code --extensionDevelopmentPath="$PWD/vscode-rex-tabs" path/to/a/project
```

## Commands

| Command | What it does |
| --- | --- |
| Rex: Link Workspace to a Rex Session… | Pick the session for this workspace, or create one |
| Rex: Unlink Workspace from Its Rex Session | Stop showing the session; it keeps running in Rex |
| Rex: New Tab | Create a tab in the session and open its pane here |
| Rex: Open a Pane… | Open or focus one of the session's panes |
| Rex: Close the Focused Pane | Close the pane in Rex and end its program |
| Rex: Session Actions… | The menu behind the session's status bar entry |
| Rex: Reconnect | Connect to the Rex server again now |
| Rex: Show Log | Open the extension's log |

The extension also offers a terminal profile named **Rex**: a new terminal made with it is a new
tab in the linked session.

## Settings

| Setting | Default | |
| --- | --- | --- |
| `rexTabs.enabled` | `true` | Show the linked session in this window |
| `rexTabs.autoLink` | `off` | `on` links a workspace to the session named after its folder, creating it if there is none. If a session has that name but none of its panes is in the folder, you are asked first |
| `rexTabs.sessionLabel` | `${workspaceFolderBasename}` | Label for sessions the extension creates. `${parentFolderBasename}` is also available |
| `rexTabs.restorePanes` | `true` | Reopen the panes a window was showing |
| `rexTabs.paneLocation` | `editor` | `editor` or `panel`: where a pane's terminal opens |
| `rexTabs.serverSocket` | empty | The Rex server's socket, if it is not at the default location. User settings only |

## Known limits

- A program in a pane sees Rex's environment, not VS Code's (`TERM_PROGRAM` is `rex`), so tools
  that look for VS Code's own terminal do not find it.
- Editor group sizes and split directions are not restored, only which group a terminal was in.
- Whether a program is started again after the Rex server restarts is up to Rex, not this extension.

## Development

Plain JavaScript, no runtime dependencies, no build step. `extension.js` is everything that touches VS
Code, `core.js` is logic that needs neither VS Code nor Rex, and `rexlink.js` is the client for the
Rex server. `PROTOCOL-NOTES.md` records the server behaviour the client relies on, as observed.

```sh
node test/core-unit.js        # logic
node test/rexlink-unit.js     # the Rex client, against a mock server
node test/host/launch.js      # inside VS Code, against the local Rex server
node test/reload/launch.js    # window reload and extension host restart, with real storage
```

The last two open a throwaway VS Code profile and need a running Rex server; they create and
remove their own sessions. `VSCODE_BIN` sets the editor binary (default: the macOS app).

Packaging uses the official `vsce` tool, the only development dependency (Node 22 or newer):

```sh
npm ci --ignore-scripts
npm run package               # writes rex-tabs-<version>.vsix
```

Every push runs the unit tests on Linux and macOS and builds the package. Pushing a tag that
matches the version in `package.json` (`v0.3.0`) publishes that package as a GitHub release.

## Credits and licence

MIT, see [LICENSE](LICENSE). The Rex client follows two MIT-licensed community projects,
[claude-code-sessions-manager](https://github.com/tult98/claude-code-sessions-manager) and
[rexattach](https://github.com/Clete2/rexattach); their notices are in
[THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).

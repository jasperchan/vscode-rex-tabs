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
  that report their status to Rex get an icon: working, waiting for you, done, failed. A pane whose
  terminal rang its bell shows a bell until you bring its terminal to the front or type in it, and
  a pane whose program reports its progress shows the percentage;
- opens a pane as a VS Code terminal in the editor area when you click its entry, or brings that
  terminal to the front if it is already open;
- makes a new tab with the `+` entry or **Rex: New Tab**;
- reopens, when the window comes back, the panes it was showing, in the editor groups they were in,
  unless they were closed in Rex in the meantime;
- shows a VS Code notification when a program in a pane this window owns asks for one, with a
  button that brings the pane to the front;
- closes the VS Code terminal of a pane that ends in Rex, whether its program exited or another
  client closed it.

Closing a pane's VS Code terminal only stops showing it. The pane and its program keep running in
Rex, and its entry stays in the status bar. **Rex: Close the Focused Pane** closes it for real.

## What it does on your machine

- It connects to the local Rex server's Unix socket. Everything you type in a pane's terminal and
  everything the pane prints passes through that socket.
- It starts no program of its own and opens no network connection.
- It creates a Rex session or tab only when you ask, or when `rexTabs.autoLink` is on and the
  workspace has no session yet.
- It tells the Rex server its name, `vscode:<folder>`, and the one action it offers to other Rex
  clients: opening a link or a file, which is what `rex open` asks for. It performs that action
  only while `rexTabs.remoteControl` is on. That setting is off by default, and while it is off
  every request is refused. See [`rex open` and the `code` command](#rex-open-and-the-code-command).
- In the panes it creates it sets one environment variable, `CLAUDE_CODE_AUTO_CONNECT_IDE=true`,
  and by default only when the Claude Code extension is installed. See
  [Coding assistants](#coding-assistants).
- It shows the notifications that programs in your panes ask for (`rexTabs.notifications`, on by
  default), as VS Code notifications. It plays no sound, and it writes nothing to the clipboard
  itself.
- It is disabled in workspaces you have not trusted.

## One size and one owner per pane

In Rex a pane has one size for every client that shows it, set by the client that owns it. The
owner is also the client Rex asks when a program in the pane wants something from a client, as
`rex open` does. Rex Tabs takes a pane for this window when you open it from the status bar, make
it with New Tab, or type in it.

It also takes a pane that no client owns, in two cases: when the window reopens or reattaches a
pane that was its own before (after a window reload, a restart of the extension, or a lost
connection), and when you switch to the pane's terminal in this window. A pane that another client
owns is never taken that way, only by typing in it or clicking its entry. A pane nobody owns that
the window opens in front by itself, such as the first pane of a session it has just been linked
to, stays nobody's until you type in it or switch to it from another terminal.

When a pane's owner goes away, Rex itself passes the pane on, to the client that claimed it most
recently among those still connected. So a pane that another client used before this window did
is that client's again after this window reloads or loses its connection, as long as that client,
the Rex app for one, is still connected. Rex Tabs leaves the pane there until you type in its
terminal or click its entry. Only a pane that no other connected client has a claim on is nobody's
then, and comes back to the window by itself.

A pane that was only reopened asks for the window's size and gets it if no other client owns the
pane. While another client owns the pane at a smaller size, its terminal here is drawn at that
size; typing in it takes it back. VS Code cannot draw a terminal larger than its tab, so a pane
owned by a larger client can look wrongly wrapped until you type in it.

## Heavy output

VS Code's emulator draws a pane's output, and a program can print faster than it draws. Rex Tabs
keeps the two in step, in the window that owns the pane:

- While the window is visible, at most about 4 MiB of output waits inside VS Code. Past that, Rex
  Tabs stops reading the pane's output, and Rex makes the program wait, as a terminal normally
  does. Nothing is lost, and the program runs no faster than the window can draw.
- When the window cannot keep up at all, as a minimised window cannot, the program is not made to
  wait for it. The pane prints `[rex] output is arriving faster than this window draws it; skipping
  ahead…` once, leaves out what follows, and repaints the pane from Rex when the window has caught
  up. The pane's history in Rex is complete either way.
- A window that only shows a pane, which another client owns or nobody does, skips ahead in the
  same way instead of making the program wait.

When a pane is opened, Rex Tabs fetches only as much of its history as VS Code keeps
(`terminal.integrated.scrollback`, 1,000 lines by default). That more than halves the time a pane
with a long history takes to open.

## Coding assistants

### Claude Code

With Claude Code's VS Code extension, `claude` in a terminal talks to the editor: its changes open
in VS Code's diff viewer, and the editor's selection and the active file go into your prompts. In
VS Code's own terminal the two find each other without help. A Rex pane is not VS Code's terminal,
so Rex Tabs starts the panes it creates with `CLAUDE_CODE_AUTO_CONNECT_IDE=true`, the variable
Claude Code documents for this case.

- `rexTabs.claudeCode.autoConnect` decides. `auto`, the default, sets the variable only when the
  Claude Code extension is installed and enabled in this VS Code. `on` always sets it and `off`
  never does. It is set only when the workspace folder is on this computer.
- Claude Code then connects if its extension is active in the window, the pane's directory is
  inside one of the window's folders, only one VS Code window has that directory open, and
  `claude` and the extension use the same `CLAUDE_CONFIG_DIR`. `/status` in Claude Code says
  whether the IDE is connected.
- A connected Claude Code sends the editor's selection and the active file's path with each
  prompt. The Claude Code extension's settings `claudeCode.attachSelection` and
  `claudeCode.attachOpenFile` control that.
- One Claude Code session is connected to a window at a time. The one that connected last has it.
- The variable overrides Claude Code's own auto-connect setting inside these panes, and Rex keeps
  it with the pane, also when the pane is later used from the Rex app. Claude Code's documentation
  says you can still overrule it with `"env": {"CLAUDE_CODE_AUTO_CONNECT_IDE": "false"}` in its
  settings file.
- Panes that Rex Tabs did not create do not have the variable: those made by the Rex app or the
  `rex` command, splits, and panes made before version 0.4.0. In one of those, run `/ide` and
  choose "Yes, connect at startup", or turn on "Auto-connect to IDE (external terminal)" in
  `/config`, or start `claude --ide`.

### Codex

Codex needs nothing from VS Code, and Rex Tabs passes it nothing. Codex recognises a Rex terminal
by `TERM_PROGRAM=rex`, which Rex sets itself.

- Codex reports its state to Rex, so it shows as the icon of the pane's status bar entry.
- When Codex wants your attention it rings the terminal's bell, unless you have set it to notify
  another way. The pane's entry shows a bell until you bring its terminal to the front or type in
  it. A pane that another Rex client owns gets no bell here: it is in use there.
- Its copy command reaches your clipboard through VS Code's terminal, while the pane is open here.
- `/ide on` works only if Codex's own VS Code extension is listening for it. On the machine this
  was checked on it was not, in a Rex pane and in VS Code's own terminal alike. Rex Tabs has no
  part in that connection beyond starting panes in the workspace folder.
- Images need `terminal.integrated.enableImages` and GPU rendering in VS Code.

### What these statements rest on

They were checked against Rex server 1.0.1 (API revision 31), VS Code 1.143.1, Claude Code 2.1.337
and Codex 0.174.0; both assistants change quickly. Two things were observed: the variable reaches
the programs of a pane Rex Tabs creates, and a status report in the form Codex prints shows as the
pane's icon. What Claude Code and Codex themselves do was read from their documentation and code:
neither was run in a Rex pane for this.

## `rex open` and the `code` command

`rex open <link or file>`, run in a pane, asks the client that owns the pane to open it. When that
client is a VS Code window with Rex Tabs:

- With `rexTabs.remoteControl` off, which is the default, the request is refused. `rex open` prints
  "Rex Tabs in VS Code is not accepting actions. Turn on Remote Control in VS Code's settings
  (rexTabs.remoteControl)." and exits with status 1. VS Code offers, once per window, to turn the
  setting on; run the command again afterwards. Rex does not try another client after a refusal.
- With it on, Rex Tabs serves programs that run as your user on this computer, and nobody else:
  - an `http`, `https` or `mailto` link goes to VS Code's own link opener, which asks first for a
    web domain you have not trusted. `rex open` succeeds as soon as the link is handed over, so it
    does not learn if you then cancel;
  - a file on this computer opens in this window's editor. Any existing file can be opened,
    inside the workspace or not. A missing file or a folder is an error;
  - every other kind of link is refused with a message, such as `ssh:` or `vscode:`, and so is a
    file on another computer;
  - no more than ten requests are performed in ten seconds, and no more than three links may be
    waiting at a time for VS Code to open them, which is where a link waits while VS Code asks
    you about its domain. A request beyond that is refused with a message.
- The request goes to the window that owns the pane: see
  [One size and one owner per pane](#one-size-and-one-owner-per-pane). If another client owns the
  pane, such as the Rex app, that client gets the request and its answer is final.
- To aim at a window, name it: `rex -C vscode:<folder> open notes.md`. The window's name is
  `vscode:` and the folder's name, with spaces and the characters a shell treats specially each
  replaced by `-`, and cut to 48 characters. `rex client ls` lists the names, and
  `rex -C vscode:<folder> actions` shows what a window offers. When a window has lost its
  connection to Rex and made a new one, Rex goes on listing the old one for about a minute, and
  the name is refused as ambiguous for that time. The message shows the end of each client's ID,
  which `-C` takes as well.
- `code <file>` works in a pane as it does in any terminal outside VS Code. It opens the file in
  the window that has the file's folder open, otherwise in the window that was last active. It
  cannot be aimed at one window; `rex open <file>` can. On Linux, with VS Code's
  `window.openFilesInNewWindow` set to `default` instead of `off`, which is what VS Code ships
  with, `code <file>` opens a new window, because a pane is not VS Code's own terminal.
- On macOS, Rex 1.0.1 leaves `BROWSER` unset in a pane, so a program that opens a web page uses
  the system's opener and nothing passes through Rex Tabs. On Linux, Rex's changelog says its
  terminals get `BROWSER=rex-open`. Such pages then arrive as `rex open` requests and need Remote
  Control. That has not been tried.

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
| `rexTabs.notifications` | `true` | Show a VS Code notification when a program in a pane this window owns asks for one (OSC 9 or OSC 777). Not shown while that pane's terminal is the one in front in the focused window. User settings only |
| `rexTabs.remoteControl` | `false` | Let programs that run as your user on this computer open web and mail links, and files on this computer, through this window, as `rex open` does. Every other request is refused. User settings only |
| `rexTabs.claudeCode.autoConnect` | `auto` | `auto`, `on` or `off`: whether the panes Rex Tabs creates start with `CLAUDE_CODE_AUTO_CONNECT_IDE=true`. `auto` sets it only when the Claude Code extension is installed. User settings only |
| `rexTabs.serverSocket` | empty | The Rex server's socket, if it is not at the default location. User settings only |

## Known limits

Most of these follow from two facts: the Rex server starts a pane's program, not VS Code, and VS
Code's own terminal emulator draws the pane.

- A program in a pane sees Rex's environment, not VS Code's. `TERM_PROGRAM` is `rex`, and Rex sets
  it whatever a client asks for. So nothing that looks for VS Code's own terminal finds it: Claude
  Code's `/terminal-setup`, VS Code's shell integration with its command marks, and any tool that
  checks for `TERM_PROGRAM=vscode`.
- A pane's environment is fixed when the pane is made. Rex Tabs cannot add the Claude Code variable
  to a pane that exists, or to one made by the Rex app, the `rex` command or a split.
- Claude Code connects to the VS Code window that has the pane's directory open. If two windows
  have it open, Claude Code cannot be told which one to use.
- `rex open` reaches this window only for a pane it owns. A pane nobody owns sends the request to
  the Rex app if exactly one is connected, and fails otherwise. A pane that another connected
  client used before this window did goes back to that client when the window reloads; see
  [One size and one owner per pane](#one-size-and-one-owner-per-pane).
- A pane's terminal in the editor area counts as looked at while it is the tab in front in the
  editor group you are working in, in the focused window. A terminal that shows in another group
  beside the file you are editing does not count: its notifications are shown and its bell is
  marked. VS Code does not tell an extension whether the terminal panel is open, so a terminal in
  the panel counts only for five seconds after you typed in it. At other times its bell is marked
  and its notifications are shown even if you are looking at it, and its bell mark stays until you
  type in it or click its entry.
- A bell marks a pane's entry unless another Rex client owns the pane, and the mark goes when
  another client takes the pane.
- A progress mark stays until the program removes it, the pane's own program exits, or the
  connection to Rex is lost. A program that is killed halfway leaves its last report on the entry.
- The input boxes and pick lists that Rex's configuration file can show do not appear in VS Code.
  Rex sends them to its own apps only.
- A notification is a VS Code notification, seen only while VS Code is in view. VS Code gives an
  extension no desktop notification, no bell sound and no mark on a terminal's own tab; the bell
  and the progress are therefore shown in the status bar. The Rex app on the same computer may show
  a notification of its own for the same request.
- What VS Code's emulator decides stays as VS Code has it. Inline images need
  `terminal.integrated.enableImages`, which is off by default, and GPU rendering. The detailed key
  reports that let a program tell Shift+Enter from Enter depend on
  `terminal.integrated.enableKittyKeyboardProtocol`, which is on by default in VS Code 1.143. A
  link of the form `file://hostname/path` does not open in the editor. A program that reads the
  mouse in the old, non-SGR way gets no mouse.
- Only an absolute file path printed in a pane opens the right file when clicked. For a relative
  path VS Code searches the workspace, because it does not know the pane's directory.
- A program cannot read your clipboard through a pane. Rex Tabs drops the answer on purpose.
- A file on another computer is not fetched: `rex open` for one is refused.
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

The Rex app attaches to every session by itself, the test sessions included. So the suites feed
bells, progress reports and notifications to the extension directly instead of ringing or printing
them in a terminal, and they aim `rex open` at the test window with `-C`. Two variables add the
checks that can make the Rex app on the same computer react: `REX_TABS_TEST_LIVE_EVENTS=1` rings a
real bell and prints real progress and notification sequences, and `REX_TABS_TEST_OWNER_ROUTE=1`
runs `rex open` without `-C`, so that Rex picks the pane's owner.

Packaging uses the official `vsce` tool, the only development dependency (Node 22 or newer):

```sh
npm ci --ignore-scripts
npm run package               # writes rex-tabs-<version>.vsix
```

Every push runs the unit tests on Linux and macOS and builds the package. Pushing a tag that
matches the version in `package.json` (`v0.4.0`) publishes that package as a GitHub release and
then sends the same file to the Visual Studio Marketplace and to Open VSX.

## Credits and licence

MIT, see [LICENSE](LICENSE). The Rex client follows two MIT-licensed community projects,
[claude-code-sessions-manager](https://github.com/tult98/claude-code-sessions-manager) and
[rexattach](https://github.com/Clete2/rexattach); their notices are in
[THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).

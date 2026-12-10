# Rex Tabs for VS Code

<img src="icon.png" alt="" width="96" align="right">

Unofficial. Shows a [Rex](https://www.superlogical.com/rex) session in VS Code: its tabs open as
VS Code terminals and are listed in the status bar.

![One Rex session shown in Rex and in VS Code at the same time: a command typed in VS Code runs in the Rex pane, a tab made from the command palette appears in Rex, and a tab started or closed in Rex appears or closes in VS Code.](media/demo.gif)

This is a community project. It is not affiliated with or endorsed by Superlogical, who make Rex.
It is a client for a Rex server you already run; it contains no part of Rex.

**Status: early.** It is on the
[Visual Studio Marketplace](https://marketplace.visualstudio.com/items?itemName=jasperchan.rex-tabs)
and on [Open VSX](https://open-vsx.org/extension/jasperchan/rex-tabs). It has been run on macOS
against Rex 1.0.1 (server API revision 31). The Linux socket locations follow Rex's documentation
and have not been tried. Windows and Rex servers on other machines are not supported.

## What it does

Rex keeps sessions on its server. A session has tabs, a tab has one or more panes, and a pane is
one terminal program running in Rex. Rex Tabs links a VS Code workspace to one session and then:

- lists the session in the status bar: its label, then one entry per tab, named after the program
  running in it (`1:claude  2:zsh`). A split tab shows one entry per pane (`2.1`, `2.2`). Programs
  that report their status to Rex get an icon: working, waiting for you, done, failed. A pane whose
  bell rang shows a bell until you bring its terminal to the front or type in it, and
  a pane whose program reports its progress shows the percentage;
- opens a pane as a VS Code terminal in the editor area when you click its entry, or brings that
  terminal to the front if it is already open;
- makes a new tab with the `+` entry or **Rex: New Tab**;
- reopens, when the window comes back, the panes it was showing, in the editor groups they were in,
  unless they were closed in Rex in the meantime;
- shows a VS Code notification when a program in a pane this window owns asks for one, with a
  button that brings the pane's terminal to the front;
- closes the VS Code terminal of a pane that ends in Rex, whether its program exited or another
  client closed it.

Closing a pane's VS Code terminal only stops showing it. The pane and its program keep running in
Rex, and its entry stays in the status bar. **Rex: Close Pane** closes it for real.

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
`rex open` does. Rex Tabs takes a pane for this window, whoever owns it, when you use it here:

- you open it from the status bar or with a command (Go to Anything, Show Next Tab, Go to Tab), or
  make it with New Tab or a split;
- you type in it;
- you put the focus on it: you switch to its terminal's tab, click into it from a file or from
  another terminal, or come back to the VS Code window with it in front.

Putting the focus on a pane counts only while the VS Code window has the focus, and only when you
moved it. A pane whose terminal the window opens or brings to the front by itself, as when it
restores its panes after a reload, is not taken from another client, and neither is the pane of the
terminal VS Code turns to when one of its tabs or a terminal closes. Such a pane is taken when you
turn to it again or type in it. For a terminal in the bottom panel VS Code does not say whether it
has the focus, so switching to it counts and coming back to the window does not.

Rex Tabs also takes a pane that no client owns, without your using it: when the window reopens or
reattaches a pane that was its own before (after a window reload, a restart of the extension, or a
lost connection), and when the pane's terminal becomes VS Code's active terminal. A pane nobody
owns that the window opens in front by itself, such as the first pane of a session it has just been
linked to, stays nobody's until you use it here in one of the ways above.

When a pane's owner goes away, Rex itself passes the pane on, to the client that claimed it most
recently among those still connected. So a pane that another client used before this window did
is that client's again after this window reloads or loses its connection, as long as that client,
the Rex app for one, is still connected. Rex Tabs leaves the pane there until you use it here again
in one of the ways above. Only a pane that no other connected client has a claim on is nobody's
then, and comes back to the window by itself.

A pane that was only reopened asks for the window's size and gets it if no other client owns the
pane. While another client owns the pane at a smaller size, its terminal here is drawn at that
size; using it here takes it back. VS Code cannot draw a terminal larger than its tab, so a pane
owned by a larger client can look wrongly wrapped until you use it here.

## Heavy output

VS Code's emulator draws a pane's output, and a program can print faster than it draws. Rex Tabs
keeps the two in step, in the window that owns the pane:

- While the window is visible, at most about 4 MiB of output waits inside VS Code. Past that, Rex
  Tabs stops reading the pane's output, and Rex makes the program wait, as a terminal normally
  does. Nothing is lost, and the program runs no faster than the window can draw.
- When the window cannot keep up at all, as a minimised window cannot, the program is not made to
  wait for it. The pane's terminal shows `[rex] output is arriving faster than this window draws
  it; skipping ahead…` once, leaves out what follows, and is painted again from Rex when the window
  has caught up. The pane's history in Rex is complete either way.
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
  `rex` command, the splits made there, and panes made before version 0.4.0. In one of those, run `/ide` and
  choose "Yes, connect at startup", or turn on "Auto-connect to IDE (external terminal)" in
  `/config`, or start `claude --ide`.

### Codex

Codex needs nothing from VS Code, and Rex Tabs passes it nothing. Codex recognises a Rex pane
by `TERM_PROGRAM=rex`, which Rex sets itself.

- Codex reports its state to Rex, so it shows as the icon of the pane's status bar entry.
- When Codex wants your attention it rings the terminal's bell, unless you have set it to notify
  another way. The pane's entry shows a bell until you bring its terminal to the front or type in
  it. A pane that another Rex client owns gets no bell here: it is in use there.
- Its copy command reaches your clipboard through VS Code's terminal, while the pane is open here.
- `/ide` does not depend on the terminal Codex runs in. Codex connects to a socket in its own
  folder, `~/.codex/ipc/ipc.sock`, and asks whatever answers there for the context of the
  directory it was started in. When nothing is listening on that socket it says "IDE context could
  not be enabled", in a Rex pane and in VS Code's own terminal alike; on the machine this was
  checked on, nothing was, with Codex's VS Code extension installed and running. Rex Tabs has no
  part in that connection beyond starting panes in the workspace folder. Codex's issue 24514
  tracks the message.
- Images need `terminal.integrated.enableImages` and GPU rendering in VS Code.

### What these statements rest on

They were checked against Rex server 1.0.1 (API revision 31), VS Code 1.150.0, Claude Code 2.1.337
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
  panes get `BROWSER=rex-open`. Such pages then arrive as `rex open` requests and need Remote
  Control. That has not been tried.

## Requirements

- Rex 1.0.1 or newer, with its server running on this machine
- VS Code 1.80 or newer

## Install

Search for **Rex Tabs** in VS Code's Extensions view, or run:

```sh
code --install-extension jasperchan.rex-tabs
```

Then run **Rex: Link Workspace to a Rex Session…**. Editors that use Open VSX find it there under
the same name.

The same package is attached to each
[GitHub release](https://github.com/jasperchan/vscode-rex-tabs/releases/latest) as
`rex-tabs-<version>.vsix`, with a `.sha256` file for it. To install that file, run
`code --install-extension rex-tabs-<version>.vsix` or use **Extensions: Install from VSIX…** in the
Command Palette. Current versions of VS Code leave a copy installed from a file at its version
instead of updating it.

To run it from source instead:

```sh
git clone https://github.com/jasperchan/vscode-rex-tabs
code --extensionDevelopmentPath="$PWD/vscode-rex-tabs" path/to/a/project
```

## Commands

What Rex has an action for carries Rex's name for it and Rex's title, so that nothing is called
one thing in the Rex app and another here. The first column is the title in the Command Palette;
the command's ID is `rexTabs.` and the name in the second column.

| Command | Rex's name | What it does |
| --- | --- | --- |
| Rex: New Tab | `client.tab.new` | Create a tab in the session and open it here |
| Rex: Show Next Tab, Rex: Show Previous Tab | `client.tab.next`, `client.tab.previous` | Show the tab after or before the one in front, going round at the ends |
| Rex: Go to Tab | `client.tab.goto` | Show the tab whose number a key binding gives as `index`; -1 is the last. Without a number it is Go to Anything |
| Rex: Go to Anything… | `pane.go_to` | Pick one of the session's tabs to show, or make a new tab |
| Rex: Focus Next Pane, Rex: Focus Previous Pane | `pane.focus_next`, `pane.focus_previous` | In a tab that is split, show its next or previous pane |
| Rex: Split Pane Right, Rex: Split Pane Down, Rex: Split Pane Left, Rex: Split Pane Up | `pane.split.right` and so on | Make a pane on that side of the focused one, in the same tab, and open it here |
| Rex: Split Pane | `pane.split` | The same, with the side given by a key binding as `direction`. Left out of the Command Palette |
| Rex: Split Pane Best Fit | `pane.split.auto` | A split to the right here: a VS Code window has no pane shape to fit |
| Rex: Close Pane | `pane.close` | Close the focused pane in Rex and end its program, after asking |
| Rex: Clear Terminal | `com.superlogical.terminal.clear` | Empty the focused pane's screen and the history Rex keeps for it |

These are the extension's own, for which Rex has no action:

| Command | ID | What it does |
| --- | --- | --- |
| Rex: Link Workspace to a Rex Session… | `rexTabs.link` | Pick the session for this workspace, or create one |
| Rex: Unlink Workspace from Its Rex Session | `rexTabs.unlink` | Stop showing the session; it keeps running in Rex |
| Rex: Run Action… | `rexTabs.runAction` | Run an action of the Rex server or of your `init.lua` by name |
| Rex: Session Actions… | `rexTabs.menu` | The menu behind the session's status bar entry |
| Rex: Reconnect | `rexTabs.reconnect` | Connect to the Rex server again now |
| Rex: Show Log | `rexTabs.showLog` | Open the extension's log |

The extension also offers a terminal profile named **Rex**: a new terminal made with it is a new
tab in the linked session.

The words are the Rex app's too. A session has tabs, and a tab has one pane until you split it. Rex
Tabs opens each pane as a VS Code terminal, so a Rex tab is one VS Code tab, and a split Rex tab is
one for each of its panes, numbered 2.1 and 2.2 in the status bar. When a tab with several panes
is asked for, by Show Next Tab or Go to Tab, the pane shown is the one this window showed last.

A pane split off one in the editor area opens in a new editor group on that side of the group in
front. One split off a pane in the terminal panel opens beside it there from VS Code 1.146 on, and
as a panel terminal of its own before that.

### Workspaces with several folders

A multi-root workspace is linked to one Rex session, named after its first folder. A tab can start
in any of the folders:

- **New Tab** asks which, with the folder you are working in first. That is the folder of the Rex
  pane the focus is on, or else of the file in the active editor.
- **Go to Anything…** lists a New Tab entry for each folder.
- A key binding can name the folder and skip the question, by the folder's name, its path, or its
  place counted from 1: `{ "key": "…", "command": "rexTabs.client.tab.new", "args": { "folder": "api" } }`.
- A split starts in the folder its pane is in.
- A terminal made with the **Rex** profile starts in the folder you are working in, or in the first
  one when nothing says which that is. Where VS Code asks for a folder itself, as New Terminal does
  when Rex is the default profile, its answer does not reach an extension's profile.

With one folder, tabs and splits start in it.

## Keyboard shortcuts

Rex Tabs sets no keys. Give any of its commands a key in VS Code's **Keyboard Shortcuts** editor,
or in `keybindings.json`. A key you have bound in Rex's `init.lua` with
`rex.bind("ctrl+b>c", "client.tab.new")` is the same name here behind `rexTabs.`:

```jsonc
[
  { "key": "ctrl+b c", "command": "rexTabs.client.tab.new", "when": "terminalFocus && rexTabs.tabActive" },
  { "key": "ctrl+b n", "command": "rexTabs.client.tab.next", "when": "terminalFocus && rexTabs.tabActive" },
  { "key": "ctrl+b p", "command": "rexTabs.client.tab.previous", "when": "terminalFocus && rexTabs.tabActive" },
  { "key": "ctrl+b 1", "command": "rexTabs.client.tab.goto", "args": { "index": 1 }, "when": "terminalFocus && rexTabs.tabActive" },
  { "key": "ctrl+b shift+\\", "command": "rexTabs.pane.split.right", "when": "terminalFocus && rexTabs.tabActive" },
  { "key": "ctrl+b -", "command": "rexTabs.pane.split.down", "when": "terminalFocus && rexTabs.tabActive" },
  { "key": "ctrl+b o", "command": "rexTabs.pane.focus_next", "when": "terminalFocus && rexTabs.tabActive" },
  { "key": "shift+cmd+j", "command": "rexTabs.pane.go_to" },
  // Ctrl+B twice sends one Ctrl+B to the program, since the first no longer reaches it.
  { "key": "ctrl+b ctrl+b", "command": "workbench.action.terminal.sendSequence", "args": { "text": "\u0002" }, "when": "terminalFocus && rexTabs.tabActive" }
]
```

The commands are `rexTabs.client.tab.new`, `rexTabs.client.tab.next`, `rexTabs.client.tab.previous`,
`rexTabs.client.tab.goto`, `rexTabs.pane.go_to`, `rexTabs.pane.focus_next`,
`rexTabs.pane.focus_previous`, `rexTabs.pane.split.right`, `rexTabs.pane.split.down`,
`rexTabs.pane.split.left`, `rexTabs.pane.split.up`, `rexTabs.pane.split`, `rexTabs.pane.split.auto`,
`rexTabs.pane.close`,
`rexTabs.com.superlogical.terminal.clear`, `rexTabs.runAction`, `rexTabs.menu`, `rexTabs.link`,
`rexTabs.unlink`, `rexTabs.reconnect` and `rexTabs.showLog`. The Keyboard Shortcuts editor cannot
give a command an argument, so "Go to Tab" is also there for each of the first nine tabs, as
`rexTabs.client.tab.goto.1` to `rexTabs.client.tab.goto.9`. Those nine are left out of the Command
Palette.

Two conditions are there for `when`: `rexTabs.tabActive`, the window's active terminal shows a Rex
tab, and `rexTabs.linked`, the workspace is showing a Rex session. With VS Code's own
`terminalFocus`, the first one says that the keys are going to Rex, so a binding like the ones
above leaves every other terminal alone.

A key pressed in a terminal goes to the program in it unless VS Code keeps it. It keeps:

- two keys in a row bound to a command, such as `ctrl+b c`, while
  `terminal.integrated.allowChords` is on, which is its default. The first of the two then never
  reaches the program;
- a key bound to a command, with Cmd held, on macOS;
- a key bound to a command that `terminal.integrated.commandsToSkipShell` lists. Rex Tabs puts all
  its commands into that setting's default, so a key you give one of them works in a pane. A list
  you have set yourself replaces the default, and so can another extension that sets one: then
  add the commands you bind to the setting.

The last two do not hold while `terminal.integrated.sendKeybindingsToShell` is on. It is off by
default.

**Rex: Run Action…** runs an action the Rex server has: one that your `init.lua` defines with
`rex.action`, or one of the terminal's own, such as `com.superlogical.terminal.clear`. From the
Command Palette it lists them. A key binding names the action, and may pass arguments to one of
your own:

```jsonc
{ "key": "ctrl+b l", "command": "rexTabs.runAction", "args": { "action": "dev_layout", "args": { "wide": true } }, "when": "terminalFocus && rexTabs.tabActive" }
```

An action applies to the pane the active terminal shows. When the active terminal shows no Rex
pane, one of the terminal's own actions is not run, and a message says so. One of your `init.lua`
actions still runs, for the session: Rex then gives it the pane that has the focus in Rex, which
Rex Tabs never moves and which need not be open in this window. Keep `rexTabs.tabActive` in the
`when` of an action that works on its pane.

Run Action also takes the Rex app's names from the table above and does what the command of that
name does. What one of your actions asks the client to do with `rex.client.queue` is performed the
same way, in order, as far as it is one of these. The Rex app's other actions, such as its settings
and its copy mode, have no counterpart in VS Code.

A command acts on the pane whose terminal is the active one. Right after a command that shows a
pane, VS Code has not made that terminal the active one yet, so for the next three seconds the
pane just asked for counts instead: New Tab followed at once by Split Pane Right, bound to one key
or queued by one of your actions, splits the new tab.

The key bindings in `init.lua` (`rex.bind`) work in the Rex app only. VS Code lets an extension
add key bindings in its manifest and nowhere else, so Rex Tabs cannot follow that file: bind the
same keys in VS Code.

What this section rests on: the rules for keys in a terminal were read from VS Code 1.150, and the
bindings above were not pressed in a test. The commands themselves were run in a VS Code window
against a Rex server. No `init.lua` action was: how arguments reach one, and what it hands back
with `rex.client.queue`, was read from Rex's description of its API and tried with a made-up
answer.

## Settings

| Setting | Default | |
| --- | --- | --- |
| `rexTabs.enabled` | `true` | Show the linked session in this window |
| `rexTabs.autoLink` | `off` | `on` links a workspace to the session named after its folder, creating it if there is none. If a session has that name but none of its panes is in the workspace, you are asked first |
| `rexTabs.sessionLabel` | `${workspaceFolderBasename}` | Label for sessions the extension creates. `${parentFolderBasename}` is also available |
| `rexTabs.restoreTabs` | `true` | Reopen the Rex tabs a window was showing |
| `rexTabs.tabLocation` | `editor` | `editor` or `panel`: where a Rex tab's terminal opens |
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
  to a pane that exists, or to one made by the Rex app or the `rex` command.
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
them in a pane, and they aim `rex open` at the test window with `-C`. Two variables add the
checks that can make the Rex app on the same computer react: `REX_TABS_TEST_LIVE_EVENTS=1` rings a
real bell and prints real progress and notification sequences, and `REX_TABS_TEST_OWNER_ROUTE=1`
runs `rex open` without `-C`, so that Rex picks the pane's owner.

Packaging uses the official `vsce` tool. It and `ovsx`, which sends the package to Open VSX, are the development dependencies (Node 22 or newer):

```sh
npm ci --ignore-scripts
npm run package               # writes rex-tabs-<version>.vsix
```

Every push runs the unit tests on Linux and macOS and builds the package. Pushing a tag that
matches the version in `package.json` (`v0.5.1`) publishes that package as a GitHub release and
then sends the same file to the Visual Studio Marketplace and to Open VSX.

## Credits and licence

MIT, see [LICENSE](LICENSE). The Rex client follows two MIT-licensed community projects,
[claude-code-sessions-manager](https://github.com/tult98/claude-code-sessions-manager) and
[rexattach](https://github.com/Clete2/rexattach); their notices are in
[THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).

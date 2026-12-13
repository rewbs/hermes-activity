# Hermes Activity

A standalone [Hermes Desktop](https://hermesagent.com/docs/user-guide/desktop) plugin for two questions: **What's still running in this chat?** and **What just finished while I was somewhere else?**

Click the pulse icon beside the message box (in the title bar on Classic) to open **All chats**. The plain number is live work; the dot counts unread completions. **This chat** follows the focused conversation, including in split views. Both are also available from the command palette: search for **Activity** with Cmd+K or Ctrl+K.

## Install

In a recent Hermes Desktop, open **Plugins → Install from Git**, paste `https://github.com/rewbs/hermes-activity`, review the desktop plugin and install it. Alternatively, clone it directly on the computer running Desktop:

```sh
mkdir -p "${HERMES_HOME:-$HOME/.hermes}/desktop-plugins"
git clone https://github.com/rewbs/hermes-activity.git "${HERMES_HOME:-$HOME/.hermes}/desktop-plugins/hermes-activity"
```

Desktop watches this folder. If the pulse icon doesn't appear, run **Reload desktop plugins** from the command palette. Check that the folder is under the app's local Hermes home (not a remote agent's home or an individual profile), and that Activity is enabled in Plugins. No gateway restart, package install, model tool, API key or build required. Only `plugin.js` is loaded; you can also copy it into a directory named `hermes-activity` under `desktop-plugins`.

To update a cloned copy, run `git -C "${HERMES_HOME:-$HOME/.hermes}/desktop-plugins/hermes-activity" pull --ff-only` and reload desktop plugins. To uninstall, clear finished activity if desired, disable Activity in Plugins and move its directory outside `desktop-plugins`.

## Using the panel

- **Follow a task.** Expand a row for details. Subagents nest when the gateway reports parent IDs. Terminal commands stay at chat level. Open the chat or a linked child transcript directly from the row.
- **Control live work.** Attached subagents offer a transcript tail, steering and interruption. A queued instruction isn't proof of delivery. Stop asks for confirmation and targets just that child or process. A detached count means Desktop knows work is running but doesn't have individual handles; open that chat for details.
- **Catch up.** Click **View activity** on a notice or use the unread filter. Opening a row acknowledges it. Mark a chat or the current view read, or clear finished entries. These actions only affect the plugin, never the conversation or its sidebar unread state.
- **Quiet the notices.** The bell toggles this plugin's in-app notices. Activity doesn't add a sound, change Hermes notification settings, or intercept the native chime. A reply in the focused chat is recorded quietly while the window has focus.

## Coverage and privacy

Activity watches gateway events while the plugin is loaded. It reconciles live work with `session.active_list`, `subagent.roster`, `subagent.list` and `process.list`. The roster covers the focused agent; the feed also includes events observed from other chats in this window. A `/bg` result appears when `background.complete` arrives. There is no complete archive of historical jobs, short-lived jobs that never appear in a snapshot, or work that finished while disconnected. Missing live records are not treated as successful completions. Scheduled routines and unrelated system processes are outside this view.

The latest 200 finished entries share a local, plugin-scoped history. It includes machine/profile identifiers, session and task IDs, chat titles, short subagent labels, statuses, timestamps and unread markers. These labels may contain sensitive information. Terminal commands, output, reply bodies and transcript tails are not saved by the plugin. Live details disappear on reload. The history is local to Desktop, not a synchronized multi-window log. There is no external service or telemetry.

## Development

`plugin.js` is the source and the installable file. It imports only React and the host SDK. Run `node --test` with Node 22.15+ for the dependency-free contract tests. They replace the two runtime imports in memory and exercise the actual tracker with controlled events and RPC results.

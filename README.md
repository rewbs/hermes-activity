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

- **Keep the list short.** Both views show running and queued work plus the three most recent finished items per chat. Change **Idle per chat** in the footer to set a new default or choose **All**. **Show more** expands just one chat. Hidden items still count toward unread totals, and opening a notice reveals its row.
- **Recognize a reply.** The row shows a short plain-text preview. When the text is unavailable, look for the last tool, completion time and duration. Entries saved by the original plugin only have timing information.
- **Archived chats** move below all other chats with an **Archived** badge. After one hour they disappear from Activity and its counts. Reloading or receiving more activity doesn't restart the hour. Unarchiving brings back any retained history. Desktop reports the archive flag but not the original time, so archives first discovered on startup without a saved timestamp are hidden immediately.
- **Follow a task.** Expand a row for details. Subagents nest when the gateway reports parent IDs. Terminal commands stay at chat level. Open the chat or a linked child transcript directly from the row.
- **Control live work.** Attached subagents offer a transcript tail, steering and interruption. A queued instruction isn't proof of delivery. Stop asks for confirmation and targets just that child or process. A detached count means Desktop knows work is running but doesn't have individual handles; open that chat for details.
- **Catch up.** Click **View activity** on a notice or use the unread filter. Opening a row acknowledges it. Mark a chat or the current view read, or clear finished entries. These actions only affect the plugin, never the conversation or its sidebar unread state.
- **Quiet the notices.** The bell toggles this plugin's in-app notices. Activity doesn't add a sound, change Hermes notification settings, or intercept the native chime. A reply in the focused chat is recorded quietly while the window has focus.

## Coverage and privacy

Activity watches gateway events while the plugin is loaded. It reconciles live work with `session.active_list`, `subagent.roster`, `subagent.list` and `process.list`. The roster covers the focused agent; the feed also includes events observed from other chats in this window. A `/bg` result appears when `background.complete` arrives. There is no complete archive of historical jobs, short-lived jobs that never appear in a snapshot, or work that finished while disconnected. Missing live records are not treated as successful completions: a subagent whose finish was missed takes its result from the outcomes `subagent.list` returns, or shows **No longer tracked** when the gateway is too old to send them or has none. Scheduled routines and unrelated system processes are outside this view.

The latest 200 finished entries share a local, plugin-scoped history. It includes machine/profile identifiers, session, task and assistant row IDs, chat titles, short subagent labels, last tool names, statuses, timestamps and unread markers. These labels may contain sensitive information. Terminal commands, output, reply previews and transcript tails are not saved by the plugin. After reload, a visible reply can trigger one read of the chat's latest 40 transcript rows via `session.transcript`. Only exact assistant row ID matches restore previews in memory. The history is local to Desktop, not a synchronized multi-window log. There is no external service or telemetry.

## Development

`plugin.js` is the source and the installable file. It imports only React and the host SDK. Run `node --test` with Node 22.15+ for the dependency-free contract tests. They replace the two runtime imports in memory and exercise the actual tracker with controlled events and RPC results.

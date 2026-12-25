# Auto Compact for Claude

After a break, even a short message like “continue” in a long Claude conversation can use a lot of tokens. If the [prompt cache has expired](https://code.claude.com/docs/en/prompt-caching#cache-lifetime), Claude may need to process the entire conversation again as uncached input.

Claude Code introduced [idle auto-compaction](https://github.com/anthropics/claude-code/releases/tag/v2.1.299) in the terminal to address this. **This plugin brings the same feature to Paseo.** It asks Claude to summarize long conversations while the history is still cached, so there's less to process when you return.

![Compaction countdown and conversation controls in the Paseo web app with sample data](assets/conversations.png)

## How it works

Automatic compaction is on by default for all Claude providers.

1. Once the conversation reaches **200,000 tokens**, a countdown starts when Claude finishes a reply.
2. If you send another message, the countdown stops. A new countdown can start after the next reply.
3. If the conversation stays idle for **55 minutes** and the cache window allows it, Claude summarizes the conversation. You can switch to another conversation while you wait.

Compaction itself uses tokens and can leave out details. Cache hits and usage savings aren't guaranteed.

## Requirements

- Paseo **0.16.2 or later** on both the daemon and the app.
- A Claude provider or profile configured to use a native Claude Code CLI with Mods support.
- The Paseo web, desktop or Android app. The iOS app hasn't been verified.

## Install

Choose either installation method. Git must be available on the machine running the Paseo daemon.

**In the app**, open **Settings → Plugins → More plugin actions → Install from source**. Paste `github:babo-jeonguk/paseo-auto-compact-for-claude` into **Plugin source** and select **Install**.

**From the command line**, run this on the daemon machine.

```sh
paseo plugin install github:babo-jeonguk/paseo-auto-compact-for-claude
```

Start or reopen a Claude conversation and send a message. After Claude replies, open the pill beside the message box to see the countdown or why the plugin is waiting.

## Conversation controls

You can open the pill even below the token threshold.

| Label | What it means |
| --- | --- |
| **Compact on** | Automation is enabled. No countdown is active yet. |
| **Compact 55m** | Compaction is scheduled in 55 minutes. |
| **Compacting…** | Wait for Claude to finish before sending another message. |
| **Compact off** | Open the pill to see which setting turned automation off. |
| **Needs check** | Open the pill for the cause and the next step. |

- **Automation switch** turns automatic compaction on or off for this conversation. Turning it off pauses a scheduled compaction. Turning it back on before the deadline can resume it.
- **Skip this time** cancels just the current countdown. If it's about to finish, wait for confirmation before sending a message.
- **Undo skip** restores the original schedule if there's been no new activity and the deadline hasn't passed.
- **Compact now** asks for confirmation and works even below the threshold or with automation off. Wait for Claude and any background tasks to finish first.

Open [**Settings**](assets/settings.png) from the pill to change the token threshold, idle delay or enabled Claude providers for all conversations on this host.

## Why isn't there a countdown?

- **The conversation is too short or still active.** Check the threshold in Settings and wait for Claude to finish replying.
- **The cache expires too soon.** If the plugin detects a five-minute cache, it skips the default 55-minute countdown. Choose a shorter delay in Settings. If the cache lifetime is unknown, the plugin assumes one hour.
- **You just installed or updated the plugin.** Existing messages don't start a countdown. Send a message and wait for a new reply.
- **The pill says Needs check.** Follow the instructions in the pill. If Claude Code can't load Mods, check your [provider setup](docs/runtime.md#compatibility).

## Privacy

The plugin stores settings and schedules locally. It reads part of the local Claude transcript to check cache timing. It doesn't save copies of your prompts or replies. Claude continues to send conversation content to your configured provider.

## Update

Run this on the daemon machine and review the proposed commit before confirming. GitHub installs follow the repository's default branch.

```sh
paseo plugin update auto-compact-for-claude
```

Reopen Claude sessions after updating. Previous countdowns are cancelled. Send a message to let the next reply start a new countdown.

## Remove

Turn automation off in Settings, then run this on the daemon machine.

```sh
paseo plugin remove auto-compact-for-claude
```

Reopen any remaining Claude sessions to finish removing the plugin.

## License

[MIT](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md)

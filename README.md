# Auto Compact for Claude

**Bring Claude Code’s idle auto-compaction to Paseo.**

When you return to a long conversation after a break, Claude’s [prompt cache](https://code.claude.com/docs/en/prompt-caching#cache-lifetime) may have expired. The entire conversation history may then need to be processed as uncached input, significantly increasing your usage.

Claude Code introduced [idle auto-compaction](https://github.com/anthropics/claude-code/releases/tag/v2.1.299) to address this problem by summarizing large conversations before their prompt cache expires.

This plugin brings the same behavior to Paseo, helping you reduce usage when you return to work.

![Compaction countdown and conversation controls](assets/conversations.png)

*Paseo web app with sample data.*

## How it works

By default, once a conversation reaches **200,000 tokens**, the plugin schedules compaction **55 minutes after Claude finishes replying**, provided enough time remains in the prompt cache. Look for the countdown beside the message box.

- **Keep chatting.** Sending a message cancels the countdown. A fresh countdown can start after Claude’s next reply.
- **Take a break.** If the conversation stays idle, Claude can summarize it when the countdown ends. You can switch to another conversation in Paseo without stopping the timer.

When you return, Claude can work from the summary instead of reprocessing the full history. Compaction itself uses tokens and can leave out details. Cache hits and savings aren’t guaranteed.

## Requirements

- **Paseo 0.16.2 or later** for both the daemon and the app. From Paseo 0.23, your account also needs permission to manage the host.
- A Claude provider or profile using a native Claude Code CLI with Mods support. See [provider setup](docs/runtime.md#compatibility).
- The Paseo web, desktop or Android app. The iOS app hasn’t been verified.

## Install

Choose either method below. Both require Git on the machine running the Paseo daemon.

### From the Paseo app

1. Open **Settings → Plugins → More plugin actions → Install from source**.
2. Paste `github:babo-jeonguk/paseo-auto-compact-for-claude` into **Plugin source**.
3. Select **Install**.

### From the command line

Run this command on the machine running the Paseo daemon.

```sh
paseo plugin install github:babo-jeonguk/paseo-auto-compact-for-claude
```

### After installation

Start or reopen a Claude conversation and send a message. Once Claude replies, look for **Compact on** or a countdown beside the message box. Open it to see when the conversation will be compacted or why the plugin is waiting.

## Conversation controls

Open the pill beside the message box to manage the current conversation, even before it reaches the token threshold.

- **Auto compact this conversation** — Turn automatic compaction on or off for this conversation without affecting others. Turning it off pauses an active countdown. If you turn it back on soon enough, the original schedule can resume.
- **Skip this time** — Cancel the current countdown without turning off automatic compaction. A new countdown can start after Claude’s next reply.
- **Undo skip** — Restore the original scheduled time if you change your mind. Do this before the countdown would have ended, while the conversation is still idle and the delay is unchanged.
- **Compact now** — Manually compact the conversation, even when automatic compaction is disabled or the token threshold hasn’t been reached. Wait for ongoing work to finish, then confirm when prompted. On hosts with a [message queue](docs/runtime.md#input-overlap), wait for unheld messages too.

After a restart, Paseo can show the conversation history while the session is closed. Open **Auto Compact** to see the last compaction result the plugin still has. Viewing it leaves the session closed. The controls return when you resume the conversation.

If your Paseo account has read-only access to the conversation, you see its status and results without these actions.

If the countdown is about to end and you want to keep chatting, select **Skip this time** and wait for confirmation before sending your message.

### What the pill means

| Label | Meaning |
| --- | --- |
| **Compact on** | Automatic compaction is enabled, but nothing is scheduled. Open the pill to see why. |
| **Compact 55m** | The countdown shows how much time is left. It switches to seconds in the final minute. |
| **Compacting…** | Claude is summarizing the conversation. Wait for it to finish before sending a message. |
| **Compact off** | Automatic compaction is off. Open the pill to see whether it’s disabled for this conversation, its provider or all conversations on this host. |
| **Needs check** | Open the pill for an explanation and the next step. |
| **No access** | Your Paseo account can’t view this conversation’s status. Ask the host’s owner for [access](#requirements). |

## Settings

Open [**Settings**](assets/settings.png) from the pill to change the defaults for all conversations on this Paseo host.

| Setting | Default | What you can change |
| --- | --- | --- |
| **Auto compact** | On | Turn automatic compaction on or off across conversations. |
| **Token threshold** | 200,000 tokens | Choose how large a conversation must be before a countdown can start. |
| **Idle delay** | 55 minutes | Choose how long to wait after Claude finishes replying. |
| **Claude** | All enabled | Choose which providers use automatic compaction. |

## Troubleshooting

### Why does the pill say Compact on without a countdown?

Check whether the conversation has reached the token threshold and Claude has finished replying. If you just installed or updated the plugin, send a new message. Earlier replies don’t start a countdown.

### What if my prompt cache lasts only five minutes?

In Settings, shorten the **Idle delay**. With a five-minute cache, Claude’s reply time and your delay together must stay [under 4 minutes 30 seconds](docs/runtime.md#cache-evidence). If replies take longer, you may need to shorten the delay again. When the cache lifetime is unknown, the plugin assumes one hour.

### What should I do if Needs check persists?

Open the pill and follow the suggested action. If it asks you to reopen the conversation, check that your [Claude provider supports Mods](docs/runtime.md#compatibility) before reopening it.

## Privacy

The plugin stores your settings and schedules locally. It reads part of the local Claude transcript to check cache timing, without saving copies of your prompts or replies. Claude continues to send conversation content to your configured provider as usual.

## Update

On the machine running the Paseo daemon, run the following command and review the proposed commit before confirming. GitHub installations follow the repository’s default branch.

```sh
paseo plugin update auto-compact-for-claude
```

Reopen your Claude sessions to use the new version. Previous countdowns won’t resume. Send a message in each conversation you want to compact so the next reply can start a fresh countdown.

## Remove

Turn off **Auto compact** in Settings, then run the following command on the machine running the Paseo daemon.

```sh
paseo plugin remove auto-compact-for-claude
```

Reopen any remaining Claude sessions to finish removing the plugin.

## License

[MIT](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md)

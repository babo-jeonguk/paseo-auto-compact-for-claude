**Bring Claude Code’s idle auto-compaction to Paseo.**

When a long conversation’s prompt cache expires, your next message can cause the entire conversation history to be processed as uncached input, significantly increasing usage.

This plugin automatically compacts large, idle Claude conversations before the cache expires, helping reduce usage when you return.

By default, once a conversation reaches **200,000 tokens**, a **55-minute countdown** starts after Claude replies if enough time remains in the prompt cache. Keep chatting and your next message cancels the countdown. Take a break or switch conversations and the countdown continues.

- **Control each conversation.** Use the pill beside the message box to skip a scheduled compaction, undo a skip or turn automation off for that conversation.
- **Compact manually.** Choose **Compact now** when you’re ready to summarize, even below the token threshold or with automation off.
- **Set your defaults.** Choose the token threshold, idle delay and Claude providers in Settings.

Requires **Paseo 0.16.2 or later**, a native Claude Code CLI with Mods support and the Paseo web, desktop or Android app. The iOS app hasn’t been verified. After installing or updating, start or reopen a Claude conversation and send a message.

If your cache lasts five minutes, choose a shorter delay. The plugin assumes one hour when the cache lifetime is unknown. Compaction uses tokens and can leave out details. Savings aren’t guaranteed.

Settings and schedules stay local. Claude sends conversation content to your configured provider as usual.

See the [README](README.md) for setup and troubleshooting, or read about [idle auto-compaction in Claude Code](https://github.com/anthropics/claude-code/releases/tag/v2.1.299).

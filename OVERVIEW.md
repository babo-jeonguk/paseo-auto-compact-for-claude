When you return to a long Claude conversation after the prompt cache expires, even a short message can use a lot of tokens. Claude may need to process the entire conversation again as uncached input.

Auto Compact for Claude brings Claude Code’s [idle auto-compaction](https://github.com/anthropics/claude-code/releases/tag/v2.1.299) to Paseo. It asks Claude to summarize the conversation before the cache expires, which can reduce usage when you return.

By default, once a conversation reaches **200,000 tokens**, the plugin waits **55 minutes** after Claude finishes replying. A new message cancels the countdown. Use the pill beside the message box to skip, undo a skip, compact manually or change settings.

The plugin assumes a one-hour cache if the lifetime is unknown. If it detects a five-minute cache, choose a shorter delay. Compaction uses tokens and can lose details. Savings aren't guaranteed.

Requires **Paseo 0.16.2 or later**, a native Claude Code CLI with Mods support and the Paseo web, desktop or Android app. The iOS app hasn't been verified.

Settings and schedules stay local. Claude sends conversation content to your configured provider as usual.

See the [README](README.md) for installation, usage and troubleshooting.

# Changelog

All notable user-facing changes to Auto Compact for Claude are documented in this file.

## 1.3.1 - 2026-12-09

### Changed

- Changed a Claude conversation that Paseo reopens or rechecks to keep the observer it already runs when the plugin's observer is unchanged, so restarting or updating the plugin on Paseo 0.17 or later no longer makes Paseo restart the open Claude process (#75)
- Changed the status of a conversation waiting after a plugin restart or update to say that it waits for the session to pick up the plugin, and that after an update Paseo reopens the session once Claude’s background work ends (#75)

### Fixed

- Fixed automatic compaction stopping, with the status "Claude observer did not load", for a Claude conversation that stayed open while the plugin restarted, updated or recovered from a crash on Paseo 0.20 (#75)
- Fixed the conversation panel being cut off at short window heights on Paseo 0.20, hiding Confirm/Cancel, Compact now and Settings; the panel body now scrolls (#75)

## 1.3.0 - 2026-12-05

### Added

- Added support for Paseo 0.19, including conversation rewind and switching a conversation between providers (#67)

### Changed

- Changed the minimum Paseo version to 0.16.2; older Paseo apps no longer load the plugin's controls or Settings screen and name the version they require (#44)
- Changed conversation pills, the compaction panel and the Settings screen to update when the plugin's state changes instead of polling every 2 seconds (#44)
- Changed client background errors to be written to the plugin log instead of being dropped (#58)

### Fixed

- Fixed a compaction being reported as completed after a Paseo 0.19 rewind removed it from the conversation or moved the conversation to another Claude session (#67)
- Fixed a cancelled or failed compaction being reported as completed or unconfirmed when Paseo's live timeline view was lost during the compaction (#67)
- Fixed new or moved conversations not showing their pill, and open panels missing conversation updates, until the next refresh (#66)
- Fixed a conversation's Off choice being lost when two state saves overlapped (#45)
- Fixed a manual `/compact` being refused, or taken as an earlier request, when a stopped or expired compaction request was left pending (#33, #45)
- Fixed plugin failures being dropped or logged without their cause, including Settings list errors that did not name the conversation that failed (#50, #53)

# Changelog

All notable user-facing changes to Auto Compact for Claude are documented in this file.

## 1.3.3 - 2027-01-01

### Added

- Added support for Paseo 0.23; on Paseo 0.23.0, `v1.3.2` accepted or scheduled compactions but didn’t send them (#134)
- Added account permissions from Paseo 0.23: viewing or changing anything in the plugin requires permission to manage the host, and changing or compacting a conversation also requires write access to it (#134)
- Added the last retained compaction result to the Auto Compact panel of a closed conversation; viewing it leaves the session closed (#134)

### Changed

- Changed compaction on Paseo 0.19 or later to check Paseo’s message queue before sending: while a message is waiting there, a new Compact now is refused as busy and a due automatic compaction isn’t sent; messages held after Stop don’t count (#130)
- Changed a Compact now whose sending hasn’t started to expire when its request ends or the plugin restarts, instead of being sent later (#134)

### Fixed

- Fixed `/compact` being sent to a conversation that the last check before sending finds ineligible (#130)

## 1.3.2 - 2026-12-27

### Added

- Added an MIT license for the plugin (#104)

### Changed

- Changed the conversation panel and Compact now notices to name the specific reason when compaction is waiting, was refused or didn’t start (#82)
- Changed a `/compact` typed in Claude to be refused with an instruction when the plugin’s request file can’t be verified; Claude’s own automatic compaction still runs (#80)
- Changed observer failures inside a Claude session to be written to the plugin log instead of being dropped (#80)

### Fixed

- Fixed a scheduled compaction being lost when its Claude provider was turned off at the due time; it now waits, like the other switches, and runs if the provider is turned back on in time (#82)
- Fixed a completed compaction being reported as unconfirmed when the live connection was lost just before the request was sent, or when a result recorded in time was read late (#102)
- Fixed a compaction being reported as failed when no context usage was read after it; it is now reported as unconfirmed (#80)
- Fixed a compaction result being unavailable while Claude’s transcript could not be read (#119)
- Fixed newer saved state being overwritten by older state after a save whose temporary file could not be removed (#95)
- Fixed uncaught "Paseo host is disconnected" errors in the app when it switches between routes to a host on Paseo 0.21 or later (#121)
- Fixed timeouts of the plugin’s own file access being treated as Paseo not answering and left out of the plugin log (#105)
- Fixed observer files being written relative to the working directory when `PASEO_HOME` is set but empty (#85)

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

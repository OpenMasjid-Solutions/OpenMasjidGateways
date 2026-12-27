<!-- SPDX-License-Identifier: AGPL-3.0-only -->
<!-- Copyright (C) 2026 OpenMasjid-Solutions -->

# Changelog

Changes to this packaging, newest first. For OpenWA itself, see its
[releases](https://github.com/rmyndharis/OpenWA/releases).

## Unreleased

### Added
- A second app in this repository: the **Signal Gateway** (`signal-gateway`), in `signal/`. It
  is installed, versioned and released on its own. Nothing about the WhatsApp gateway changes.

### Privacy
- **Files people send to the masjid's number are no longer downloaded.** Until now OpenWA
  saved every photo, voice note, video and document from anyone, up to 50 MB each, and kept
  it. Messages still arrive with their text or caption. Sending attachments is unaffected.
- **Files saved before this update are still there.** Updating does not delete them. To clear
  them, turn WhatsApp off in OpenMasjidOS → Settings → WhatsApp and choose **Also remove
  OpenWA and delete everything**. You then have to install OpenWA and link the phone again.
  Backups made earlier still contain the old files.

### Changed
- The install questions are shorter and in plainer words, and the key is now called
  **OpenWA key**, as it is in OpenMasjidOS.
- The instructions now say how to change the key, and what happens if it is left blank.

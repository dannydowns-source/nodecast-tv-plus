# NodeCast Enhanced Build 296 Developer Preview (Windows)

**Personal development testing only.** This source-only archive has no bundled FFmpeg / FFprobe, is not a replacement for the gated public installer, and does not modify an existing NodeCast installation.

1. Extract the entire archive to a new folder. Install Node.js 22 or 24 LTS if needed.
2. Install a matched FFmpeg / FFprobe pair yourself; both executables should be in the same directory and on PATH. Alternatively, run `Start-Build296-Preview.cmd -MediaDirectory "C:\path\to\bin"` from a command prompt.
3. Double-click `Start-Build296-Preview.cmd`. It installs locked application dependencies locally, starts an isolated scheduled task, opens the tray and launches `http://127.0.0.1:3296`. Close the older player before streaming if your provider allows one connection.
4. Create a new local user and enter your IPTV settings. Your production database, secrets, task, startup shortcuts and installed media remain untouched. This preview listens on loopback only; Android LAN pairing and the public installer are not validated by it.
5. Use the preview tray to stop or start the server. To remove it, stop the preview server, exit the preview tray, remove only the scheduled task named `NodeCastEnhanced-Build296-Preview-<your SID>`, and retain or remove `%LOCALAPPDATA%\NodeCastEnhanced-Build296-Preview` as desired. The preview has no auto-start trigger. Do not remove the regular NodeCast folder or task.

The archive will only be uploaded by the staging workflow after Windows smoke checks pass. Media playback quality depends on your own media installation.

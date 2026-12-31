# Enhanced media binary approval

Issue #1 is a release blocker. The checked-in manifest starts empty intentionally: candidate hashes are not proof of licensing. The Windows CI job inventories the actual npm-downloaded executables and first system fallback found on PATH, including SHA-256, exact version and configuration. An independent review must record the exact origin, license, corresponding source and build instructions and hash the supporting evidence before adding an approval. Place evidence under scripts/ so the Windows installer includes it. Do not approve nonfree builds or assume an npm package license covers the executable. The clean install and staged upgrade recheck the inventory before starting the new server. Android checks the built APK for ELF or named media-tool payloads; any detected candidate blocks until the audit is expanded for reviewed native payloads. This does not yet cover unrelated upstream Docker releases or arbitrary manual PATH changes after installation. No historical releases are modified.

## Build 296 candidate evidence (not an approval)

Audit run: https://github.com/dannydowns-source/nodecast-tv-plus/actions/runs/53028282363

| Tool | Reported build | SHA-256 |
| --- | --- | --- |
| FFmpeg | 6.1.1 Gyan essentials | 04e1307997530f9cf2fe35cba2ca7e8875ca91da02f89d6c7243df819c94ad00 |
| FFprobe | 2023-02-13 git-2296078397 Gyan essentials | f28c4751e7367205267025aaf0fcfc921e34d9b7edaa46bd9c8abaf367fc9051 |

Both report GPL and version3 enabled; neither reports nonfree. The report contains two npm candidates and no system candidates on that runner. This does not establish corresponding source availability. Package versions: ffmpeg-static 5.3.0, @ffprobe-installer/ffprobe 2.1.2, @ffprobe-installer/win32-x64 5.1.0.

Before approval, retrieve the exact upstream binary archives and compare executable hashes; preserve the corresponding FFmpeg revision, patches, dependency source versions, build scripts/configuration, license texts and source delivery mechanism. Candidate upstream references for investigation (not verified evidence): https://github.com/eugeneware/ffmpeg-static/releases ; https://github.com/ffprobe-installer/ffprobe ; https://www.gyan.dev/ffmpeg/builds/ . If exact historical evidence cannot be recovered, evaluate a matched source-backed pair and rerun playback, HEVC, DVR and installation tests. Do not substitute a current source archive for a historical binary or approve on the basis of a package license alone.

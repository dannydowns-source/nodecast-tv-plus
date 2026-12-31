#Requires -Version 5.1
# Build/CI only: fetch the pinned candidate, never approve it here.
[CmdletBinding()]
param()
$ErrorActionPreference='Stop'
$root=(Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
$pin=Get-Content -Raw (Join-Path $root 'scripts/media-distribution.json') | ConvertFrom-Json
if($pin.schema -ne 1 -or $pin.platform -ne 'win32-x64' -or $pin.sha256 -notmatch '^[a-f0-9]{64}$' -or $pin.archive -notmatch '^ffmpeg-[a-zA-Z0-9.-]+-win64-gpl-[0-9.]+\.zip$'){throw 'Invalid media distribution pin.'}
if($pin.url -notmatch '^https://github\.com/FFmpeg-Builds/FFmpeg-Builds/releases/download/autobuild-[0-9-]+/' -or !$pin.url.EndsWith('/'+$pin.archive)){throw 'Invalid media distribution origin.'}
$destination=Join-Path $root 'media'
if(Test-Path -LiteralPath $destination){throw 'Media destination already exists; use a clean build workspace.'}
$temp=Join-Path $root ('media-stage-'+[guid]::NewGuid())
New-Item -ItemType Directory -Path $temp | Out-Null
try {
    $archive=Join-Path $temp $pin.archive
    Invoke-WebRequest -UseBasicParsing -Uri $pin.url -OutFile $archive
    if((Get-FileHash -Algorithm SHA256 -LiteralPath $archive).Hash.ToLowerInvariant() -ne $pin.sha256){throw 'Pinned media archive SHA-256 mismatch.'}
    $expanded=Join-Path $temp 'expanded'
    Expand-Archive -LiteralPath $archive -DestinationPath $expanded
    $directories=@(Get-ChildItem -LiteralPath $expanded -Directory)
    if($directories.Count -ne 1){throw 'Unexpected media archive layout.'}
    $bin=Join-Path $directories[0].FullName 'bin'
    $ready=Join-Path $temp 'ready'
    New-Item -ItemType Directory -Path $ready | Out-Null
    foreach($name in @('ffmpeg.exe','ffprobe.exe')){
        $file=Join-Path $bin $name
        if(!(Test-Path -LiteralPath $file -PathType Leaf)){throw "Missing pinned $name"}
        Copy-Item -LiteralPath $file -Destination $ready
    }
    # Keep the upstream distributed notices and documentation with the binaries.
    foreach($file in (Get-ChildItem -LiteralPath $directories[0].FullName -File)){
        Copy-Item -LiteralPath $file.FullName -Destination $ready
    }
    Move-Item -LiteralPath $ready -Destination $destination
} finally {Remove-Item -LiteralPath $temp -Recurse -Force}

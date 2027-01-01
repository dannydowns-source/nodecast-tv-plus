#Requires -Version 5.1
$ErrorActionPreference='Stop'
$root=Join-Path $env:LOCALAPPDATA 'NodeCastEnhanced-Build298-Preview'
$config=Get-Content -Raw (Join-Path $root 'config.json') | ConvertFrom-Json
if($config.app -ne (Join-Path $root 'app') -or $config.data -ne (Join-Path $root 'data') -or $config.host -ne '127.0.0.1'){throw 'Invalid isolated preview configuration.'}
if((Get-Content -Raw (Join-Path $config.app 'public/enhanced-build.json') | ConvertFrom-Json).build -ne '298-developer-preview'){throw 'Unexpected preview build identity.'}
# This separate source-only preview uses the user's own system binaries.
# The normal Windows Start/Install/Upgrade scripts retain the mandatory managed gate.
Remove-Item Env:NODECAST_MANAGED_MEDIA_DIR,Env:NODECAST_TLS_CERT,Env:NODECAST_TLS_KEY,Env:NODECAST_INSTANCE_ID,Env:JWT_SECRET,Env:SESSION_SECRET -ErrorAction SilentlyContinue
$env:Path=$config.mediaPath+';'+$env:Path
foreach($kind in @('ffmpeg','ffprobe')){
 $expected=Join-Path $config.mediaPath ($kind+'.exe')
 $actual=(Get-Command ($kind+'.exe') -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
 if([IO.Path]::GetFullPath($actual) -ne [IO.Path]::GetFullPath($expected)){throw "Local preview media path changed: ${kind}; expected $expected; resolved $actual"}
 & $actual -version | Out-Null
 if($LASTEXITCODE -ne 0){throw "Local preview media cannot execute: $kind"}
}
$env:NODECAST_DATA_DIR=$config.data
$env:NODECAST_WINDOWS_STARTUP='1'
$env:NODECAST_BIND_HOST='127.0.0.1'
$env:PORT=[string]$config.port
. (Join-Path $PSScriptRoot 'Protect-NodeCastSecrets.ps1')
$env:NODECAST_WINDOWS_SECRET_DIR=Initialize-NodeCastSecretDirectory $config.data
$OutputEncoding=New-Object System.Text.UTF8Encoding($false)
try{[Console]::OutputEncoding=$OutputEncoding}catch{Write-Host 'Console encoding is unavailable; using UTF-8 output.'}
Set-Location -LiteralPath $config.app
$log=Join-Path $root 'server-startup.log'
Set-Content -LiteralPath $log -Value '' -Encoding UTF8
$ErrorActionPreference='Continue'
& $config.node (Join-Path $config.app 'server/index.js') 2>&1 | ForEach-Object{
 $line=[string]$_
 Add-Content -LiteralPath $log -Value $line -Encoding UTF8
 Write-Host $line
}
exit $LASTEXITCODE

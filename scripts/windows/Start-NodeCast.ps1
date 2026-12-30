#Requires -Version 5.1
$ErrorActionPreference='Stop'
$root=Join-Path $env:LOCALAPPDATA 'NodeCastEnhanced'
$config=Get-Content -Raw (Join-Path $root 'config.json') | ConvertFrom-Json
$env:NODECAST_DATA_DIR=$config.data
$env:PORT=[string]$config.port
$env:NODECAST_BIND_HOST=$config.host
Set-Location -LiteralPath $config.app
& $config.node (Join-Path $config.app 'server/index.js')
exit $LASTEXITCODE

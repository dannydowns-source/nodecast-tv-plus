#Requires -Version 5.1
$ErrorActionPreference='Stop'
$root=Join-Path $env:LOCALAPPDATA 'NodeCastEnhanced'
$config=Get-Content -Raw (Join-Path $root 'config.json') | ConvertFrom-Json
$env:NODECAST_DATA_DIR=$config.data
$env:PORT=[string]$config.port
$env:NODECAST_BIND_HOST=$config.host
if($config.host -ne '127.0.0.1' -and (!$config.tlsCert -or !$config.tlsKey)){throw 'LAN startup requires a provisioned TLS identity.'}
$env:NODECAST_TLS_CERT=$config.tlsCert
$env:NODECAST_TLS_KEY=$config.tlsKey
Set-Location -LiteralPath $config.app
# Keep the last startup output outside the replaceable application directory.
$log=Join-Path $root 'server-startup.log'
$ErrorActionPreference='Continue'
& $config.node (Join-Path $config.app 'server/index.js') 2>&1 | Tee-Object -FilePath $log
exit $LASTEXITCODE

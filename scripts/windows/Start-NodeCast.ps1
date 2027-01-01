#Requires -Version 5.1
$ErrorActionPreference='Stop'
$root=Join-Path $env:LOCALAPPDATA 'NodeCastEnhanced'
# Open the diagnostic log before config, ACL or TLS preflight can fail.
$log=Join-Path $root 'server-startup.log'
try{
 if(Test-Path -LiteralPath $log -PathType Leaf){
  Copy-Item -LiteralPath $log -Destination (Join-Path $root 'server-startup.previous.log') -Force
 }
 Set-Content -LiteralPath $log -Value ('NodeCast startup '+[DateTime]::UtcNow.ToString('o')) -Encoding UTF8
$config=Get-Content -Raw (Join-Path $root 'config.json') | ConvertFrom-Json
$env:NODECAST_DATA_DIR=$config.data
$env:NODECAST_WINDOWS_STARTUP='1'
$env:NODECAST_MANAGED_MEDIA_DIR=Join-Path $config.app 'media'
. (Join-Path $PSScriptRoot 'Protect-NodeCastSecrets.ps1')
$env:NODECAST_WINDOWS_SECRET_DIR=Initialize-NodeCastSecretDirectory $config.data
[Console]::OutputEncoding=New-Object System.Text.UTF8Encoding($false)
$OutputEncoding=[Console]::OutputEncoding
$env:PORT=[string]$config.port
$env:NODECAST_BIND_HOST=$config.host
if($config.host -ne '127.0.0.1' -and (!$config.tlsCert -or !$config.tlsKey)){throw 'LAN startup requires a provisioned TLS identity.'}
$env:NODECAST_TLS_CERT=$config.tlsCert
$env:NODECAST_TLS_KEY=$config.tlsKey
Set-Location -LiteralPath $config.app
$ErrorActionPreference='Continue'
$global:LASTEXITCODE=-1
& $config.node (Join-Path $config.app 'server/index.js') 2>&1 | ForEach-Object {
 $line=[string]$_
 Add-Content -LiteralPath $log -Value $line -Encoding UTF8
 if($_ -is [System.Management.Automation.ErrorRecord]){Write-Host $line -ForegroundColor Red}
 else{Write-Host $line}
}
 $code=$global:LASTEXITCODE
 Add-Content -LiteralPath $log -Value ('NodeCast process exit code: '+$code) -Encoding UTF8
 exit $code
}catch{
 $failure='Startup failed: '+$_.Exception.Message
 try{Add-Content -LiteralPath $log -Value $failure -Encoding UTF8 -ErrorAction Stop}catch{}
 Write-Host $failure -ForegroundColor Red
 exit 1
}

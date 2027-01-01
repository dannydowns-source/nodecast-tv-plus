#Requires -Version 5.1
[CmdletBinding()]
param([ValidateRange(1024,65535)][int]$Port=3000,[switch]$EnableLan,[switch]$NoStartup)
$ErrorActionPreference='Stop'
$source=(Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
$root=Join-Path $env:LOCALAPPDATA 'NodeCastEnhanced'
$app=Join-Path $root 'app'
$data=Join-Path $root 'data'
$task='NodeCastEnhanced-'+[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$node=(Get-Command node.exe -ErrorAction Stop).Source
$npm=(Get-Command npm.cmd -ErrorAction Stop).Source
$nodeVersion=(& $node --version)
if($LASTEXITCODE -ne 0 -or $nodeVersion -notmatch '^v(\d+)\.\d+\.\d+'){throw 'Unable to determine Node.js version.'}
$major=[int]$Matches[1]
if($major -lt 20){throw 'Install Node.js 22 LTS or newer before continuing.'}
if($EnableLan){
 if(!(Get-Command pwsh.exe -ErrorAction SilentlyContinue)){throw 'Install PowerShell 7.2 or newer for secure LAN setup.'}
 $principal=New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
 if(!$principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)){throw 'LAN firewall configuration requires an elevated PowerShell.'}
}
if(Test-Path $app){throw 'Existing installation detected. Upgrade support is not yet available; preserve your data directory.'}
if(Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue){throw "Port $Port is already in use."}
$stage=Join-Path $root ('stage-'+[guid]::NewGuid())
New-Item -ItemType Directory -Force -Path $stage,$data | Out-Null
try {
foreach($name in @('server','public','scripts','media','package.json','package-lock.json','LICENSE','README.md','CHANGELOG.md')){
 Copy-Item -LiteralPath (Join-Path $source $name) -Destination $stage -Recurse
}
Push-Location $stage
try{
 & $npm ci --omit=dev --omit=optional
 if($LASTEXITCODE -ne 0){throw 'npm dependency installation failed.'}
 & $node -e "require('better-sqlite3')(':memory:').close()"
 if($LASTEXITCODE -ne 0){throw 'SQLite native dependency failed.'}
 & $node scripts/media-release-gate.js --installed
 if($LASTEXITCODE -ne 0){throw 'Media binary approval failed; installation or upgrade stopped before starting the new application.'}
}finally{Pop-Location}
# Resolve a stale LAN rule before promoting the staged app; leave existing data untouched.
if($EnableLan){
 . (Join-Path $PSScriptRoot 'NodeCastFirewall.ps1')
 Set-NodeCastLanFirewallRule -Name $task -Port $Port -Program $node
}
Move-Item -LiteralPath $stage -Destination $app
} finally {if(Test-Path -LiteralPath $stage){Remove-Item -LiteralPath $stage -Recurse -Force}}
$config=@{node=$node;app=$app;data=$data;port=$Port;host= $(if($EnableLan){'0.0.0.0'}else{'127.0.0.1'})}
if($EnableLan){
 $tls=Join-Path $data 'tls'
 & (Join-Path $app 'scripts/windows/New-NodeCastCertificate.ps1') -Directory $tls
 $config.tlsCert=Join-Path $tls 'server.pem'
 $config.tlsKey=Join-Path $tls 'server-key.pem'
}
$config | ConvertTo-Json | Set-Content -Encoding UTF8 (Join-Path $root 'config.json')
$runner=Join-Path $app 'scripts/windows/Start-NodeCast.ps1'
if(!$NoStartup){
 $action=New-ScheduledTaskAction -Execute 'powershell.exe' -Argument ('-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "'+$runner+'"') -WorkingDirectory $app
 $trigger=New-ScheduledTaskTrigger -AtLogOn -User ([Security.Principal.WindowsIdentity]::GetCurrent().Name)
 $settings=New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
 Register-ScheduledTask -TaskName $task -Action $action -Trigger $trigger -Settings $settings -User ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -RunLevel Limited -Force | Out-Null
 Start-ScheduledTask -TaskName $task
 $startup=[Environment]::GetFolderPath('Startup')
 $shortcut=(New-Object -ComObject WScript.Shell).CreateShortcut((Join-Path $startup 'NodeCast Enhanced.lnk'))
 $shortcut.TargetPath=Join-Path $PSHOME 'powershell.exe'
 $shortcut.Arguments='-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -STA -File "'+(Join-Path $app 'scripts/windows/Manage-NodeCast.ps1')+'"'
 $shortcut.WorkingDirectory=$app
 $shortcut.Save()
 . (Join-Path $PSScriptRoot 'NodeCastStartupHealth.ps1')
 $healthProbePath=Join-Path $app 'scripts/windows/Test-NodeCastHealth.js'
 $expectedBuild=(Get-Content -Raw (Join-Path $app 'public/enhanced-build.json') | ConvertFrom-Json).build
 if(!$expectedBuild){throw 'Installed application build identifier missing.'}
 Wait-NodeCastStartupHealth -CheckHealth {
  Invoke-NodeCastExpectedBuildProbe -Node $node -ProbePath $healthProbePath -Port $Port -Certificate $config.tlsCert -ExpectedBuild $expectedBuild
 } -ReadTaskStatus {
  $info=Get-ScheduledTaskInfo -TaskName $task
  [pscustomobject]@{State=(Get-ScheduledTask -TaskName $task).State;LastTaskResult=$info.LastTaskResult;LastRunTime=$info.LastRunTime}
 } -LogPath (Join-Path $root 'server-startup.log')
 Start-Process -FilePath $shortcut.TargetPath -ArgumentList $shortcut.Arguments -WorkingDirectory $app
}
 $scheme=if($EnableLan){'https'}else{'http'}
Write-Host "Installed to $app. Data: $data. Open ${scheme}://127.0.0.1:$Port after startup."

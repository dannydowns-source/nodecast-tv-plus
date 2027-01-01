#Requires -Version 5.1
$ErrorActionPreference='Stop'
$root=Join-Path $env:LOCALAPPDATA 'NodeCastEnhanced'
$config=Get-Content -Raw (Join-Path $root 'config.json') | ConvertFrom-Json
$source=(Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
$app=Join-Path $root 'app'
$stage=Join-Path $root ('stage-'+[guid]::NewGuid())
$old=Join-Path $root ('rollback-'+[guid]::NewGuid())
$task='NodeCastEnhanced-'+[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
if(!(Test-Path $app)){throw 'Existing installation required.'}
if([IO.Path]::GetFullPath($config.app) -ne [IO.Path]::GetFullPath($app)){throw 'Existing configuration points to a different app directory. Upgrade cancelled.'}
if(!(Test-Path -LiteralPath $config.data -PathType Container)){throw 'Existing data directory is missing. Upgrade cancelled.'}
if(!(Get-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue)){throw 'NodeCast scheduled task is missing. Upgrade cancelled.'}
. (Join-Path $PSScriptRoot 'NodeCastUpgradeProcesses.ps1')
function Wait-NodeCastStopped {
 $deadline=[DateTime]::UtcNow.AddSeconds(30)
 do {
  $running=(Get-ScheduledTask -TaskName $task).State -eq 'Running'
  $listener=Get-NetTCPConnection -LocalPort $config.port -State Listen -ErrorAction SilentlyContinue
  if(!$running){Stop-NodeCastOwnedProcesses $app Server}
  $owned=@(Get-NodeCastOwnedProcesses $app Server)
  if(!$running -and !$listener -and $owned.Count -eq 0){return}
  Start-Sleep -Milliseconds 500
 } while([DateTime]::UtcNow -lt $deadline)
 throw "NodeCast port $($config.port) is still in use. Close any manually started NodeCast server and retry."
}
function Wait-NodeCastHealthy([string]$ExpectedBuild) {
 $probe=Join-Path $app 'scripts/windows/Test-NodeCastHealth.js'
 # The placeholder preserves argv positions on Windows PowerShell 5.1.
 $certArg=if($config.tlsCert){$config.tlsCert}else{'-'}
 $deadline=[DateTime]::UtcNow.AddMinutes(5)
 do {
  # Native stderr on Windows PowerShell 5.1 must not abort retry handling.
  $ErrorActionPreference='Continue'
  try { & $config.node $probe ([string]$config.port) $certArg $ExpectedBuild; $probeExit=$LASTEXITCODE }
  finally { $ErrorActionPreference='Stop' }
  if($probeExit -eq 0){return}
  Start-Sleep -Seconds 2
  $info=Get-ScheduledTaskInfo -TaskName $task
  if((Get-ScheduledTask -TaskName $task).State -ne 'Running' -and $info.LastTaskResult -ne 0 -and $info.LastTaskResult -ne 267009){
   throw "NodeCast task exited (result $($info.LastTaskResult)). Check $root\server-startup.log."
  }
 } while([DateTime]::UtcNow -lt $deadline)
 throw "Upgraded server did not become healthy. Check $root\server-startup.log."
}
New-Item -ItemType Directory $stage | Out-Null
try {
foreach($name in @('server','public','scripts','media','package.json','package-lock.json','LICENSE','README.md','CHANGELOG.md')){
 Copy-Item -LiteralPath (Join-Path $source $name) -Destination $stage -Recurse
}
if(Test-Path -LiteralPath (Join-Path $app '.env') -PathType Leaf){
 Copy-Item -LiteralPath (Join-Path $app '.env') -Destination (Join-Path $stage '.env')
}
Push-Location $stage
try {
 & (Get-Command npm.cmd).Source ci --omit=dev --omit=optional
 if($LASTEXITCODE -ne 0){throw 'Dependency installation failed.'}
 & $config.node -e "require('better-sqlite3')(':memory:').close()"
 if($LASTEXITCODE -ne 0){throw 'SQLite check failed.'}
 & $config.node scripts/media-release-gate.js --installed
 if($LASTEXITCODE -ne 0){throw 'Media binary approval failed; installation or upgrade stopped before starting the new application.'}
}finally{Pop-Location}
# An elevated LAN upgrade also repairs missing or stale rules, before stopping playback.
# Normal non-elevated upgrades remain supported and do not attempt system policy changes.
if($config.host -eq '0.0.0.0'){
 $principal=New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
 if($principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)){
  . (Join-Path $PSScriptRoot 'NodeCastFirewall.ps1')
  Set-NodeCastLanFirewallRule -Name $task -Port $config.port -Program $config.node
 }else{Write-Warning 'LAN firewall settings unchanged. Run setup elevated if LAN access needs repair.'}
}
} catch {Remove-Item -LiteralPath $stage -Recurse -Force;throw}
$expectedBuild=(Get-Content -Raw (Join-Path $stage 'public/enhanced-build.json') | ConvertFrom-Json).build
if(!$expectedBuild){throw 'Build identifier missing from staged application.'}
# Repair legacy task actions that omitted a process-scoped execution policy.
$action=New-ScheduledTaskAction -Execute 'powershell.exe' -Argument ('-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "'+(Join-Path $app 'scripts/windows/Start-NodeCast.ps1')+'"') -WorkingDirectory $app
Set-ScheduledTask -TaskName $task -Action $action | Out-Null
$trayWasRunning=(@(Get-NodeCastOwnedProcesses $app Tray | Where-Object {$_.Name -in @('powershell.exe','pwsh.exe')}).Count -gt 0)
try {
Wait-NodeCastTrayStopped $app
Stop-ScheduledTask -TaskName $task
try{Wait-NodeCastStopped}catch{Start-ScheduledTask -TaskName $task;throw}
Set-Location $root
$backup=Join-Path $root ('data-backup-'+[guid]::NewGuid())
try{
 Copy-Item -LiteralPath $config.data -Destination $backup -Recurse
}catch{Start-ScheduledTask -TaskName $task;throw}
try{
 Move-Item -LiteralPath $app -Destination $old
 Move-Item -LiteralPath $stage -Destination $app
 Start-ScheduledTask -TaskName $task
 Wait-NodeCastHealthy $expectedBuild
 Write-Host "Upgrade complete. Build: $expectedBuild; previous application: $old; data backup: $backup"
}catch{
 $failure=$_
 Stop-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue
 if(Test-Path $old){
  # Never restore a live database over a running process.
  Wait-NodeCastStopped
  if(Test-Path (Join-Path $root 'server-startup.log')){
   Copy-Item (Join-Path $root 'server-startup.log') (Join-Path $root ('failed-startup-'+[guid]::NewGuid()+'.log')) -ErrorAction SilentlyContinue
  }
  if(Test-Path $app){Move-Item -LiteralPath $app -Destination (Join-Path $root ('failed-'+[guid]::NewGuid()))}
  Move-Item -LiteralPath $old -Destination $app
  # Preserve migrated data separately; restore the pre-upgrade snapshot.
  Move-Item -LiteralPath $config.data -Destination (Join-Path $root ('failed-data-'+[guid]::NewGuid()))
  Copy-Item -LiteralPath $backup -Destination $config.data -Recurse
 }
 Start-ScheduledTask -TaskName $task
 throw $failure
}
} finally {
 if($trayWasRunning -and (Test-Path -LiteralPath $app -PathType Container)){
  try{Start-NodeCastUpgradeTray $app}catch{Write-Warning ('Restart NodeCast tray using its startup shortcut: '+$_.Exception.Message)}
 }
}

#Requires -Version 5.1
$ErrorActionPreference='Stop'
. (Join-Path $PSScriptRoot 'NodeCastStartupHealth.ps1')
$script:attempts=0
$script:taskReads=0
# Reproduce a prior task exit result of 1 and initial refused health probes.
# Status must not trigger an immediate rollback: the fresh pinned probe wins.
Wait-NodeCastStartupHealth -Probe {
 $script:attempts++
 return ($script:attempts -ge 3)
} -ReadTaskStatus {
 $script:taskReads++
 [pscustomobject]@{State='Ready';LastTaskResult=1;LastRunTime='previous invocation'}
} -LogPath 'server-startup.log' -TimeoutSeconds 3 -PollMilliseconds 20
if($script:attempts -ne 3 -or $script:taskReads -ne 0){throw 'Premature task-result failure or unexpected probe count.'}
# A registered/running task is not enough: wrong build and persistent refused
# health checks remain failures, only rollback after the bounded wait.
$script:attempts=0
$failed=$false
try{
 Wait-NodeCastStartupHealth -Probe {$script:attempts++;return $false} -ReadTaskStatus {
  [pscustomobject]@{State='Running';LastTaskResult=0;LastRunTime='current invocation'}
 } -LogPath 'server-startup.log' -TimeoutSeconds 1 -PollMilliseconds 50
}catch{
 $failed=$_.Exception.Message -like '*did not pass the expected-build health check*last result: 0*'
}
if(!$failed -or $script:attempts -lt 2){throw 'Persistent health failure was incorrectly accepted or failed too early.'}
foreach($file in @('NodeCastStartupHealth.ps1','Start-NodeCast.ps1','Install-NodeCast.ps1','Upgrade-NodeCast.ps1')){
 $tokens=$null;$errors=$null
 [System.Management.Automation.Language.Parser]::ParseFile((Join-Path $PSScriptRoot $file),[ref]$tokens,[ref]$errors) | Out-Null
 if($errors.Count){throw ($errors | Out-String)}
}
# Exercise preflight failure in a child PowerShell using an isolated config.
# This must record the early failure before any Node process is started.
$testRoot=Join-Path ([IO.Path]::GetTempPath()) ('NodeCast-startup-test-'+[guid]::NewGuid())
$previous=$env:LOCALAPPDATA
try{
 $env:LOCALAPPDATA=$testRoot
 $root=Join-Path $testRoot 'NodeCastEnhanced'
 New-Item -ItemType Directory -Path $root | Out-Null
 $ErrorActionPreference='Continue'
 & (Join-Path $PSHOME 'powershell.exe') -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot 'Start-NodeCast.ps1')
 $result=$LASTEXITCODE
 $ErrorActionPreference='Stop'
 if($result -eq 0){throw 'Invalid startup config unexpectedly succeeded.'}
 $logged=Get-Content -Raw (Join-Path $root 'server-startup.log')
 if($logged -notmatch 'Startup failed:'){throw 'Preflight failure was not logged.'}
}finally{
 $ErrorActionPreference='Stop'
 $env:LOCALAPPDATA=$previous
 if(Test-Path -LiteralPath $testRoot){Remove-Item -LiteralPath $testRoot -Recurse -Force}
}
Write-Host 'Startup health retry, persistent failure, early diagnostics and PowerShell syntax passed.'
# The deliberately failing child process was asserted above; do not leak its
# native exit status into the GitHub Actions PowerShell wrapper.
$global:LASTEXITCODE=0

#Requires -Version 5.1
# A scheduled task's LastTaskResult can belong to the previous invocation, or
# precede its configured restart. Only the pinned expected-build probe proves
# readiness. Keep the bounded deadline and never treat task status as success.
function Invoke-NodeCastExpectedBuildProbe {
 param([string]$Node,[string]$ProbePath,[int]$Port,[string]$Certificate,[string]$ExpectedBuild)
 if(!(Test-Path -LiteralPath $Node -PathType Leaf) -or !(Test-Path -LiteralPath $ProbePath -PathType Leaf)){
  throw 'NodeCast startup probe executable or script is missing.'
 }
 $certArg=if($Certificate){$Certificate}else{'-'}
 $ErrorActionPreference='Continue'
 # Windows PowerShell updates the global native exit code, not a local shadow.
 $global:LASTEXITCODE=-1
 & $Node $ProbePath ([string]$Port) $certArg $ExpectedBuild 2>&1 | ForEach-Object {Write-Host ([string]$_)}
 return ($global:LASTEXITCODE -eq 0)
}
function Wait-NodeCastStartupHealth {
 [CmdletBinding()]
 param(
  [Parameter(Mandatory)][scriptblock]$CheckHealth,
  [Parameter(Mandatory)][scriptblock]$ReadTaskStatus,
  [Parameter(Mandatory)][string]$LogPath,
  [ValidateRange(1,600)][int]$TimeoutSeconds=300,
  [ValidateRange(10,5000)][int]$PollMilliseconds=2000
 )
 $timer=[Diagnostics.Stopwatch]::StartNew()
 do{
  $healthy=& $CheckHealth
  if($healthy -is [bool] -and $healthy){return}
  # Do not roll back because the scheduler still reports the previous exit
  # code or because a new attempt is between retries.
  $remaining=[int][Math]::Max(0,[Math]::Min($PollMilliseconds,$TimeoutSeconds*1000-$timer.ElapsedMilliseconds))
  if($remaining -gt 0){Start-Sleep -Milliseconds $remaining}
 }while($timer.Elapsed.TotalSeconds -lt $TimeoutSeconds)
 $detail='Task status unavailable.'
 try{
  $status=& $ReadTaskStatus
  $detail='Task state: '+$status.State+'; last result: '+$status.LastTaskResult+'; last run: '+$status.LastRunTime+'.'
 }catch{Write-Warning 'Could not read Task Scheduler diagnostics.'}
 throw "NodeCast did not pass the expected-build health check within $TimeoutSeconds seconds. $detail Check $LogPath."
}

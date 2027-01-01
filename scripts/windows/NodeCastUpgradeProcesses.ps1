#Requires -Version 5.1
# Match only processes launched with this installation's exact script or binaries.
function Test-NodeCastOwnedProcess {
 param($Process,[string]$App,[ValidateSet('Tray','Server')][string]$Role)
 $name=[string]$Process.Name
 $command=([string]$Process.CommandLine).Replace('/','\')
 $script=$null
 if($name -in @('powershell.exe','pwsh.exe')){
  $script=if($Role -eq 'Tray'){'scripts\windows\Manage-NodeCast.ps1'}else{'scripts\windows\Start-NodeCast.ps1'}
 }elseif($name -eq 'node.exe'){
  $script=if($Role -eq 'Tray'){'scripts\windows\Test-NodeCastHealth.js'}else{'server\index.js'}
 }elseif($Role -eq 'Server' -and $name -in @('ffmpeg.exe','ffprobe.exe')){
  if(!$Process.ExecutablePath){return $false}
  return [string]::Equals(([string]$Process.ExecutablePath).Replace('/','\'),(Join-Path $App ('media\'+$name)),[StringComparison]::OrdinalIgnoreCase)
 }else{return $false}
 $exact=[regex]::Escape((Join-Path $App $script))
 return [regex]::IsMatch($command,'(?i)(?:^|[\s"])'+$exact+'(?=$|[\s"])')
}
function Get-NodeCastOwnedProcesses {
 param([string]$App,[ValidateSet('Tray','Server')][string]$Role)
 @(Get-CimInstance Win32_Process -Filter "Name='powershell.exe' OR Name='pwsh.exe' OR Name='node.exe' OR Name='ffmpeg.exe' OR Name='ffprobe.exe'" |
  Where-Object { $_.ProcessId -ne $PID -and (Test-NodeCastOwnedProcess $_ $App $Role) })
}
function Stop-NodeCastOwnedProcesses {
 param([string]$App,[ValidateSet('Tray','Server')][string]$Role)
 foreach($process in (Get-NodeCastOwnedProcesses $App $Role)){
  # Recheck identity against PID reuse before stopping.
  $current=Get-CimInstance Win32_Process -Filter "ProcessId=$($process.ProcessId)" -ErrorAction Stop
  if($current -and $current.CreationDate -eq $process.CreationDate -and (Test-NodeCastOwnedProcess $current $App $Role)){
   try{Stop-Process -Id $current.ProcessId -Force -ErrorAction Stop}
   catch{if(Get-Process -Id $current.ProcessId -ErrorAction SilentlyContinue){throw}}
  }
 }
}
function Wait-NodeCastTrayStopped([string]$App){
 $deadline=[DateTime]::UtcNow.AddSeconds(15)
 do {
  Stop-NodeCastOwnedProcesses $App Tray
  if(@(Get-NodeCastOwnedProcesses $App Tray).Count -eq 0){return}
  Start-Sleep -Milliseconds 250
 }while([DateTime]::UtcNow -lt $deadline)
 throw 'NodeCast tray did not stop. Close the tray and retry; existing installation was preserved.'
}
function Start-NodeCastUpgradeTray([string]$App){
 if(@(Get-NodeCastOwnedProcesses $App Tray | Where-Object {$_.Name -in @('powershell.exe','pwsh.exe')}).Count -eq 0){
  $script=Join-Path $App 'scripts\windows\Manage-NodeCast.ps1'
  Start-Process -FilePath (Join-Path $PSHOME 'powershell.exe') -ArgumentList ('-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -STA -File "'+$script+'"') -WorkingDirectory $App
 }
}

#Requires -Version 5.1
# Separate development-preview process control; never target the production task.
function Get-PreviewProcesses($Config){
 $root=Join-Path $env:LOCALAPPDATA 'NodeCastEnhanced-Build298-Preview'
 if($Config.app -ne (Join-Path $root 'app')){throw 'Invalid preview app path'}
 $server=(Join-Path $Config.app 'server\index.js').Replace('/','\')
 $runner=(Join-Path $Config.app 'scripts\windows\Start-Build298Preview.ps1').Replace('/','\')
 @(Get-CimInstance Win32_Process -Filter "Name='node.exe' OR Name='powershell.exe'" | Where-Object {
  if(!$_.CommandLine){return $false}
  $line=$_.CommandLine.Replace('/','\')
  ($_.Name -eq 'node.exe' -and $line.IndexOf($server,[StringComparison]::OrdinalIgnoreCase) -ge 0) -or
  ($_.Name -eq 'powershell.exe' -and $line.IndexOf($runner,[StringComparison]::OrdinalIgnoreCase) -ge 0)
 })
}
function Start-PreviewServer($Config){
 if(Get-PreviewProcesses $Config){return}
 if(Get-NetTCPConnection -LocalPort $Config.port -State Listen -ErrorAction SilentlyContinue){throw "Preview port $($Config.port) is already in use."}
 $root=Join-Path $env:LOCALAPPDATA 'NodeCastEnhanced-Build298-Preview'
 $runner=Join-Path $Config.app 'scripts/windows/Start-Build298Preview.ps1'
 Start-Process -FilePath "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" -ArgumentList ('-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "'+$runner+'"') -WorkingDirectory $Config.app -WindowStyle Hidden -RedirectStandardOutput (Join-Path $root 'launcher-stdout.log') -RedirectStandardError (Join-Path $root 'launcher-stderr.log') -PassThru | Out-Null
}
function Stop-PreviewServer($Config){
 # Stop the wrapper, then any node process belonging to this exact app.
 foreach($process in @(Get-PreviewProcesses $Config | Where-Object {$_.Name -eq 'powershell.exe'})){
  Stop-Process -Id $process.ProcessId -Force -ErrorAction SilentlyContinue
 }
 foreach($process in @(Get-PreviewProcesses $Config | Where-Object {$_.Name -eq 'node.exe'})){
  Stop-Process -Id $process.ProcessId -Force -ErrorAction SilentlyContinue
 }
 $deadline=[DateTime]::UtcNow.AddSeconds(30)
 do{
  if(!(Get-PreviewProcesses $Config) -and !(Get-NetTCPConnection -LocalPort $Config.port -State Listen -ErrorAction SilentlyContinue)){return}
  Start-Sleep -Milliseconds 500
 }while([DateTime]::UtcNow -lt $deadline)
 throw 'Preview process did not stop. Other applications were not terminated.'
}

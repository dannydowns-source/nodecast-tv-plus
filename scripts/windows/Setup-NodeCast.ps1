#Requires -Version 5.1
Add-Type -AssemblyName System.Windows.Forms
$ErrorActionPreference='Stop'
$log=$null
$transcribing=$false
try {
 $logDir=Join-Path $env:LOCALAPPDATA 'NodeCastEnhancedSetupLogs'
 New-Item -ItemType Directory -Force -Path $logDir | Out-Null
 $log=Join-Path $logDir ('install-'+[DateTime]::UtcNow.ToString('yyyyMMdd-HHmmss-fff')+'.log')
 Start-Transcript -Path $log -ErrorAction Stop | Out-Null
 $transcribing=$true
 $root=Join-Path $env:LOCALAPPDATA 'NodeCastEnhanced'
 if(Test-Path (Join-Path $root 'app')){
  if(!(Test-Path (Join-Path $root 'config.json'))){throw 'Existing application has no configuration file. Preserve the installation and contact support.'}
  if([System.Windows.Forms.MessageBox]::Show('Update your existing NodeCast Enhanced installation? Playback will stop temporarily. Your settings and data will be backed up.','NodeCast upgrade','YesNo') -ne 'Yes'){return}
  & (Join-Path $PSScriptRoot 'Upgrade-NodeCast.ps1')
  [System.Windows.Forms.MessageBox]::Show("Upgrade finished. Server health verified. Reopen NodeCast and refresh the browser.`n`nLog: $log",'NodeCast Setup') | Out-Null
  return
 }
 if([System.Windows.Forms.MessageBox]::Show('Install NodeCast Enhanced for your Windows account?','NodeCast Setup','YesNo') -ne 'Yes'){return}
 if(!(Get-Command node.exe -ErrorAction SilentlyContinue)){
  if([System.Windows.Forms.MessageBox]::Show('Node.js is missing. Install Node.js LTS using Windows Package Manager?','Dependency setup','YesNo') -ne 'Yes'){return}
  $winget=(Get-Command winget.exe -ErrorAction Stop).Source
  & $winget install --id OpenJS.NodeJS.LTS --exact --source winget --accept-package-agreements --accept-source-agreements
  if($LASTEXITCODE -ne 0){throw 'Node.js installation failed.'}
  $env:Path=[Environment]::GetEnvironmentVariable('Path','Machine')+';'+[Environment]::GetEnvironmentVariable('Path','User')
 }
 $lan=[System.Windows.Forms.MessageBox]::Show('Enable access from Android TV and other devices on your private LAN? Requires administrator privileges.','Network setup','YesNo') -eq 'Yes'
 if($lan -and !(Get-Command pwsh.exe -ErrorAction SilentlyContinue)){
  if([System.Windows.Forms.MessageBox]::Show('Install PowerShell 7 for secure LAN access?','Dependency setup','YesNo') -ne 'Yes'){return}
  & (Get-Command winget.exe -ErrorAction Stop).Source install --id Microsoft.PowerShell --exact --source winget --accept-package-agreements --accept-source-agreements
  if($LASTEXITCODE -ne 0){throw 'PowerShell installation failed.'}
  $env:Path=[Environment]::GetEnvironmentVariable('Path','Machine')+';'+[Environment]::GetEnvironmentVariable('Path','User')
 }
 & (Join-Path $PSScriptRoot 'Install-NodeCast.ps1') -EnableLan:$lan
 [System.Windows.Forms.MessageBox]::Show("Installation finished. Server health verified. Use the NodeCast tray menu to open the server and view pairing details.`n`nLog: $log",'NodeCast Setup')
} catch {
 $failure=$_.Exception.Message
 Write-Host "Installation failed: $failure"
 [System.Windows.Forms.MessageBox]::Show("$failure`n`nLog: $log",'Installation failed')
 exit 1
} finally {
 if($transcribing){Stop-Transcript | Out-Null}
}

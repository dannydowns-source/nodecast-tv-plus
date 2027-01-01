#Requires -Version 5.1
$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$root=Join-Path $env:LOCALAPPDATA 'NodeCastEnhanced-Build297-Preview'
$config=Get-Content -Raw (Join-Path $root 'config.json') | ConvertFrom-Json
if($config.app -ne (Join-Path $root 'app') -or $config.data -ne (Join-Path $root 'data') -or $config.host -ne '127.0.0.1'){throw 'Invalid isolated preview configuration.'}
. (Join-Path $PSScriptRoot 'Build297PreviewProcess.ps1')
$url="http://127.0.0.1:$($config.port)"
$mutexName='Local\NodeCastEnhanced-Build297-Preview-Tray-'+[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$created=$false
$mutex=[System.Threading.Mutex]::new($true,$mutexName,[ref]$created)
if(!$created){$mutex.Dispose();return}
$tray=New-Object System.Windows.Forms.NotifyIcon
$tray.Icon=[System.Drawing.SystemIcons]::Application
$tray.Text='NodeCast Build 297 Preview'
$menu=New-Object System.Windows.Forms.ContextMenuStrip
$status=$menu.Items.Add('Checking server...')
$status.Enabled=$false
$menu.Items.Add('Open Build 297').add_Click({Start-Process $url})
$menu.Items.Add('Start server').add_Click({try{Start-PreviewServer $config}catch{[System.Windows.Forms.MessageBox]::Show($_.Exception.Message)}})
$menu.Items.Add('Stop server').add_Click({try{Stop-PreviewServer $config}catch{[System.Windows.Forms.MessageBox]::Show($_.Exception.Message)}})
$menu.Items.Add('Restart server').add_Click({try{Stop-PreviewServer $config;Start-PreviewServer $config}catch{[System.Windows.Forms.MessageBox]::Show($_.Exception.Message)}})
$menu.Items.Add('Open preview data folder').add_Click({Start-Process explorer.exe -ArgumentList ('"'+$config.data+'"')})
$menu.Items.Add('Exit tray').add_Click({[System.Windows.Forms.Application]::Exit()})
$tray.ContextMenuStrip=$menu
$tray.Visible=$true
$timer=New-Object System.Windows.Forms.Timer
$timer.Interval=10000
$timer.add_Tick({
 try{
  $probe=Join-Path $PSScriptRoot 'Test-NodeCastHealth.js'
  & $config.node $probe ([string]$config.port) '-' '297-developer-preview'
  if($LASTEXITCODE -ne 0){throw 'Probe failed'}
  $status.Text='Build 297 responding'
 }catch{$status.Text='Build 297 not responding'}
})
$timer.Start()
try{[System.Windows.Forms.Application]::Run()}finally{$timer.Dispose();$tray.Visible=$false;$tray.Dispose();$menu.Dispose();$mutex.ReleaseMutex();$mutex.Dispose()}

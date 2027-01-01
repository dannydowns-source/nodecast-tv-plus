#Requires -Version 5.1
param([switch]$DeveloperPreview)
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$root=Join-Path $env:LOCALAPPDATA $(if($DeveloperPreview){'NodeCastEnhanced-Build296-Preview'}else{'NodeCastEnhanced'})
$config=Get-Content -Raw (Join-Path $root 'config.json') | ConvertFrom-Json
$task=$(if($DeveloperPreview){'NodeCastEnhanced-Build296-Preview-'}else{'NodeCastEnhanced-'})+[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
if($DeveloperPreview){. (Join-Path $PSScriptRoot 'Build296PreviewProcess.ps1')}
$scheme=if($config.tlsCert){'https'}else{'http'}
$url="${scheme}://127.0.0.1:$($config.port)"
$tray=New-Object System.Windows.Forms.NotifyIcon
$tray.Icon=[System.Drawing.SystemIcons]::Application
$tray.Text=$(if($DeveloperPreview){'NodeCast Build 296 Preview'}else{'NodeCast Enhanced'})
$menu=New-Object System.Windows.Forms.ContextMenuStrip
$status=$menu.Items.Add('Checking server...')
$status.Enabled=$false
$menu.Items.Add('Open NodeCast').add_Click({Start-Process $url})
$menu.Items.Add('Start server').add_Click({try{if($DeveloperPreview){Start-PreviewServer $config}else{Start-ScheduledTask -TaskName $task -ErrorAction Stop}}catch{[System.Windows.Forms.MessageBox]::Show($_.Exception.Message)}})
$menu.Items.Add('Stop server').add_Click({try{if($DeveloperPreview){Stop-PreviewServer $config}else{Stop-ScheduledTask -TaskName $task -ErrorAction Stop}}catch{[System.Windows.Forms.MessageBox]::Show($_.Exception.Message)}})
$menu.Items.Add('Restart server').add_Click({try{if($DeveloperPreview){Stop-PreviewServer $config; Start-PreviewServer $config}else{Stop-ScheduledTask -TaskName $task -ErrorAction Stop; Start-ScheduledTask -TaskName $task -ErrorAction Stop}}catch{[System.Windows.Forms.MessageBox]::Show($_.Exception.Message)}})
$menu.Items.Add('LAN connection addresses').add_Click({
 if($config.host -eq '127.0.0.1'){[System.Windows.Forms.MessageBox]::Show('LAN access is disabled.');return}
 $addresses=Get-NetIPAddress -AddressFamily IPv4 | Where-Object {$_.IPAddress -notmatch '^(127\.|169\.254\.)' -and $_.AddressState -eq 'Preferred'} | ForEach-Object {"${scheme}://$($_.IPAddress):$($config.port)"}
 [System.Windows.Forms.MessageBox]::Show(($addresses -join [Environment]::NewLine),'NodeCast LAN addresses')
})
$menu.Items.Add('Android pairing fingerprint').add_Click({
 if(!$config.tlsCert){[System.Windows.Forms.MessageBox]::Show('TLS not configured');return}
 $cert=New-Object Security.Cryptography.X509Certificates.X509Certificate2($config.tlsCert)
 try{
 $sha=[Security.Cryptography.SHA256]::Create()
 try{$pin=[BitConverter]::ToString($sha.ComputeHash($cert.RawData)).Replace('-','')}finally{$sha.Dispose()}
 [System.Windows.Forms.Clipboard]::SetText($pin)
 [System.Windows.Forms.MessageBox]::Show($pin,'Verify on Android TV (copied)')
 }finally{$cert.Dispose()}
})
$menu.Items.Add('Android connection details').add_Click({
 try{
 if(!$config.tlsCert -or $config.host -eq '127.0.0.1'){throw 'Android requires HTTPS and LAN access enabled on Windows.'}
 $cert=New-Object Security.Cryptography.X509Certificates.X509Certificate2($config.tlsCert)
 try{
 $sha=[Security.Cryptography.SHA256]::Create()
 try{$pin=[BitConverter]::ToString($sha.ComputeHash($cert.RawData)).Replace('-','')}finally{$sha.Dispose()}
 $addresses=Get-NetIPAddress -AddressFamily IPv4 | Where-Object {$_.IPAddress -notmatch '^(127\.|169\.254\.)' -and $_.AddressState -eq 'Preferred'} | ForEach-Object {"https://$($_.IPAddress):$($config.port)"}
 $details="Server addresses:`r`n"+($addresses -join "`r`n")+"`r`n`r`nPairing code:`r`n"+$pin.Substring(0,20)+"`r`n`r`nCertificate fingerprint:`r`n"+$pin
 [System.Windows.Forms.Clipboard]::SetText($details)
 [System.Windows.Forms.MessageBox]::Show($details,'Android connection details (copied)')
 }finally{$cert.Dispose()}
 }catch{[System.Windows.Forms.MessageBox]::Show($_.Exception.Message)}
})
$menu.Items.Add('Open data folder').add_Click({Start-Process explorer.exe -ArgumentList ('"'+$config.data+'"')})
$menu.Items.Add('Exit tray').add_Click({[System.Windows.Forms.Application]::Exit()})
$tray.ContextMenuStrip=$menu
$tray.Visible=$true
$timer=New-Object System.Windows.Forms.Timer
$timer.Interval=10000
$timer.add_Tick({
 try{
 $probe=Join-Path $PSScriptRoot 'Test-NodeCastHealth.js'
 $argsList=@($probe,[string]$config.port)
 if($config.tlsCert){$argsList+=$config.tlsCert}
 & $config.node @argsList
 if($LASTEXITCODE -ne 0){throw 'Probe failed'}
 $status.Text='Server responding'
 }
 catch{$status.Text='Server not responding'}
})
$timer.Start()
try{[System.Windows.Forms.Application]::Run()}finally{$timer.Dispose();$tray.Visible=$false;$tray.Dispose();$menu.Dispose()}

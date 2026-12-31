#Requires -Version 5.1
[CmdletBinding(SupportsShouldProcess,ConfirmImpact='High')]
param()
$ErrorActionPreference='Stop'
$root=Join-Path $env:LOCALAPPDATA 'NodeCastEnhanced'
$task='NodeCastEnhanced-'+[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
if(!$PSCmdlet.ShouldProcess($root,'Remove application and startup task; retain data')){return}
if(Get-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue){
 Stop-ScheduledTask -TaskName $task
 Unregister-ScheduledTask -TaskName $task -Confirm:$false
}
if(Get-NetFirewallRule -Name $task -ErrorAction SilentlyContinue){Remove-NetFirewallRule -Name $task}
$shortcut=Join-Path ([Environment]::GetFolderPath('Startup')) 'NodeCast Enhanced.lnk'
if(Test-Path -LiteralPath $shortcut){Remove-Item -LiteralPath $shortcut -Force}
$app=Join-Path $root 'app'
if(Test-Path -LiteralPath $app){
 if((Get-Item -LiteralPath $app).Attributes -band [IO.FileAttributes]::ReparsePoint){throw 'Refusing to remove redirected application directory.'}
 Set-Location $root
 Remove-Item -LiteralPath $app -Recurse -Force
}
Write-Host "Application removed. Persistent data retained in $root\data."

#Requires -Version 5.1
$ErrorActionPreference='Stop'
. (Join-Path $PSScriptRoot 'NodeCastUpgradeProcesses.ps1')
$app='C:\Users\Test User\AppData\Local\NodeCastEnhanced\app'
function AssertMatch($name,$command,$exe,$role,[bool]$expected){
 $actual=Test-NodeCastOwnedProcess ([pscustomobject]@{Name=$name;CommandLine=$command;ExecutablePath=$exe}) $app $role
 if($actual -ne $expected){throw "Process match was $actual, expected $expected for $name $command"}
}
AssertMatch 'powershell.exe' ('powershell -File "'+$app+'\scripts\windows\Manage-NodeCast.ps1"') '' Tray $true
AssertMatch 'powershell.exe' ('powershell -File "'+$app+'-other\scripts\windows\Manage-NodeCast.ps1"') '' Tray $false
AssertMatch 'powershell.exe' ('powershell -File "'+$app+'\scripts\windows\Manage-NodeCast.ps1.bak"') '' Tray $false
AssertMatch 'powershell.exe' ('powershell -File "'+$app+'\scripts\windows\Start-NodeCast.ps1"') '' Server $true
AssertMatch 'node.exe' ('node "'+$app+'\server/index.js"') '' Server $true
AssertMatch 'node.exe' ('node "'+$app+'\scripts\windows\Test-NodeCastHealth.js"') '' Tray $true
AssertMatch 'node.exe' 'node C:\other\server\index.js' '' Server $false
AssertMatch 'ffmpeg.exe' 'ffmpeg' ($app+'\media\ffmpeg.exe') Server $true
AssertMatch 'ffmpeg.exe' 'ffmpeg' 'C:\other\ffmpeg.exe' Server $false
foreach($file in @('NodeCastUpgradeProcesses.ps1','Upgrade-NodeCast.ps1')){
 $tokens=$null;$errors=$null
 [System.Management.Automation.Language.Parser]::ParseFile((Join-Path $PSScriptRoot $file),[ref]$tokens,[ref]$errors) | Out-Null
 if($errors.Count){throw ($errors | Out-String)}
}
Write-Host 'Upgrade process ownership and PowerShell syntax tests passed.'

#Requires -Version 5.1
param([Parameter(Mandatory=$true)][string]$Directory)
$ErrorActionPreference='Stop'
New-Item -ItemType Directory -Force -Path $Directory | Out-Null
$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User
$acl=New-Object Security.AccessControl.DirectorySecurity
$acl.SetAccessRuleProtection($true,$false)
foreach($identity in @($sid,(New-Object Security.Principal.SecurityIdentifier('S-1-5-18')))){
 $rule=New-Object Security.AccessControl.FileSystemAccessRule($identity,'FullControl','ContainerInherit,ObjectInherit','None','Allow')
 $acl.AddAccessRule($rule)
}
Set-Acl -LiteralPath $Directory -AclObject $acl
$certPath=Join-Path $Directory 'server.pem'
$keyPath=Join-Path $Directory 'server-key.pem'
if((Test-Path $certPath) -or (Test-Path $keyPath)){
 if(!(Test-Path $certPath) -or !(Test-Path $keyPath)){throw 'Incomplete TLS identity; repair manually.'}
 return
}
# PowerShell 7 provides the .NET PEM export APIs.
$pwsh=(Get-Command pwsh.exe -ErrorAction Stop).Source
& $pwsh -NoProfile -File (Join-Path $PSScriptRoot 'Export-NodeCastCertificate.ps1') -Directory $Directory
if($LASTEXITCODE -ne 0){throw 'TLS provisioning failed.'}

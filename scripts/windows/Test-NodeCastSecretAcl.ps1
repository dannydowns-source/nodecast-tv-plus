#Requires -Version 5.1
$ErrorActionPreference='Stop'
. "$PSScriptRoot\Protect-NodeCastSecrets.ps1"
$root=Join-Path ([IO.Path]::GetTempPath()) ("NodeCast-acl-test-"+[guid]::NewGuid())
New-Item -ItemType Directory -Path $root | Out-Null
try {
 $legacy=Join-Path $root '.jwt_secret'
 [IO.File]::WriteAllText($legacy,'test-only-secret')
 $dir=Initialize-NodeCastSecretDirectory $root
 $target=Join-Path $dir '.jwt_secret'
 if((Test-Path -LiteralPath $legacy) -or [IO.File]::ReadAllText($target) -ne 'test-only-secret'){throw 'Legacy migration failed'}
 $owner=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
 foreach($p in @($dir,$target)){
  $acl=Get-Acl -LiteralPath $p
  if(!$acl.AreAccessRulesProtected){throw 'ACL inheritance not protected'}
  $rules=@($acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]))
  foreach($rule in $rules){
   if($rule.IdentityReference.Value -notin @($owner,'S-1-5-18') -or $rule.AccessControlType -ne 'Allow'){throw 'Unexpected ACL rule'}
  }
  foreach($sid in @($owner,'S-1-5-18')){
   if(!@($rules | Where-Object {$_.IdentityReference.Value -eq $sid -and ($_.FileSystemRights -band [Security.AccessControl.FileSystemRights]::FullControl) -eq [Security.AccessControl.FileSystemRights]::FullControl}).Count){throw 'Missing required access'}
  }
 }
 $again=Initialize-NodeCastSecretDirectory $root
 if($again -ne $dir -or [IO.File]::ReadAllText($target) -ne 'test-only-secret'){throw 'Repeated initialization changed secret'}
 Write-Host 'Private ACL and migration regression passed.'
} finally {
 Remove-Item -LiteralPath $root -Recurse -Force
}

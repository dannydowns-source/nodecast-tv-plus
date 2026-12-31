#Requires -Version 5.1
$ErrorActionPreference='Stop'
. (Join-Path $PSScriptRoot 'Protect-NodeCastSecrets.ps1')
$dir=Join-Path ([IO.Path]::GetTempPath()) ('nodecast-secret-test-'+[guid]::NewGuid())
New-Item -ItemType Directory -Path $dir | Out-Null
try{
 $legacy=Join-Path $dir '.jwt_secret'
 Set-Content -LiteralPath $legacy -Value 'test-migration-marker' -Encoding ascii
 $secure=Initialize-NodeCastSecretDirectory $dir
 $secret=Join-Path $secure '.jwt_secret'
 if((Get-Content -LiteralPath $secret -Raw).Trim() -ne 'test-migration-marker'){throw 'Existing secret was not preserved.'}
 $env:NODECAST_WINDOWS_STARTUP='1'
 $env:NODECAST_DATA_DIR=$dir
 $env:NODECAST_WINDOWS_SECRET_DIR=$secure
 $env:JWT_SECRET='existing-test-configured-secret-123456789'
 Remove-Item Env:SESSION_SECRET -ErrorAction SilentlyContinue
 & node -e "require('./server/config/windowsSecrets').provisionWindowsSecrets();if(!process.env.SESSION_SECRET)process.exit(1)"
 if($LASTEXITCODE -ne 0){throw 'Secret provisioning failed.'}
 $first=Get-Content -Raw (Join-Path $secure '.session_secret')
 $secure=Initialize-NodeCastSecretDirectory $dir
 & node -e "require('./server/config/windowsSecrets').provisionWindowsSecrets()"
 if($LASTEXITCODE -ne 0){throw 'Secret restart failed.'}
 if((Get-Content -Raw (Join-Path $secure '.session_secret')) -ne $first){throw 'Secret was regenerated.'}
 $allowed=@([Security.Principal.WindowsIdentity]::GetCurrent().User.Value,'S-1-5-18')
 foreach($item in @($secure,$secret,(Join-Path $secure '.session_secret'))){
  $acl=Get-Acl -LiteralPath $item
  foreach($rule in $acl.Access){
   if($allowed -notcontains $rule.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value){throw 'Unexpected ACL principal.'}
  }
 }
 Write-Host 'Windows private ACL, migration and restart checks passed.'
}finally{Remove-Item -LiteralPath $dir -Recurse -Force}

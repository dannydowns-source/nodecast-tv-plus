#Requires -Version 5.1
# Only the scheduled-task account and LocalSystem may access generated secrets.
function Set-NodeCastPrivateAcl([string]$Path, [bool]$Directory) {
 $item=Get-Item -LiteralPath $Path -Force -ErrorAction Stop
 if($item.Attributes -band [IO.FileAttributes]::ReparsePoint){throw 'Refusing a redirected authentication secret path.'}
 $owner=[Security.Principal.WindowsIdentity]::GetCurrent().User
 $system=New-Object Security.Principal.SecurityIdentifier('S-1-5-18')
 if($Directory){
  $acl=New-Object Security.AccessControl.DirectorySecurity
  $inherit=[Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit'
 }else{
  $acl=New-Object Security.AccessControl.FileSecurity
  $inherit=[Security.AccessControl.InheritanceFlags]::None
 }
 $acl.SetAccessRuleProtection($true,$false)
 $acl.SetOwner($owner)
 foreach($sid in @($owner,$system)){
  $rule=New-Object Security.AccessControl.FileSystemAccessRule($sid,'FullControl',$inherit,'None','Allow')
  $acl.AddAccessRule($rule)
 }
 # Apply only the constructed private ACL without requesting audit privileges.
 if($Directory){
  [System.IO.DirectoryInfo]::new($Path).SetAccessControl($acl)
 }else{
  [System.IO.FileInfo]::new($Path).SetAccessControl($acl)
 }
}

function Initialize-NodeCastSecretDirectory([string]$DataDirectory) {
 if(!(Test-Path -LiteralPath $DataDirectory -PathType Container)){throw 'NodeCast data directory is missing.'}
 $dir=Join-Path $DataDirectory '.auth-secrets'
 if(!(Test-Path -LiteralPath $dir)){New-Item -ItemType Directory -Path $dir -ErrorAction Stop | Out-Null}
 if(!(Test-Path -LiteralPath $dir -PathType Container)){throw 'Authentication secret path is not a directory.'}
 Set-NodeCastPrivateAcl $dir $true
 foreach($name in @('.jwt_secret','.session_secret')){
  $legacy=Join-Path $DataDirectory $name
  $target=Join-Path $dir $name
  if(Test-Path -LiteralPath $legacy){
   Set-NodeCastPrivateAcl $legacy $false
   if(!(Test-Path -LiteralPath $target)){Move-Item -LiteralPath $legacy -Destination $target -ErrorAction Stop}
  }
  if(Test-Path -LiteralPath $target){Set-NodeCastPrivateAcl $target $false}
 }
 return $dir
}

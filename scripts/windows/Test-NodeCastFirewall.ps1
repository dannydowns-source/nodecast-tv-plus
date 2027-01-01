#Requires -Version 5.1
$ErrorActionPreference='Stop'
. (Join-Path $PSScriptRoot 'NodeCastFirewall.ps1')
$principal=New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if(!$principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)){throw 'Firewall regression requires an elevated Windows runner.'}
$name='NodeCastEnhanced-test-'+[guid]::NewGuid().ToString('N')
$other=$name+'-unrelated'
$program=(Get-Process -Id $PID).Path
$port=43301
function Assert-NodeCastRule([int]$ExpectedPort) {
 $rule=@(Get-NetFirewallRule -PolicyStore PersistentStore -Name $name -ErrorAction Stop)
 if($rule.Count -ne 1){throw 'Expected exactly one NodeCast rule.'}
 if($rule[0].Enabled -ne 'True' -or $rule[0].Profile -ne 'Private' -or $rule[0].Direction -ne 'Inbound' -or $rule[0].Action -ne 'Allow' -or $rule[0].EdgeTraversalPolicy -ne 'Block'){throw 'Unexpected firewall security scope.'}
 $address=$rule[0] | Get-NetFirewallAddressFilter
 $ports=$rule[0] | Get-NetFirewallPortFilter
 $application=$rule[0] | Get-NetFirewallApplicationFilter
 if(@($address.RemoteAddress).Count -ne 1 -or $address.RemoteAddress -ne 'LocalSubnet'){throw 'Unexpected remote address scope.'}
 if($ports.Protocol -notin @('TCP','6') -or @($ports.LocalPort).Count -ne 1 -or $ports.LocalPort -ne [string]$ExpectedPort){throw 'Unexpected protocol or port.'}
 if($application.Program -ne $program){throw 'Unexpected firewall program.'}
}
try {
 # Fresh install and repeat, then the exact existing-name collision from the standalone installer.
 Set-NodeCastLanFirewallRule -Name $name -Port $port -Program $program
 Assert-NodeCastRule $port
 Set-NodeCastLanFirewallRule -Name $name -Port $port -Program $program
 Assert-NodeCastRule $port
 Set-NetFirewallRule -PolicyStore PersistentStore -Name $name -Enabled False -LocalPort 43302 -RemoteAddress 127.0.0.1 -ErrorAction Stop | Out-Null
 New-NetFirewallRule -PolicyStore PersistentStore -Name $other -DisplayName 'Unrelated regression sentinel' -Enabled False -Direction Inbound -Action Block -Protocol TCP -LocalPort 43303 | Out-Null
 Set-NodeCastLanFirewallRule -Name $name -Port $port -Program $program
 Assert-NodeCastRule $port
 if((Get-NetFirewallRule -PolicyStore PersistentStore -Name $other).Enabled -ne 'False'){throw 'Unrelated firewall rule modified.'}
 Write-Host 'PASS: fresh, repeated and stale-rule repair; private subnet scope and unrelated rule preserved.'
}finally{
 foreach($ruleName in @($name,$other)){
  if(Get-NetFirewallRule -PolicyStore PersistentStore -Name $ruleName -ErrorAction SilentlyContinue){
   Remove-NetFirewallRule -PolicyStore PersistentStore -Name $ruleName -ErrorAction Stop
  }
 }
}

#Requires -Version 5.1
function Set-NodeCastLanFirewallRule {
 [CmdletBinding()]
 param(
  [Parameter(Mandatory)][ValidatePattern('^NodeCastEnhanced-[A-Za-z0-9-]+$')][string]$Name,
  [Parameter(Mandatory)][ValidateRange(1024,65535)][int]$Port,
  [Parameter(Mandatory)][string]$Program
 )
 if(!(Test-Path -LiteralPath $Program -PathType Leaf)){throw 'NodeCast firewall program path does not exist.'}
 $settings=@{
  Name=$Name; PolicyStore='PersistentStore'; Enabled='True'
  Direction='Inbound'; Action='Allow'; Protocol='TCP'; LocalPort=$Port
  Program=$Program; Profile='Private'; RemoteAddress='LocalSubnet'
  EdgeTraversalPolicy='Block'; ErrorAction='Stop'
 }
 # Enumerate the local store so a missing name is not confused with a provider/access error.
 $rules=@(Get-NetFirewallRule -PolicyStore PersistentStore -ErrorAction Stop | Where-Object {$_.Name -eq $Name})
 if($rules.Count -gt 1){throw 'Ambiguous NodeCast firewall rule; no changes made.'}
 if($rules.Count -eq 0){
  try {
   New-NetFirewallRule @settings -DisplayName 'NodeCast Enhanced (private LAN)' | Out-Null
   return
  }catch{
   # A concurrent setup may have created it. Never suppress an unrelated firewall error.
   $rules=@(Get-NetFirewallRule -PolicyStore PersistentStore -ErrorAction Stop | Where-Object {$_.Name -eq $Name})
   if($rules.Count -ne 1){throw}
  }
 }
 # Repair the exact per-user rule in place; never delete another application's rule.
 Set-NetFirewallRule @settings -NewDisplayName 'NodeCast Enhanced (private LAN)' | Out-Null
}

#Requires -Version 5.1
$ErrorActionPreference='Stop'
$root=Join-Path $env:LOCALAPPDATA 'NodeCastEnhanced'
$config=Get-Content -Raw (Join-Path $root 'config.json') | ConvertFrom-Json
$source=(Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
$app=Join-Path $root 'app'
$stage=Join-Path $root ('stage-'+[guid]::NewGuid())
$old=Join-Path $root ('rollback-'+[guid]::NewGuid())
$task='NodeCastEnhanced-'+[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
if(!(Test-Path $app)){throw 'Existing installation required.'}
New-Item -ItemType Directory $stage | Out-Null
foreach($name in @('server','public','scripts','package.json','package-lock.json')){
 Copy-Item -LiteralPath (Join-Path $source $name) -Destination $stage -Recurse
}
Push-Location $stage
try {
 & (Get-Command npm.cmd).Source ci --omit=dev
 if($LASTEXITCODE -ne 0){throw 'Dependency installation failed.'}
 & $config.node -e "require('better-sqlite3')(':memory:').close()"
 if($LASTEXITCODE -ne 0){throw 'SQLite check failed.'}
 & $config.node -e "const p=require('ffmpeg-static');if(!p)process.exit(1);process.exit(require('child_process').spawnSync(p,['-version']).status===0?0:1)"
 if($LASTEXITCODE -ne 0){throw 'FFmpeg check failed.'}
}finally{Pop-Location}
Stop-ScheduledTask -TaskName $task
Set-Location $root
$backup=Join-Path $root ('data-backup-'+[guid]::NewGuid())
try{
 Copy-Item -LiteralPath $config.data -Destination $backup -Recurse
}catch{Start-ScheduledTask -TaskName $task;throw}
try{
 Move-Item -LiteralPath $app -Destination $old
 Move-Item -LiteralPath $stage -Destination $app
 Start-ScheduledTask -TaskName $task
 $ready=$false
 for($i=0;$i -lt 30;$i++){
  Start-Sleep -Seconds 2
  try{
   $probe=Join-Path $app 'scripts/windows/Test-NodeCastHealth.js'
   $argsList=@($probe,[string]$config.port)
   if($config.tlsCert){$argsList+=$config.tlsCert}
   & $config.node @argsList
   if($LASTEXITCODE -eq 0){$ready=$true;break}
  }catch{}
 }
 if(!$ready){throw 'Upgraded server did not respond.'}
 Write-Host "Upgrade complete. Previous application: $old; data backup: $backup"
}catch{
 Stop-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue
 if(Test-Path $old){
  if(Test-Path $app){Move-Item -LiteralPath $app -Destination (Join-Path $root ('failed-'+[guid]::NewGuid()))}
  Move-Item -LiteralPath $old -Destination $app
  # Preserve migrated data separately; restore the pre-upgrade snapshot.
  Move-Item -LiteralPath $config.data -Destination (Join-Path $root ('failed-data-'+[guid]::NewGuid()))
  Copy-Item -LiteralPath $backup -Destination $config.data -Recurse
 }
 Start-ScheduledTask -TaskName $task
 throw
}

#Requires -Version 5.1
[CmdletBinding()]
param([ValidateRange(1024,65535)][int]$Port=3296,[string]$MediaDirectory,[switch]$NoTray)
$ErrorActionPreference='Stop'
$source=(Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
$root=Join-Path $env:LOCALAPPDATA 'NodeCastEnhanced-Build296-Preview'
$app=Join-Path $root 'app'
$data=Join-Path $root 'data'
$configPath=Join-Path $root 'config.json'
$task='NodeCastEnhanced-Build296-Preview-'+[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$build=(Get-Content -Raw (Join-Path $source 'public/enhanced-build.json') | ConvertFrom-Json).build
if($build -ne '296-developer-preview'){throw 'Use the verified Build 296 Developer Preview archive, not a regular release.'}
$node=(Get-Command node.exe -ErrorAction Stop).Source
$npm=(Get-Command npm.cmd -ErrorAction Stop).Source
$version=& $node --version
if($LASTEXITCODE -ne 0 -or $version -notmatch '^v(22|24)\.'){throw 'Install Node.js 22 LTS or 24 LTS before continuing.'}
if(!$MediaDirectory){
 $ffmpeg=Get-Command ffmpeg.exe -CommandType Application -ErrorAction SilentlyContinue
 $ffprobe=Get-Command ffprobe.exe -CommandType Application -ErrorAction SilentlyContinue
 if($ffmpeg -and $ffprobe -and (Split-Path $ffmpeg.Source) -eq (Split-Path $ffprobe.Source)){
  $MediaDirectory=Split-Path $ffmpeg.Source
 }else{throw 'Install your own matched Windows FFmpeg and FFprobe pair, add its bin directory to PATH, or pass -MediaDirectory "C:\path\to\bin". The preview does not supply media binaries.'}
}
$MediaDirectory=(Resolve-Path -LiteralPath $MediaDirectory).Path
foreach($kind in @('ffmpeg','ffprobe')){
 $binary=Join-Path $MediaDirectory ($kind+'.exe')
 if(!(Test-Path -LiteralPath $binary -PathType Leaf)){throw "Missing local $kind.exe"}
 $lines=& $binary -version
 if($LASTEXITCODE -ne 0 -or !$lines){throw "Cannot execute local $kind.exe"}
 $first=[string]($lines | Select-Object -First 1)
 if($first -notmatch ('^'+$kind+' version (\S+)')){throw "Could not verify local $kind version"}
 if($kind -eq 'ffmpeg'){$mediaVersion=$Matches[1]}elseif($Matches[1] -ne $mediaVersion){throw 'Use FFmpeg and FFprobe from the same version/distribution.'}
}
New-Item -ItemType Directory -Force -Path $root,$data | Out-Null
foreach($dir in @($root,$data)){
 if((Get-Item -LiteralPath $dir -Force).Attributes -band [IO.FileAttributes]::ReparsePoint){throw 'Preview directory must not be redirected.'}
}
$existing=Test-Path -LiteralPath $app
if($existing){
 if(!(Test-Path -LiteralPath $configPath -PathType Leaf)){throw 'Incomplete preview installation; preserve the data and investigate.'}
 $config=Get-Content -Raw -LiteralPath $configPath | ConvertFrom-Json
 if($config.app -ne $app -or $config.data -ne $data -or $config.port -ne $Port -or $config.mediaPath -ne $MediaDirectory){throw 'Preview configuration changed. Stop the preview and investigate; existing files were preserved.'}
 $current=(Get-Content -Raw (Join-Path $app 'public/enhanced-build.json') | ConvertFrom-Json)
 $requested=(Get-Content -Raw (Join-Path $source 'public/enhanced-build.json') | ConvertFrom-Json)
 if(!$current.commit -or $current.commit -ne $requested.commit){throw 'A different preview is installed. No application or data was overwritten.'}
}else{
 if(Test-Path -LiteralPath $configPath){throw 'Unexpected preview configuration; existing files were preserved.'}
 if(Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue){throw "Preview port $Port is already in use."}
 if(Get-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue){throw 'Unexpected preview scheduled task; existing files were preserved.'}
 $stage=Join-Path $root ('stage-'+[guid]::NewGuid())
 New-Item -ItemType Directory -Path $stage | Out-Null
 try{
  foreach($name in @('server','public','scripts','package.json','package-lock.json','LICENSE','README.md','CHANGELOG.md')){
   Copy-Item -LiteralPath (Join-Path $source $name) -Destination $stage -Recurse
  }
  Push-Location $stage
  try{
   & $npm ci --omit=dev --omit=optional
   if($LASTEXITCODE -ne 0){throw 'Dependency install failed.'}
   & $node -e "require('better-sqlite3')(':memory:').close()"
   if($LASTEXITCODE -ne 0){throw 'Native SQLite check failed.'}
  }finally{Pop-Location}
  Move-Item -LiteralPath $stage -Destination $app
 }finally{if(Test-Path -LiteralPath $stage){Remove-Item -LiteralPath $stage -Recurse -Force}}
 $config=@{node=$node;app=$app;data=$data;port=$Port;host='127.0.0.1';mediaPath=$MediaDirectory}
 $config | ConvertTo-Json | Set-Content -LiteralPath $configPath -Encoding UTF8
}
$runner=Join-Path $app 'scripts/windows/Start-Build296Preview.ps1'
$action=New-ScheduledTaskAction -Execute (Join-Path $PSHOME 'powershell.exe') -Argument ('-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "'+$runner+'"') -WorkingDirectory $app
$settings=New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
$principal=New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel Limited
if(!(Get-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue)){
 Register-ScheduledTask -TaskName $task -Action $action -Settings $settings -Principal $principal | Out-Null
}
if((Get-ScheduledTask -TaskName $task).State -ne 'Running'){
 if(Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue){throw "Preview port $Port is already in use."}
 Start-ScheduledTask -TaskName $task
}
$probe=Join-Path $app 'scripts/windows/Test-NodeCastHealth.js'
$deadline=[DateTime]::UtcNow.AddMinutes(3)
$ready=$false
do{
 $ErrorActionPreference='Continue'
 try{& $node $probe ([string]$Port) '-' $build; $probeExit=$LASTEXITCODE}
 finally{$ErrorActionPreference='Stop'}
 if($probeExit -eq 0){$ready=$true;break}
 Start-Sleep -Seconds 2
}while([DateTime]::UtcNow -lt $deadline)
if(!$ready){throw "The preview did not become healthy. See $root\server-startup.log"}
if(!$NoTray){
 $tray=Join-Path $app 'scripts/windows/Manage-NodeCast.ps1'
 Start-Process -FilePath (Join-Path $PSHOME 'powershell.exe') -ArgumentList ('-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -STA -File "'+$tray+'" -DeveloperPreview') -WorkingDirectory $app
 Start-Process "http://127.0.0.1:$Port"
}
Write-Host "Build 296 Developer Preview is healthy: http://127.0.0.1:$Port. Separate data: $data"

[Setup]
AppId=NodeCastEnhanced
AppName=NodeCast Enhanced
AppVersion=0.1.0
DefaultDirName={localappdata}\NodeCastEnhancedSetup
PrivilegesRequired=lowest
OutputDir=..\..\dist
OutputBaseFilename=NodeCastEnhanced-Setup
Compression=lzma2
SolidCompression=yes
Uninstallable=no
[Files]
Source: "..\..\media\*"; DestDir: "{app}\media"; Flags: recursesubdirs createallsubdirs
Source: "..\..\server\*"; DestDir: "{app}\server"; Flags: recursesubdirs createallsubdirs
Source: "..\..\public\*"; DestDir: "{app}\public"; Flags: recursesubdirs createallsubdirs
Source: "..\..\scripts\*"; DestDir: "{app}\scripts"; Flags: recursesubdirs createallsubdirs
Source: "..\..\package.json"; DestDir: "{app}"
Source: "..\..\package-lock.json"; DestDir: "{app}"
Source: "..\..\LICENSE"; DestDir: "{app}"
Source: "..\..\README.md"; DestDir: "{app}"
Source: "..\..\CHANGELOG.md"; DestDir: "{app}"
[Run]
Filename: "powershell.exe"; Parameters: "-NoProfile -ExecutionPolicy Bypass -File ""{app}\scripts\windows\Setup-NodeCast.ps1"""; Flags: waituntilterminated

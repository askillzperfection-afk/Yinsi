# Installs Yinsi for this Windows user from YinsiApp.zip in the same folder.
# No administrator rights, nothing else is changed. Run it in PowerShell from
# the folder holding both files:
#   powershell -ExecutionPolicy Bypass -File .\Install-Yinsi.ps1
# (Make YinsiApp.zip with npm run dist, then zip dist\YinsiApp-win32-x64 as a folder named YinsiApp.)
param([string]$Dest = (Join-Path $env:LOCALAPPDATA 'Programs'), [switch]$NoShortcuts)
$ErrorActionPreference = 'Stop'
$zip = Join-Path $PSScriptRoot 'YinsiApp.zip'
if (-not (Test-Path $zip)) { throw "Put YinsiApp.zip in the same folder as this script ($PSScriptRoot)." }
if (Get-Process -Name YinsiApp -ErrorAction SilentlyContinue) { throw 'Close Yinsi first (every Yinsi window), then run this again.' }

$app = Join-Path $Dest 'YinsiApp'
Write-Host 'Unpacking Yinsi (about 350 MB; this takes up to a minute)...'
Unblock-File $zip
if (Test-Path $app) { Remove-Item $app -Recurse -Force }
New-Item -ItemType Directory -Force $Dest | Out-Null
Add-Type -AssemblyName System.IO.Compression.FileSystem
[System.IO.Compression.ZipFile]::ExtractToDirectory($zip, $Dest)
Get-ChildItem $app -Recurse -File | Unblock-File

$exe = Join-Path $app 'YinsiApp.exe'
$need = 'YinsiApp.exe', 'resources.pak', 'icudtl.dat', 'ffmpeg.dll', 'resources\app.asar'
$missing = $need | Where-Object { -not (Test-Path (Join-Path $app $_)) }
if ($missing) { throw "The unpacked app is incomplete (missing $($missing -join ', ')). The download may be damaged: get YinsiApp.zip again." }

$sh = New-Object -ComObject WScript.Shell
foreach ($dir in $(if ($NoShortcuts) { @() } else { @([Environment]::GetFolderPath('Desktop'), (Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs')) })) {
  $lnk = $sh.CreateShortcut((Join-Path $dir 'Yinsi App.lnk'))
  $lnk.TargetPath = $exe
  $lnk.WorkingDirectory = $app
  $lnk.IconLocation = "$exe,0"
  $lnk.Description = 'Yinsi'
  $lnk.Save()
}
Write-Host "Installed in $app"
Write-Host 'A Yinsi App shortcut is on your Desktop and in the Start menu. Start it from there.'

# Installs the "Screens On" / "Screens Off" desktop shortcuts on this Windows PC.
# Copies power-all.ps1 (bundled next to this file) to C:\Tools and creates two .lnk files
# on the current user's Desktop that run it hidden with -State on / -State off.
param(
  [string]$ToolsDir = 'C:\Tools',
  [string]$Desktop  = [Environment]::GetFolderPath('Desktop')
)
$ErrorActionPreference = 'Stop'

$src = Join-Path $PSScriptRoot 'power-all.ps1'
if (-not (Test-Path $src)) { throw "power-all.ps1 not found next to install.ps1 ($src)" }

New-Item -ItemType Directory -Force $ToolsDir | Out-Null
$dest = Join-Path $ToolsDir 'power-all.ps1'
Copy-Item $src $dest -Force
Unblock-File $dest -ErrorAction SilentlyContinue

$ps = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$sh = New-Object -ComObject WScript.Shell

$items = @(
  @{ Name = 'Screens On';  State = 'on';  Icon = 102 },
  @{ Name = 'Screens Off'; State = 'off'; Icon = 100 }
)
foreach ($i in $items) {
  $lnkPath = Join-Path $Desktop ("{0}.lnk" -f $i.Name)
  $l = $sh.CreateShortcut($lnkPath)
  $l.TargetPath       = $ps
  $l.Arguments        = "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$dest`" -State $($i.State)"
  $l.WorkingDirectory = $ToolsDir
  $l.IconLocation     = "$env:SystemRoot\System32\imageres.dll,$($i.Icon)"
  $l.WindowStyle      = 7   # minimized
  $l.Description      = $i.Name
  $l.Save()
  Write-Output "Created: $lnkPath"
}
Write-Output "Script:  $dest"

---
name: screen-power-shortcuts
description: Install the "Screens On" and "Screens Off" desktop shortcuts on a Windows PC. They turn every external DDC/CI monitor off (standby) or back on with one double-click. Use when the user asks to add/install/set up the Screens On / Screens Off shortcuts, monitor power shortcuts, or "turn screens off" buttons on this or another computer.
---

# Screen power shortcuts (Screens On / Screens Off)

Two Desktop shortcuts that power **all** DDC/CI monitors off (standby) or on, using the Windows
`dxva2.dll` monitor API (VCP code `0xD6`: `4` = off, `1` = on). No third-party tools needed.

Bundled files (in this skill's folder):
- `power-all.ps1` - the script the shortcuts run (`-State on` | `-State off`).
- `install.ps1` - copies `power-all.ps1` to `C:\Tools` and creates both `.lnk` files on the Desktop.

## Install

Run the installer from this skill's folder (no admin needed unless `C:\Tools` can't be created):

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File "$HOME\.claude\skills\screen-power-shortcuts\install.ps1"
```

Optional: `-ToolsDir <path>` to put the script elsewhere, `-Desktop <path>` for a different Desktop
(e.g. a OneDrive-redirected one; the default already uses the real Desktop folder).

The installer overwrites existing shortcuts / script of the same name - that's intended (re-run = repair).

## Verify

1. Confirm both shortcuts exist and point at the script:
   ```powershell
   $sh = New-Object -ComObject WScript.Shell
   'Screens On','Screens Off' | % { $l=$sh.CreateShortcut("$([Environment]::GetFolderPath('Desktop'))\$_.lnk"); "$_ -> $($l.Arguments)" }
   ```
2. Do NOT test "off" without asking the user first - it blanks their screens. If they agree, run
   `powershell -NoProfile -ExecutionPolicy Bypass -File C:\Tools\power-all.ps1 -State on` (harmless) and check
   each line says `accepted=True`.

## Troubleshooting

- `accepted=False` or no monitors listed: the monitor has DDC/CI disabled (turn it on in the monitor's OSD menu),
  or it's a laptop's built-in panel / a dock/adapter that doesn't pass DDC/CI. Built-in laptop screens are not controlled.
- Some monitors ignore `4` (off) but accept `5` (power-off). If "off" does nothing, try editing `$val` in
  `power-all.ps1` from `4` to `5`.
- Monitors that fully power off may not respond to "on" over DDC/CI - wake them with their power button or input.

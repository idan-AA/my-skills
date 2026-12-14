param([ValidateSet('off','on')][string]$State = 'off')
# Powers ALL DDC/CI monitors off (standby) or on via VCP 0xD6.
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class MonAll {
  public delegate bool MonitorEnumProc(IntPtr hMonitor, IntPtr hdc, IntPtr lprcMonitor, IntPtr dwData);
  [DllImport("user32.dll")] public static extern bool EnumDisplayMonitors(IntPtr hdc, IntPtr lprcClip, MonitorEnumProc lpfnEnum, IntPtr dwData);
  [StructLayout(LayoutKind.Sequential)] public struct PHYSICAL_MONITOR {
    public IntPtr hPhysicalMonitor;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst=128)] public string szPhysicalMonitorDescription;
  }
  [DllImport("dxva2.dll")] public static extern bool GetNumberOfPhysicalMonitorsFromHMONITOR(IntPtr hMonitor, out uint n);
  [DllImport("dxva2.dll")] public static extern bool GetPhysicalMonitorsFromHMONITOR(IntPtr hMonitor, uint size, [Out] PHYSICAL_MONITOR[] arr);
  [DllImport("dxva2.dll")] public static extern bool SetVCPFeature(IntPtr hMonitor, byte code, uint value);
  [DllImport("dxva2.dll")] public static extern bool DestroyPhysicalMonitor(IntPtr hMonitor);
}
"@
$mons = New-Object System.Collections.Generic.List[object]
$cb = [MonAll+MonitorEnumProc]{
  param($h,$hdc,$rect,$data)
  [uint32]$n=0
  if ([MonAll]::GetNumberOfPhysicalMonitorsFromHMONITOR($h,[ref]$n) -and $n -gt 0) {
    $arr = New-Object 'MonAll+PHYSICAL_MONITOR[]' $n
    if ([MonAll]::GetPhysicalMonitorsFromHMONITOR($h,$n,$arr)) { foreach($pm in $arr){ $mons.Add($pm) } }
  }
  return $true
}
[void][MonAll]::EnumDisplayMonitors([IntPtr]::Zero,[IntPtr]::Zero,$cb,[IntPtr]::Zero)
$val = if ($State -eq 'off') { [uint32]4 } else { [uint32]1 }
$i=0
foreach ($pm in $mons) { $i++; $ok=[MonAll]::SetVCPFeature($pm.hPhysicalMonitor,[byte]0xD6,$val); Write-Output ("Monitor {0}: power {1} accepted={2}" -f $i,$State,$ok) }
foreach ($pm in $mons) { [void][MonAll]::DestroyPhysicalMonitor($pm.hPhysicalMonitor) }

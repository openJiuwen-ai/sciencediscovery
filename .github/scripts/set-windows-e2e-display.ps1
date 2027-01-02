$ErrorActionPreference = 'Stop'

$useWin32 = $true
if (Get-Command Set-DisplayResolution -ErrorAction SilentlyContinue) {
  try {
    Set-DisplayResolution -Width 1920 -Height 1080 -Force -ErrorAction Stop
    $useWin32 = $false
  } catch {
    Write-Host "Set-DisplayResolution unavailable for this runner; using Win32 display API: $_"
  }
}
if ($useWin32) {
  Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class DisplayModeHelper {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct DEVMODE {
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string dmDeviceName;
    public ushort dmSpecVersion, dmDriverVersion, dmSize, dmDriverExtra;
    public uint dmFields;
    public int dmPositionX, dmPositionY;
    public uint dmDisplayOrientation, dmDisplayFixedOutput;
    public short dmColor, dmDuplex, dmYResolution, dmTTOption, dmCollate;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string dmFormName;
    public ushort dmLogPixels;
    public uint dmBitsPerPel, dmPelsWidth, dmPelsHeight, dmDisplayFlags, dmDisplayFrequency;
    public uint dmICMMethod, dmICMIntent, dmMediaType, dmDitherType, dmReserved1, dmReserved2;
    public uint dmPanningWidth, dmPanningHeight;
  }
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern bool EnumDisplaySettings(string deviceName, int modeNum, ref DEVMODE devMode);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int ChangeDisplaySettings(ref DEVMODE devMode, uint flags);
  [DllImport("user32.dll")] public static extern int GetSystemMetrics(int index);
}
"@
  $mode = New-Object DisplayModeHelper+DEVMODE
  $mode.dmSize = [uint16][Runtime.InteropServices.Marshal]::SizeOf($mode)
  $target = $null
  for ($i = 0; [DisplayModeHelper]::EnumDisplaySettings($null, $i, [ref]$mode); $i++) {
    if ($mode.dmPelsWidth -ge 1600 -and $mode.dmPelsHeight -ge 1000) {
      $score = [math]::Abs([int]$mode.dmPelsWidth - 1920) + [math]::Abs([int]$mode.dmPelsHeight - 1080)
      if ($null -eq $target -or $score -lt $target.Score) {
        $target = [pscustomobject]@{ Width=[int]$mode.dmPelsWidth; Height=[int]$mode.dmPelsHeight; Score=$score; Frequency=$mode.dmDisplayFrequency }
      }
    }
    $mode = New-Object DisplayModeHelper+DEVMODE
    $mode.dmSize = [uint16][Runtime.InteropServices.Marshal]::SizeOf($mode)
  }
  if ($null -eq $target) { throw 'Runner exposes no display mode of at least 1600x1000.' }
  $mode = New-Object DisplayModeHelper+DEVMODE
  $mode.dmSize = [uint16][Runtime.InteropServices.Marshal]::SizeOf($mode)
  $found = $false
  for ($i = 0; [DisplayModeHelper]::EnumDisplaySettings($null, $i, [ref]$mode); $i++) {
    if ($mode.dmPelsWidth -eq $target.Width -and $mode.dmPelsHeight -eq $target.Height) { $found = $true; break }
    $mode = New-Object DisplayModeHelper+DEVMODE
    $mode.dmSize = [uint16][Runtime.InteropServices.Marshal]::SizeOf($mode)
  }
  if (-not $found) { throw "Could not reload display mode $($target.Width)x$($target.Height)." }
  $mode.dmFields = $mode.dmFields -bor 0x80000 -bor 0x100000
  $result = [DisplayModeHelper]::ChangeDisplaySettings([ref]$mode, 0)
  if ($result -ne 0) { throw "ChangeDisplaySettings failed with code $result for $($target.Width)x$($target.Height)." }
}
Start-Sleep -Seconds 2
Add-Type -AssemblyName System.Windows.Forms
$bounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
Write-Host "Windows E2E display resolution: $($bounds.Width)x$($bounds.Height)"
if ($bounds.Width -lt 1600 -or $bounds.Height -lt 1000) {
  throw "Expected at least 1600x1000, got $($bounds.Width)x$($bounds.Height)."
}

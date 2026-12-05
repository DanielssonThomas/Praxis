param(
  [Parameter(Mandatory)][int]$AppPid,
  [Parameter(Mandatory)][string]$ExpectedBinary,
  [Parameter(Mandatory)][ValidateSet('open', 'sample', 'lock', 'close')][string]$Operation,
  [string]$Screenshot
)
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -cne 'true') { throw 'Requires disposable hosted Windows' }
$owned = Get-CimInstance Win32_Process -Filter "ProcessId=$AppPid"
if (!$owned -or $owned.ExecutablePath -ne $ExpectedBinary) { throw 'App PID is outside the fixture' }
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$condition = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ProcessIdProperty,$AppPid)
$tree = [Windows.Automation.TreeScope]::Descendants
$desktop = [Windows.Automation.AutomationElement]::RootElement
$window = $desktop.FindFirst([Windows.Automation.TreeScope]::Children,$condition)
if (!$window) { throw 'Native app window has not opened' }
$types = [Windows.Automation.ControlType]
function Find-Control([string]$Text, $Kind) {
  $window.FindAll($tree,[Windows.Automation.Condition]::TrueCondition) |
    Where-Object { !$_.Current.IsOffscreen -and $_.Current.Name -ceq $Text -and (!$Kind -or $_.Current.ControlType -eq $Kind) } |
    Select-Object -First 1
}
function Wait-Control([string]$Text,$Kind) {
  for($i=0;$i -lt 30;$i++) { $control=Find-Control $Text $Kind; if($control){return $control}; Start-Sleep -Milliseconds 400 }
  throw "Native fixture control unavailable: $Text"
}
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class FixturePointer {
  [StructLayout(LayoutKind.Sequential)] public struct Point { public int X, Y; }
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(Point point);
  [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr handle, uint order);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint dx, uint dy, uint data, UIntPtr extra);
}
"@
function Invoke-Control($Control) {
  $pattern=$null
  if($Control.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern,[ref]$pattern)){
    $pattern.Invoke(); return
  }
  $pattern=$null
  if($Control.TryGetCurrentPattern([Windows.Automation.ExpandCollapsePattern]::Pattern,[ref]$pattern)){
    $pattern.Expand(); return
  }
  $ownedHwnd=[IntPtr]$window.Current.NativeWindowHandle
  if($ownedHwnd -eq [IntPtr]::Zero){throw 'Missing the owned fixture window handle'}
  $shell=New-Object -ComObject WScript.Shell
  $null=$shell.AppActivate($AppPid)
  Start-Sleep -Milliseconds 400
  if([FixturePointer]::GetForegroundWindow() -ne $ownedHwnd){throw 'The private fixture did not take foreground for native click'}
  $rect=$Control.Current.BoundingRectangle
  if($rect.Width -lt 2 -or $rect.Height -lt 2){throw 'The native fixture control has no visible hit target'}
  $point=[FixturePointer+Point]::new()
  $point.X=[int]($rect.X+$rect.Width/2)
  $point.Y=[int]($rect.Y+$rect.Height/2)
  $hit=[FixturePointer]::WindowFromPoint($point)
  if($hit -eq [IntPtr]::Zero -or [FixturePointer]::GetAncestor($hit,2) -ne $ownedHwnd){throw 'The target control is outside the owned app window'}
  if(![FixturePointer]::SetCursorPos($point.X,$point.Y)){throw 'Failed to place the native fixture pointer'}
  [FixturePointer]::mouse_event(2,0,0,0,[UIntPtr]::Zero)
  [FixturePointer]::mouse_event(4,0,0,0,[UIntPtr]::Zero)
}
switch($Operation) {
  'open' {
     Invoke-Control (Wait-Control 'Menu' $types::Button)
     Invoke-Control (Wait-Control 'Overview' $types::Hyperlink)
  }
  'lock' { Invoke-Control (Wait-Control 'Lock overview' $types::Button) }
  'close' { Invoke-Control (Wait-Control 'Close window' $types::Button) }
}
if($Operation -eq 'close'){return}
if($Screenshot) {
  try {
    Add-Type -AssemblyName System.Drawing
    $bounds=$window.Current.BoundingRectangle
    if($bounds.Width -ge 32 -and $bounds.Height -ge 32 -and $bounds.Width -le 4000 -and $bounds.Height -le 3000){
      $image=[Drawing.Bitmap]::new([int]$bounds.Width,[int]$bounds.Height)
      $graphics=[Drawing.Graphics]::FromImage($image)
      try {
        $graphics.CopyFromScreen([int]$bounds.X,[int]$bounds.Y,0,0,$image.Size)
        $image.Save($Screenshot,[Drawing.Imaging.ImageFormat]::Png)
      } finally { $graphics.Dispose(); $image.Dispose() }
    }
  } catch { [Console]::Error.WriteLine('The native screenshot was unavailable') }
}
[ordered]@{
  overview=[bool](Find-Control 'Overview' $null); setup=[bool](Find-Control 'Setup' $null);
  reconnecting=[bool](Find-Control ('Reconnecting to the Hermes Manager' + [char]0x2026) $null);
  pane=[bool](Find-Control 'Disposable Overview assignment' $null);
  expand=[bool]((Find-Control 'Expand Disposable Overview assignment' $types::Button) -or (Find-Control 'Expand' $types::Button));
  command=[bool](Find-Control 'Command' $types::Edit); lock=[bool](Find-Control 'Lock overview' $types::Button);
  health=[bool](Find-Control 'System health' $types::Hyperlink); explicitlyLocked=[bool](Find-Control 'Overview locked.' $null)
} | ConvertTo-Json -Compress

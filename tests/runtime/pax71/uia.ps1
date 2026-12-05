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
function Invoke-Control($Control) { $Control.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern).Invoke() }
switch($Operation) {
  'open' {
     $field=Wait-Control 'Command' $types::Edit
     $field.SetFocus()
     if(![Windows.Automation.AutomationElement]::FocusedElement.Equals($field)){throw 'The installed fixture command did not receive focus'}
     Add-Type -AssemblyName System.Windows.Forms
     [Windows.Forms.SendKeys]::SendWait('/overview{ENTER}')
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

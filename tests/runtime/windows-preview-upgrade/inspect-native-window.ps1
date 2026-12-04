param(
  [Parameter(Mandatory)][int]$ApplicationId,
  [Parameter(Mandatory)][string]$ExpectedBinary,
  [Parameter(Mandatory)][string]$Version,
  [Parameter(Mandatory)][string]$Evidence,
  [Parameter(Mandatory)][string]$Name,
  [switch]$VerifyHealth,
  [switch]$Relaunch
)
$ErrorActionPreference = 'Stop'
$owned = Get-CimInstance Win32_Process -Filter "ProcessId=$ApplicationId"
if (!$owned -or $owned.ExecutablePath -ne $ExpectedBinary) { throw 'Fixture no longer owns this application' }
$children = @(Get-CimInstance Win32_Process -Filter "ParentProcessId=$ApplicationId" | ForEach-Object {
  [ordered]@{ name = $_.Name; session = $_.SessionId; extensionPortInCommand = [bool]($_.CommandLine -match '--remote-debugging-port=49374\b') }
})
$runtime = Join-Path ${env:ProgramFiles(x86)} 'Microsoft\EdgeWebView\Application'
$details = [ordered]@{
  session = $owned.SessionId; shellSession = (Get-Process -Id $PID).SessionId
  shellInteractive = [Environment]::UserInteractive
  mainWindowPresent = (Get-Process -Id $ApplicationId).MainWindowHandle -ne [IntPtr]::Zero
  webviewProfileExists = Test-Path -LiteralPath $env:WEBVIEW2_USER_DATA_FOLDER
  runtimeVersions = @(Get-ChildItem -LiteralPath $runtime -Directory -ErrorAction SilentlyContinue |
    Where-Object { $_.Name -match '^\d+\.\d+\.\d+\.\d+$' } | Select-Object -ExpandProperty Name)
  children = $children
}
$details | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath (Join-Path $Evidence "$Name-window.json")
if (!$VerifyHealth) { return }
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName System.Windows.Forms
$condition = New-Object System.Windows.Automation.PropertyCondition(
  [System.Windows.Automation.AutomationElement]::ProcessIdProperty, $ApplicationId)
$tree = [System.Windows.Automation.TreeScope]::Descendants
$desktop = [System.Windows.Automation.AutomationElement]::RootElement
$window = $desktop.FindFirst([System.Windows.Automation.TreeScope]::Children, $condition)
if (!$window) { throw 'The installed process has no accessible desktop window' }
function Find-FixtureElement([string]$ExpectedName, $ControlType) {
  $window.FindAll($tree, [System.Windows.Automation.Condition]::TrueCondition) |
    Where-Object { $_.Current.Name -eq $ExpectedName -and (!$ControlType -or $_.Current.ControlType -eq $ControlType) } |
    Select-Object -First 1
}
function Wait-FixtureElement([string]$ExpectedName, $ControlType) {
  for ($attempt=0; $attempt -lt 30; $attempt++) {
    $item = Find-FixtureElement $ExpectedName $ControlType
    if ($item) { return $item }
    Start-Sleep -Milliseconds 400
  }
  throw "Installed native control unavailable: $ExpectedName"
}
function Invoke-FixtureAction($Item) {
  $Item.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
}
$types = [System.Windows.Automation.ControlType]
$launchSurface = $null
for ($attempt=0; $attempt -lt 40 -and !$launchSurface; $attempt++) {
  if (Find-FixtureElement 'Command' $types::Edit) { $launchSurface = 'Workspace'; break }
  if ((Find-FixtureElement 'Setup' $types::Text) -and (Find-FixtureElement 'System health' $types::Hyperlink)) { $launchSurface = 'Setup'; break }
  Start-Sleep -Milliseconds 400
}
if (!$launchSurface) { throw 'Neither native Setup nor the verified workspace opened.' }
if ($launchSurface -eq 'Workspace') {
  $entered = $false
  for ($attempt=0; $attempt -lt 6 -and !$entered; $attempt++) {
    $healthCommand = Wait-FixtureElement 'Command' $types::Edit
    $healthCommand.SetFocus()
    [System.Windows.Forms.SendKeys]::SendWait('^a/health')
    Start-Sleep -Milliseconds 450
    $value = $null
    $entered = $healthCommand.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern,[ref]$value) -and
      $value.Current.Value -eq '/health'
    if (!$entered) {
      $entered = [bool]($window.FindAll($tree, [System.Windows.Automation.Condition]::TrueCondition) |
        Where-Object { $_.Current.Name -match 'System health$' -and !$_.Current.IsOffscreen } | Select-Object -First 1)
    }
  }
  if (!$entered) { throw 'The verified workspace did not expose a populated /health command field.' }
  [System.Windows.Forms.SendKeys]::SendWait('{ENTER}')
} else {
  Invoke-FixtureAction (Wait-FixtureElement 'System health' $types::Hyperlink)
}
$null = Wait-FixtureElement ('Praxis ' + $Version + ' ' + [char]0xB7 + ' preview')
$null = Wait-FixtureElement 'Last Jira sync'
$hostHealth = Wait-FixtureElement 'Local host' $types::Group
$available = $hostHealth.FindFirst($tree, (New-Object System.Windows.Automation.PropertyCondition(
  [System.Windows.Automation.AutomationElement]::NameProperty, 'Available')))
if (!$available) { throw 'The installed native Local host check did not report Available' }
$uiReceipt = if ($Relaunch) { 'relaunch-native-ui.json' } else { 'native-ui.json' }
[ordered]@{
  applicationVersion = $Version; channel = 'preview'; launchSurface = 'installed Windows UI Automation'
  openedAppSurface = $launchSurface; host = 'available'; route = 'System health'
} | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $Evidence $uiReceipt)
$capture = 'unavailable'
try {
  Add-Type -AssemblyName System.Drawing
  $bounds = $window.Current.BoundingRectangle
  if ($bounds.Width -ge 32 -and $bounds.Height -ge 32 -and $bounds.Width -le 4000 -and $bounds.Height -le 3000) {
    $image = New-Object System.Drawing.Bitmap([int]$bounds.Width,[int]$bounds.Height)
    $graphics = [Drawing.Graphics]::FromImage($image)
    try {
      $graphics.CopyFromScreen([int]$bounds.X,[int]$bounds.Y,0,0,$image.Size)
      $image.Save((Join-Path $Evidence 'installed-system-health.png'),[Drawing.Imaging.ImageFormat]::Png)
    } finally { $graphics.Dispose(); $image.Dispose() }
  }
} catch { Write-Output 'Native screenshot was unavailable.' }
if ($Relaunch) {
  Invoke-FixtureAction (Wait-FixtureElement 'Close window' $types::Button)
  return
}
try {
  Invoke-FixtureAction (Wait-FixtureElement 'Export redacted diagnostics' $types::Button)
  $file = Join-Path $Evidence 'private-native-export.json'
  $editCondition = [System.Windows.Automation.PropertyCondition]::new(
    [System.Windows.Automation.AutomationElement]::ControlTypeProperty, $types::Edit)
  $saveCondition = [System.Windows.Automation.AndCondition]::new(
    [System.Windows.Automation.PropertyCondition]::new(
      [System.Windows.Automation.AutomationElement]::NameProperty, 'Save'),
    [System.Windows.Automation.PropertyCondition]::new(
      [System.Windows.Automation.AutomationElement]::ControlTypeProperty, $types::Button))
  for ($attempt=0; $attempt -lt 30; $attempt++) {
    foreach ($candidate in $desktop.FindAll([System.Windows.Automation.TreeScope]::Children, $condition)) {
      $dialogSave = $candidate.FindFirst($tree, $saveCondition)
      if (!$dialogSave) { continue }
      foreach ($editor in $candidate.FindAll($tree, $editCondition)) {
        $pattern = $null
        if ($editor.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$pattern) -and !$pattern.Current.IsReadOnly) {
          $filenamePattern = $pattern
          $save = $dialogSave
          break
        }
      }
      if ($filenamePattern) { break }
    }
    if ($filenamePattern -and $save) { break }
    Start-Sleep -Milliseconds 300
  }
  if (!$filenamePattern -or !$save) { throw 'Native diagnostic save dialog was unavailable to UI Automation' }
  $filenamePattern.SetValue($file)
  Invoke-FixtureAction $save
  for ($attempt=0; $attempt -lt 30 -and !(Test-Path -LiteralPath $file -PathType Leaf); $attempt++) { Start-Sleep -Milliseconds 300 }
  $diagnostic = Get-Content -LiteralPath $file -Raw | ConvertFrom-Json
  if ($diagnostic.version -cne $Version -or $diagnostic.channel -cne 'preview' -or
      @($diagnostic.checks).Count -ne 10) { throw 'The native export did not describe the exact preview' }
  [ordered]@{
    version = $diagnostic.version; channel = $diagnostic.channel
    checks = @($diagnostic.checks | Select-Object id,state,checkedAt,observedAt)
  } | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath (Join-Path $Evidence 'native-diagnostics.json')
  $capture = 'verified'
} catch {
  Write-Output 'Native file dialog automation did not capture a verified export.'
  foreach ($candidate in $desktop.FindAll([System.Windows.Automation.TreeScope]::Children, $condition)) {
    if ($candidate.Current.NativeWindowHandle -eq $window.Current.NativeWindowHandle -or $candidate.Current.ClassName -ne '#32770') { continue }
    $dialog = $null
    if ($candidate.TryGetCurrentPattern([System.Windows.Automation.WindowPattern]::Pattern, [ref]$dialog)) { $dialog.Close() }
  }
}
[ordered]@{ nativeExport = $capture } | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $Evidence 'native-export-status.json')
Invoke-FixtureAction (Wait-FixtureElement 'Close window' $types::Button)

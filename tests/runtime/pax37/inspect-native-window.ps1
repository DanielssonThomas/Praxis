param(
  [Parameter(Mandatory)][int]$ApplicationId,
  [Parameter(Mandatory)][string]$ExpectedBinary,
  [Parameter(Mandatory)][string]$Version,
  [Parameter(Mandatory)][string]$Evidence,
  [Parameter(Mandatory)][string]$Name,
  [switch]$VerifyHealth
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
$null = Wait-FixtureElement 'Setup'
Invoke-FixtureAction (Wait-FixtureElement 'System health' $types::Hyperlink)
$null = Wait-FixtureElement ('Praxis ' + $Version + ' ' + [char]0xB7 + ' preview')
$null = Wait-FixtureElement 'Last Jira sync'
$hostHealth = Wait-FixtureElement 'Local host' $types::Group
$available = $hostHealth.FindFirst($tree, (New-Object System.Windows.Automation.PropertyCondition(
  [System.Windows.Automation.AutomationElement]::NameProperty, 'Available')))
if (!$available) { throw 'The installed native Local host check did not report Available' }
Invoke-FixtureAction (Wait-FixtureElement 'Export redacted diagnostics' $types::Button)
$file = Join-Path $Evidence 'private-native-export.json'
$editCondition = [System.Windows.Automation.PropertyCondition]::new(
  [System.Windows.Automation.AutomationElement]::AutomationIdProperty, '1001')
$saveCondition = [System.Windows.Automation.PropertyCondition]::new(
  [System.Windows.Automation.AutomationElement]::NameProperty, 'Save')
for ($attempt=0; $attempt -lt 30; $attempt++) {
  foreach ($candidate in $desktop.FindAll([System.Windows.Automation.TreeScope]::Children, $condition)) {
    $filename = $candidate.FindFirst($tree, $editCondition)
    if ($filename) { $save = $candidate.FindFirst($tree, $saveCondition); break }
  }
  if ($filename -and $save) { break }
  Start-Sleep -Milliseconds 300
}
if (!$filename -or !$save) { throw 'Native diagnostic save dialog did not open' }
$filename.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern).SetValue($file)
Invoke-FixtureAction $save
for ($attempt=0; $attempt -lt 30 -and !(Test-Path -LiteralPath $file -PathType Leaf); $attempt++) { Start-Sleep -Milliseconds 300 }
$diagnostic = Get-Content -LiteralPath $file -Raw | ConvertFrom-Json
if ($diagnostic.version -cne $Version -or $diagnostic.channel -cne 'preview' -or
    @($diagnostic.checks).Count -ne 10) { throw 'The native export did not describe the exact preview' }
[ordered]@{
  version = $diagnostic.version; channel = $diagnostic.channel
  checks = @($diagnostic.checks | Select-Object id,state,checkedAt,observedAt)
} | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath (Join-Path $Evidence 'native-diagnostics.json')
[ordered]@{
  applicationVersion = $Version; channel = 'preview'; launchSurface = 'installed Windows UI Automation'
  setupWasVisible = $true; host = 'available'; route = 'System health'
} | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $Evidence 'native-ui.json')
Invoke-FixtureAction (Wait-FixtureElement 'Close window' $types::Button)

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
  [ordered]@{ name = $_.Name; session = $_.SessionId; extensionPortInCommand = [bool]($_.CommandLine -match '--remote-debugging-port=49374(?:\s|$)') }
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
$null = Wait-FixtureElement "Praxis $Version · preview"
$null = Wait-FixtureElement 'Last Jira sync'
$hostHealth = Wait-FixtureElement 'Local host' $types::Group
$available = $hostHealth.FindFirst($tree, (New-Object System.Windows.Automation.PropertyCondition(
  [System.Windows.Automation.AutomationElement]::NameProperty, 'Available')))
if (!$available) { throw 'The installed native Local host check did not report Available' }
[ordered]@{
  applicationVersion = $Version; channel = 'preview'; launchSurface = 'installed Windows UI Automation'
  setupWasVisible = $true; host = 'available'; route = 'System health'
} | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $Evidence 'native-ui.json')
Invoke-FixtureAction (Wait-FixtureElement 'Close window' $types::Button)

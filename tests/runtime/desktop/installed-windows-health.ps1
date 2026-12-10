$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_OS -ne 'Windows') {
  throw 'Use the disposable Windows packaging runner.'
}
$root = Join-Path $env:RUNNER_TEMP 'praxis-installed-validation'
$expected = (Resolve-Path (Join-Path $root 'install/praxis-desktop.exe')).Path
if ($env:PRAXIS_TEST_WINDOWS_INSTALL -ne $expected) { throw 'Incorrect installed executable.' }

Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$automation = [System.Windows.Automation.AutomationElement]
$scope = [System.Windows.Automation.TreeScope]::Descendants

function Find-Control($window, [string]$name, $controlType, [bool]$enabled = $false) {
  $conditions = @(
    [System.Windows.Automation.PropertyCondition]::new($automation::NameProperty, $name),
    [System.Windows.Automation.PropertyCondition]::new($automation::ControlTypeProperty, $controlType)
  )
  $condition = [System.Windows.Automation.AndCondition]::new($conditions[0], $conditions[1])
  $deadline = [DateTime]::UtcNow.AddSeconds(35)
  do {
    try {
      $item = $window.FindFirst($scope, $condition)
      if ($item -and (!$enabled -or $item.Current.IsEnabled)) { return $item }
    } catch [System.Windows.Automation.ElementNotAvailableException] { }
    Start-Sleep -Milliseconds 250
  } while ([DateTime]::UtcNow -lt $deadline)
  throw "The installed window did not expose '$name'."
}

function Invoke-Link($window, [string]$name) {
  $link = Find-Control $window $name ([System.Windows.Automation.ControlType]::Hyperlink) $true
  $link.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
}

$start = [Diagnostics.ProcessStartInfo]::new($expected)
$start.UseShellExecute = $false
$start.WorkingDirectory = Split-Path $expected
$start.EnvironmentVariables.Clear()
foreach ($key in @('SystemRoot','windir','USERPROFILE','LOCALAPPDATA','APPDATA','TEMP','TMP','PATH','ProgramFiles','ProgramFiles(x86)','ProgramW6432','ProgramData','COMSPEC','SystemDrive','USERNAME','USERDOMAIN','COMPUTERNAME','PROCESSOR_ARCHITECTURE')) {
  $value = [Environment]::GetEnvironmentVariable($key)
  if ($value) { $start.EnvironmentVariables[$key] = $value }
}
$start.EnvironmentVariables['WEBVIEW2_USER_DATA_FOLDER'] = Join-Path $root 'webview'
$start.EnvironmentVariables['HERMES_HOME'] = Join-Path $root 'hermes'
$app = [Diagnostics.Process]::Start($start)
try {
  $deadline = [DateTime]::UtcNow.AddSeconds(45)
  do {
    $app.Refresh()
    if ($app.HasExited) { throw "Installed app exited with $($app.ExitCode)." }
    if ($app.MainWindowHandle -ne [IntPtr]::Zero) { break }
    Start-Sleep -Milliseconds 250
  } while ([DateTime]::UtcNow -lt $deadline)
  if ($app.MainWindowHandle -eq [IntPtr]::Zero) { throw 'The installed app did not create its window.' }
  $window = $automation::FromHandle($app.MainWindowHandle)
  Invoke-Link $window 'System health'
  $null = Find-Control $window 'Export redacted diagnostics' ([System.Windows.Automation.ControlType]::Button) $true
  Invoke-Link $window 'Open Setup'
  $null = Find-Control $window 'System health' ([System.Windows.Automation.ControlType]::Hyperlink) $true
  Write-Output 'Installed Setup opened System health, received a native health snapshot and returned to Setup.'
} finally {
  if (!$app.HasExited) {
    $null = $app.CloseMainWindow()
    if (!$app.WaitForExit(8000)) {
      & "$env:SystemRoot/System32/taskkill.exe" /PID $app.Id /T /F | Out-Null
    }
  }
  $app.Dispose()
}

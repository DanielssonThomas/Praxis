$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_OS -ne 'Windows') {
  throw 'Use the disposable Windows packaging runner.'
}
$root = Join-Path $env:RUNNER_TEMP 'praxis-installed-validation'
$expected = (Resolve-Path (Join-Path $root 'install/praxis-desktop.exe')).Path
if ($env:PRAXIS_TEST_WINDOWS_INSTALL -ne $expected) { throw 'Incorrect installed executable.' }

. (Join-Path $PSScriptRoot 'windows-health-controls.ps1')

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
  Invoke-PraxisHealthNavigation $app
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

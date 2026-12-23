$ErrorActionPreference = 'Stop'
[Console]::WriteLine('Loading Windows health controls.')
. (Join-Path $PSScriptRoot 'windows-health-controls.ps1')

# Simulated automation elements only. No desktop, process, or real control is queried.
function Get-PraxisWindowElement($handle) {
  $script:handles += $handle.ToInt32()
  if ($script:scenario -eq 'empty' -and $script:handles.Count -eq 1) {
    $script:app.MainWindowHandle = [IntPtr]22
    return
  }
  $owner = if ($script:scenario -eq 'foreign') { 999 } else { $script:app.Id }
  $window = [pscustomobject]@{ Current = @{ ProcessId = $owner } }
  $window | Add-Member -MemberType ScriptMethod -Name FindFirst -Value {
    param($scope, $condition)
    if ($scope -ne [System.Windows.Automation.TreeScope]::Descendants) { throw 'Incorrect search scope' }
    $parts = $condition.GetConditions()
    $name = ($parts | Where-Object Property -eq ([System.Windows.Automation.AutomationElement]::NameProperty)).Value
    $type = ($parts | Where-Object Property -eq ([System.Windows.Automation.AutomationElement]::ControlTypeProperty)).Value
    $script:lookups += "$name/$([System.Windows.Automation.ControlType]::LookupById($type).ProgrammaticName)"
    if ($script:scenario -eq 'error') { throw 'private-fixture-marker' }
    if ($script:scenario -eq 'absent' -or ($script:scenario -eq 'last' -and $script:clicks -eq 2)) { return }
    if ($script:scenario -eq 'stale' -and $script:handles.Count -eq 1) {
      $script:app.MainWindowHandle = [IntPtr]22
      throw [System.Windows.Automation.ElementNotAvailableException]::new()
    }
    if ($script:scenario -eq 'changed' -and $script:handles.Count -eq 1) {
      $script:app.MainWindowHandle = [IntPtr]22
    }
    $item = [pscustomobject]@{ Current = @{ IsEnabled = $script:scenario -ne 'disabled' } }
    $item | Add-Member -MemberType ScriptMethod -Name GetCurrentPattern -Value {
      param($pattern)
      if ($pattern -ne [System.Windows.Automation.InvokePattern]::Pattern) { throw 'Incorrect control pattern' }
      return $this
    }
    $item | Add-Member -MemberType ScriptMethod -Name Invoke -Value {
      $script:clicks++
      if ($script:scenario -eq 'uncertain') { throw 'private-fixture-marker' }
    }
    return $item
  }
  return $window
}

function Reset-Fixture([string]$scenario) {
  $script:scenario = $scenario
  $script:app = [pscustomobject]@{ Id = 17; MainWindowHandle = [IntPtr]11; HasExited = $scenario -eq 'stopped' }
  $script:app | Add-Member -MemberType ScriptMethod -Name Refresh -Value { }
  $script:handles = @()
  $script:lookups = @()
  $script:clicks = 0
}

[Console]::WriteLine('Running Windows health controls.')
foreach ($case in @('stale','changed','empty')) {
  Reset-Fixture $case
  Invoke-PraxisHealthNavigation $script:app
  $link = 'System health/ControlType.Hyperlink'
  $expected = @($link, 'Export redacted diagnostics/ControlType.Button', 'Open Setup/ControlType.Hyperlink', $link)
  if ($case -ne 'empty') { $expected = @($link) + $expected }
  if (($script:handles -join ',') -ne '11,22,22,22,22' -or $script:clicks -ne 2 -or
      ($script:lookups -join ',') -ne ($expected -join ',')) { throw "Wrong navigation after $case" }
}
foreach ($case in @(
    @('absent','initial Setup',0), @('last','return to Setup',2), @('disabled','disabled',0),
    @('error','initial Setup',0), @('stopped','exited',0), @('foreign','owner',0), @('uncertain','opening System health',1))) {
  Reset-Fixture $case[0]
  $failure = $null
  try { Invoke-PraxisHealthNavigation $script:app -TimeoutMs 0 }
  catch { $failure = $_.Exception.Message }
  if (!$failure -or !$failure.Contains($case[1]) -or $failure.Contains('private-fixture-marker') -or
      $script:clicks -ne $case[2]) { throw "Unexpected result for $($case[0])" }
  if ($case[0] -in @('stopped','foreign') -and $script:lookups.Count) { throw 'Unowned window accessed' }
}
Write-Output 'Installed health control checks passed.'

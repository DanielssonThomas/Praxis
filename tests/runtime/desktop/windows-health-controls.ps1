Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes

function Get-PraxisWindowElement([IntPtr]$handle) {
  return [System.Windows.Automation.AutomationElement]::FromHandle($handle)
}

function Wait-PraxisHealthControl($application, [string]$phase, [string]$name, $controlType, [int]$timeoutMs) {
  $automation = [System.Windows.Automation.AutomationElement]
  $condition = [System.Windows.Automation.AndCondition]::new(
    [System.Windows.Automation.PropertyCondition]::new($automation::NameProperty, $name),
    [System.Windows.Automation.PropertyCondition]::new($automation::ControlTypeProperty, $controlType))
  $clock = [Diagnostics.Stopwatch]::StartNew()
  do {
    $application.Refresh()
    if ($application.HasExited) { throw "Installed app exited during $phase." }
    $handle = $application.MainWindowHandle
    $state = 'no window'
    if ($handle -ne [IntPtr]::Zero) {
      # The handle or its automation provider can be replaced during WebView startup.
      try {
        $window = Get-PraxisWindowElement $handle
        if ($window -and $window.Current.ProcessId -ne $application.Id) {
          $state = 'unexpected owner'
        } elseif ($window) {
          $item = $window.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $condition)
          $state = 'missing'
          if ($item) {
            $state = 'disabled'
            if ($item.Current.IsEnabled) {
              $application.Refresh()
              if ($application.HasExited) { $state = 'application exited' }
              elseif ($handle -eq $application.MainWindowHandle) { return $item }
              else { $state = 'window changed' }
            }
          }
        }
      } catch {
        if ($_.Exception.GetBaseException() -isnot [System.Windows.Automation.ElementNotAvailableException]) {
          throw "Could not inspect the installed window during $phase."
        }
        $state = 'window unavailable'
      }
      if ($state -in @('unexpected owner', 'application exited')) { break }
    }
    if ($clock.ElapsedMilliseconds -ge $timeoutMs) { break }
    Start-Sleep -Milliseconds 250
  } while ($clock.ElapsedMilliseconds -lt $timeoutMs)
  throw "Installed app failed during $phase. Control '$name' was $state."
}

function Invoke-PraxisHealthLink($link, [string]$phase) {
  # Only lookups are repeatable. A failed Invoke can already have navigated.
  try { $link.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke() }
  catch { throw "Installed app failed while $phase. Navigation will not be repeated." }
}

function Invoke-PraxisHealthNavigation($application, [int]$timeoutMs = 35000) {
  $hyperlink = [System.Windows.Automation.ControlType]::Hyperlink
  $button = [System.Windows.Automation.ControlType]::Button
  $health = Wait-PraxisHealthControl $application 'initial Setup' 'System health' $hyperlink $timeoutMs
  Invoke-PraxisHealthLink $health 'opening System health'
  $null = Wait-PraxisHealthControl $application 'native health snapshot' 'Export redacted diagnostics' $button $timeoutMs
  $setup = Wait-PraxisHealthControl $application 'health page' 'Open Setup' $hyperlink $timeoutMs
  Invoke-PraxisHealthLink $setup 'opening Setup'
  $null = Wait-PraxisHealthControl $application 'return to Setup' 'System health' $hyperlink $timeoutMs
}

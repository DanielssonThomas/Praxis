param(
  [Parameter(Mandatory)][int]$ApplicationId,
  [Parameter(Mandatory)][string]$ExpectedBinary,
  [Parameter(Mandatory)][string]$Evidence,
  [Parameter(Mandatory)][string]$SetupRoot,
  [Parameter(Mandatory)][string]$WorkspaceRoot,
  [Parameter(Mandatory)][string]$OfferedVersion
)
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -cne 'true' -or $env:RUNNER_ENVIRONMENT -cne 'github-hosted') { throw 'Private hosted VM required.' }
$processInfo = Get-CimInstance Win32_Process -Filter "ProcessId=$ApplicationId"
if (!$processInfo -or $processInfo.ExecutablePath -ne $ExpectedBinary) { throw 'The target app process is outside the fixture.' }
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName System.Windows.Forms
$appCondition = [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::ProcessIdProperty,$ApplicationId)
$desktop = [System.Windows.Automation.AutomationElement]::RootElement
$tree = [System.Windows.Automation.TreeScope]::Descendants
$all = [System.Windows.Automation.Condition]::TrueCondition
$types = [System.Windows.Automation.ControlType]
$window = $desktop.FindFirst([System.Windows.Automation.TreeScope]::Children,$appCondition)
if (!$window) { throw 'No Window Automation surface for the prior app.' }
$receipt = [ordered]@{ action='/update'; surface='Windows UI Automation'; phase='setup'; pressed=$false; priorWindowExited=$false; progress=@() }

function Find-Control([string]$Label, $Role) {
  $window.FindAll($tree,$all) | Where-Object {
    $_.Current.Name -eq $Label -and (!$Role -or $_.Current.ControlType -eq $Role)
  } | Select-Object -First 1
}

function Wait-Control([string]$Label, $Role, [int]$Seconds=30) {
  $deadline = (Get-Date).AddSeconds($Seconds)
  do {
    $item = Find-Control $Label $Role
    if ($item -and $item.Current.IsEnabled) { return $item }
    if ($Label -eq 'Go to workspace' -and (Find-Control 'Setup failed')) {
      $names = @($window.FindAll($tree,$all) | ForEach-Object { $_.Current.Name } | Where-Object {
        $_ -match '^Praxis could not|^Hermes could not|^Check the network'
      } | Select-Object -Unique -First 4)
      $receipt.setupProblem = $names
      throw 'Ordinary Setup returned a visible failure.'
    }
    Start-Sleep -Milliseconds 400
  } while ((Get-Date) -lt $deadline)
  throw "The actual native app did not expose enabled $Label."
}

function Activate-Control($Item) {
  $Item.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
}

function Fill-Control($Item, [string]$Value) {
  $Item.SetFocus()
  [System.Windows.Forms.SendKeys]::SendWait('^a' + $Value)
}

try {
  $null = Wait-Control 'Setup'
  $select = Wait-Control 'Provider for both profiles' $types::ComboBox
  if (!$select.Current.Name) { throw 'The Setup provider control was not identified.' }
  $select.SetFocus()
  [System.Windows.Forms.SendKeys]::SendWait('{HOME}d{ENTER}')
  $receipt.phase = 'approve provider and managed runtime'
  $import = Find-Control 'Import existing agent setup' $types::CheckBox
  if ($import) {
    $toggle = $import.GetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern)
    if ($toggle.Current.ToggleState -eq [System.Windows.Automation.ToggleState]::On) { $toggle.Toggle() }
  }
  $approve = Wait-Control 'Approve and set up' $types::Button
  $go = $null
  for ($setupAttempt=0; $setupAttempt -lt 2 -and !$go; $setupAttempt++) {
    Activate-Control $approve
    try { $go = Wait-Control 'Go to workspace' $types::Button 650 } catch {
      if ($setupAttempt -ne 0 -or !($receipt.setupProblem -contains 'Praxis could not connect to the Hermes Manager. Return to Setup and try again.')) { throw }
      $receipt.managerSetupRetry = $true
      Activate-Control (Wait-Control 'Back to Setup' $types::Button)
      Start-Sleep -Seconds 5
      $approve = Find-Control 'Finish setup' $types::Button
      if (!$approve -or !$approve.Current.IsEnabled) { $approve = Wait-Control 'Approve and set up' $types::Button }
    }
  }
  Activate-Control $go
  $receipt.phase = 'create and select a private workspace'
  Fill-Control (Wait-Control 'Workspace name' $types::Edit) 'Preview upgrade fixture'
  Fill-Control (Wait-Control 'Workspace folder' $types::Edit) $WorkspaceRoot
  Activate-Control (Wait-Control 'Create workspace' $types::Button)
  Activate-Control (Wait-Control 'Defer discovery' $types::Button)
  for ($attempt=0; $attempt -lt 40 -and !(Find-Control 'Command' $types::Edit); $attempt++) {
    $manager = Find-Control 'Go to Manager' $types::Button
    if ($manager -and $manager.Current.IsEnabled) { Activate-Control $manager; break }
    Start-Sleep -Milliseconds 400
  }
  $command = Wait-Control 'Command' $types::Edit 45
  $providerProof = Join-Path $PSScriptRoot 'provider-fixture.mjs'
  node $providerProof workspace $SetupRoot (Join-Path $Evidence 'workspace-before.json')
  if ($LASTEXITCODE) { throw 'The selected private workspace did not persist before update.' }
  $receipt.phase = 'operator command'
  $commandEntered = $false
  for ($inputAttempt=0; $inputAttempt -lt 6 -and !$commandEntered; $inputAttempt++) {
    $command = Wait-Control 'Command' $types::Edit
    Fill-Control $command '/update'
    Start-Sleep -Milliseconds 450
    $commandValue = $null
    $commandEntered = $command.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern,[ref]$commandValue) -and
      $commandValue.Current.Value -eq '/update'
    if (!$commandEntered) {
      $commandEntered = [bool]($window.FindAll($tree,$all) | Where-Object { $_.Current.Name -match 'Update Praxis$' } | Select-Object -First 1)
    }
  }
  if (!$commandEntered) { throw 'The native command field never showed /update or its Update Praxis suggestion.' }
  [System.Windows.Forms.SendKeys]::SendWait('{ENTER}')
  $receipt.pressed = $true
  $process = Get-Process -Id $ApplicationId -ErrorAction SilentlyContinue
  for ($attempt=0; $attempt -lt 700 -and $process -and !$process.HasExited; $attempt++) {
    try {
      $names = @($window.FindAll($tree,$all) | ForEach-Object { [string]$_.Current.Name })
      foreach ($stage in @("Downloading Praxis $OfferedVersion", "Installing Praxis $OfferedVersion")) {
        if ($receipt.progress -contains $stage) { continue }
        if ($names | Where-Object { $_ -like "$stage*" } | Select-Object -First 1) {
          $receipt.progress += $stage
        }
      }
      $failure = $names | Where-Object {
        $_ -match '^Could not (check|download|start|update)|^The Praxis preview failed signature|^Praxis .+ is up to date\.'
      } | Select-Object -First 1
      if ($failure) { $receipt.nativeMessage = $failure; throw 'The app reported an update outcome before changing version.' }
    } catch [System.Windows.Automation.ElementNotAvailableException] {
      if ($process.WaitForExit(300)) { break }
    }
    Start-Sleep -Milliseconds 200
  }
  $receipt.priorWindowExited = !$process -or $process.HasExited
  if (!$receipt.priorWindowExited) { throw 'The old window stayed open after the operator entered /update.' }
} catch {
  $receipt.blocker = $_.Exception.Message
  throw
} finally {
  if (!$receipt.priorWindowExited) {
    try {
      $receipt.visibleCheckpoints = @($window.FindAll($tree,$all) | ForEach-Object { $_.Current.Name } | Where-Object {
        $_ -match '^Setup$|^Setting up Praxis$|^Setup failed$|^Detected Hermes model$|^Manager$|^Set up your workspace$|^Go to workspace$|^Approve and set up$|^Command$|^Defer discovery$|^Create workspace$|^Go to Manager$|^Downloading .+|^Preparing .+|^Praxis could not .+'
      } | Select-Object -Unique -First 16)
    } catch [System.Windows.Automation.ElementNotAvailableException] { }
  }
  [IO.File]::WriteAllText((Join-Path $Evidence 'operator-update.json'), ($receipt | ConvertTo-Json -Depth 4), [Text.UTF8Encoding]::new($false))
}

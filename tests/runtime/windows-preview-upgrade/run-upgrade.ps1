param([Parameter(Mandatory)][string]$ExpectedSource, [Parameter(Mandatory)][string]$Evidence, [switch]$OperatorUi)
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -cne 'true' -or $env:RUNNER_ENVIRONMENT -cne 'github-hosted') {
  throw 'This verification requires a disposable GitHub-hosted Windows desktop.'
}
$VerifierSource = Join-Path $PSScriptRoot 'verify-preview-signature.rs'
. (Join-Path $PSScriptRoot 'verify-public-feed-block.ps1')
$previous = '0.1.1-preview.7.1'
$expectedNewBinaryHash = '919e8293c0bd9435a6013e1793da916710cb53851e20ff67b47f84fc9bfded8d'
if ($version -cne '0.1.1-preview.8.1') { throw 'Unexpected replacement preview revision' }
$oldName = "Praxis_${previous}_x64-setup.exe"
$oldInstaller = Join-Path $Evidence $oldName
$oldSignature = "$oldInstaller.sig"
Invoke-WebRequest -Uri ($feedRoot + $oldName) -OutFile $oldInstaller
Invoke-WebRequest -Uri ($feedRoot + $oldName + '.sig') -OutFile $oldSignature
$oldHash = (Get-FileHash -LiteralPath $oldInstaller).Hash.ToLowerInvariant()
if ($oldHash -cne '9dba9e1958e801016f9456ead34e6cf398b801d5c66b2b348b62ca4f4e7928c0' -or
    (Get-FileHash -LiteralPath $oldSignature).Hash -cne '6FEA89149EAC3E9918D8312E6083DEF168E9C91BD7092B1A3EF1601D58F04C74') {
  throw 'The previously verified baseline files have changed.'
}
$oldDecoded = Join-Path $Evidence 'old-minisign.txt'
[IO.File]::WriteAllBytes($oldDecoded, [Convert]::FromBase64String((Get-Content -LiteralPath $oldSignature -Raw).Trim()))
cargo +1.100.0 run --quiet --manifest-path (Join-Path $verifier 'Cargo.toml') -- $keyText $oldDecoded $oldInstaller $previous
if ($LASTEXITCODE) { throw 'The baseline installer or bound version failed minisign verification.' }

$destination = Join-Path $env:RUNNER_TEMP 'praxis-release-upgrade-installed'
$appData = Join-Path $env:LOCALAPPDATA 'app.praxis.desktop'
$binary = Join-Path $destination 'praxis-desktop.exe'
$driver = Join-Path $PSScriptRoot 'native-upgrade.mjs'
$inspector = Join-Path $PSScriptRoot 'inspect-native-window.ps1'
$env:WEBVIEW2_USER_DATA_FOLDER = Join-Path $env:RUNNER_TEMP 'praxis-release-upgrade-webview'
$env:HERMES_HOME = Join-Path $env:RUNNER_TEMP 'praxis-release-upgrade-hermes'
if ($destination.Contains(' ') -or (Test-Path -LiteralPath $destination) -or
    (Test-Path -LiteralPath $appData) -or (Get-Process praxis-desktop -ErrorAction SilentlyContinue)) {
  throw 'Expected a fresh install location and no prior Praxis data in the disposable Windows user.'
}
New-Item -ItemType Directory -Path $env:WEBVIEW2_USER_DATA_FOLDER,$env:HERMES_HOME | Out-Null

function Install-Preview([string]$Package, [switch]$UseRegisteredTarget) {
  $installerArgs = @('/S')
  if (!$UseRegisteredTarget) { $installerArgs += "/D=$destination" }
  $process = Start-Process -FilePath $Package -ArgumentList $installerArgs -PassThru -Wait -WindowStyle Hidden
  if ($process.ExitCode -ne 0 -or !(Test-Path -LiteralPath $binary -PathType Leaf)) {
    throw "NSIS installation failed with exit $($process.ExitCode)."
  }
  $process.ExitCode
}

function Read-Registration([string]$ExpectedVersion, [int]$Seconds=15) {
  $paths = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*',
    'HKCU:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*'
  $deadline = (Get-Date).AddSeconds($Seconds)
  do {
    $registrations = @(Get-ItemProperty -Path $paths -ErrorAction SilentlyContinue | Where-Object DisplayName -EQ 'Praxis')
    $items = @($registrations | Where-Object {
      $_.InstallLocation -and [IO.Path]::GetFullPath($_.InstallLocation.Trim('"')).TrimEnd('\') -eq $destination
    })
    if ($items.Count -eq 1 -and $items[0].DisplayVersion -ceq $ExpectedVersion) {
      return [ordered]@{ key=$items[0].PSChildName; target=$destination; reportedTarget=$items[0].InstallLocation.Trim('"'); version=$items[0].DisplayVersion }
    }
    Start-Sleep -Milliseconds 500
  } while ((Get-Date) -lt $deadline)
  [ordered]@{expectedVersion=$ExpectedVersion; expectedTarget=$destination;
    registrations=@($registrations | Select-Object PSChildName,DisplayVersion,InstallLocation);
    targetHash=if(Test-Path -LiteralPath $binary){(Get-FileHash -LiteralPath $binary).Hash.ToLowerInvariant()};
    targetProductVersion=if(Test-Path -LiteralPath $binary){(Get-Item -LiteralPath $binary).VersionInfo.ProductVersion} } |
    ConvertTo-Json -Depth 4 | Set-Content -LiteralPath (Join-Path $Evidence 'registration-unsettled.json') -Encoding utf8NoBOM
  throw "Expected one registered Praxis installation at the original target reporting $ExpectedVersion."
}

function Start-Preview {
  $childId = (node $driver launch $binary | Select-Object -Last 1)
  if ($LASTEXITCODE -or "$childId" -notmatch '^\d+$') { throw 'Cannot start the installed Praxis preview.' }
  $actual = Get-Process -Id ([int]$childId)
  if ($actual.Path -ne $binary) { throw 'The started process was not the exact installed executable.' }
  $actual
}

function Inspect-Preview($Process, [string]$Version, [string]$Phase, [switch]$VerifyHealth) {
  $folder = Join-Path $Evidence $Phase
  New-Item -ItemType Directory -Path $folder -Force | Out-Null
  $inspectorArgs = @('-NoProfile','-File',$inspector,'-ApplicationId',$Process.Id,'-ExpectedBinary',$binary,
    '-Version',$Version,'-Evidence',$folder,'-Name',$Phase)
  if ($VerifyHealth) { $inspectorArgs += @('-VerifyHealth','-Relaunch') }
  for ($attempt=0; $attempt -lt 80 -and !$Process.HasExited; $attempt++) {
    $Process.Refresh()
    if ($Process.MainWindowHandle -ne [IntPtr]::Zero) { break }
    Start-Sleep -Milliseconds 250
  }
  powershell.exe @inspectorArgs
  if ($LASTEXITCODE) { throw "The actual Windows UI proof failed during $Phase." }
}

$baselineExit = Install-Preview $oldInstaller
$baseline = Read-Registration $previous
$baselineBinaryHash = (Get-FileHash -LiteralPath $binary).Hash.ToLowerInvariant()
if ($baselineBinaryHash -cne 'bca5025fba441148754cff8b2edf4360393af256b3e89bb3cd097e9d7e7dd739') {
  throw 'The baseline installed executable differs from the original pilot readback.'
}
if ($expectedNewBinaryHash -ceq $baselineBinaryHash) { throw 'The replacement executable hash must differ from the authenticated baseline' }
[ordered]@{ source=$ExpectedSource; registeredBaseline=$baseline; oldInstallerSha256=$oldHash;
  oldExecutableSha256=$baselineBinaryHash; nextInstallerSha256=$installerHash; baselineAndNextMinisignVerified=$true } |
  ConvertTo-Json -Depth 4 | Set-Content -LiteralPath (Join-Path $Evidence 'verified-baseline.json') -Encoding utf8NoBOM
$application = $null
$fixtureProvider = $null
try {
  if ($OperatorUi) {
    $providerScript = Join-Path $PSScriptRoot 'provider-fixture.mjs'
    $providerReady = Join-Path $env:RUNNER_TEMP 'praxis-release-upgrade-provider-ready.txt'
    $providerErrors = Join-Path $Evidence 'provider-stderr.txt'
    $fixtureProvider = Start-Process node -ArgumentList @($providerScript,'host',$env:HERMES_HOME,$providerReady) `
      -RedirectStandardError $providerErrors -PassThru -WindowStyle Hidden
    for ($attempt=0; $attempt -lt 60 -and !$fixtureProvider.HasExited -and !(Test-Path -LiteralPath $providerReady); $attempt++) { Start-Sleep -Milliseconds 250 }
    if ($fixtureProvider.HasExited -or !(Test-Path -LiteralPath $providerReady)) { throw 'The private loopback provider did not start.' }
  }
  $application = Start-Preview
  Inspect-Preview $application $previous 'before'
  for ($attempt=0; $attempt -lt 60 -and !(Test-Path -LiteralPath $appData); $attempt++) { Start-Sleep -Milliseconds 250 }
  if (!(Test-Path -LiteralPath $appData -PathType Container)) { throw 'The authentic old app did not create its own user-data directory.' }
  $sentinel = Join-Path $appData 'upgrade-qualification-sentinel.json'
  $marker = [guid]::NewGuid().ToString()
  if (Test-Path -LiteralPath $sentinel) { throw 'The fixture sentinel is not unique.' }
  [ordered]@{fixture='isolated upgrade'; marker=$marker; createdUnder=$previous} | ConvertTo-Json |
    Set-Content -LiteralPath $sentinel -Encoding utf8NoBOM
  $sentinelHash = (Get-FileHash -LiteralPath $sentinel).Hash
  $baselinePid = $application.Id
  $upgradeExit = $null
  if ($OperatorUi) {
    $operatorScript = Join-Path $PSScriptRoot 'operator-update.ps1'
    $workspaceRoot = Join-Path $env:RUNNER_TEMP 'praxis-release-upgrade-workspace'
    New-Item -ItemType Directory -Path $workspaceRoot | Out-Null
    $setupRoot = Join-Path $appData 'setup'
    powershell.exe -NoProfile -File $operatorScript -ApplicationId $application.Id -ExpectedBinary $binary `
      -Evidence $Evidence -SetupRoot $setupRoot -WorkspaceRoot $workspaceRoot -OfferedVersion $version
    if ($LASTEXITCODE -or !$application.WaitForExit(20000)) { throw 'The normal operator-facing /update command did not settle.' }
    $upgradeMode = 'operator-facing /update in-place update via Windows UI Automation'
  } else {
    node $driver update $previous $previous $version $Evidence $marker
    $observerExit = $LASTEXITCODE
  }
  if (!$OperatorUi -and $observerExit -eq 42) {
    Inspect-Preview $application $previous 'before-close' -VerifyHealth
    if (!$application.WaitForExit(20000)) { throw 'The authentic prior preview did not close normally.' }
    $upgradeMode = 'published NSIS in-place upgrade'
    $upgradeExit = Install-Preview $installer -UseRegisteredTarget
  } elseif (!$OperatorUi -and $observerExit -eq 0) {
    if (!$application.WaitForExit(20000)) { throw 'The native updater did not close the old preview.' }
    $upgradeMode = 'native update_desktop in-place update'
  } elseif (!$OperatorUi) {
    throw 'The native update path was attempted and did not settle. Inspect its actual failure before retrying.'
  }
  $afterHash = $null
  for ($attempt=0; $attempt -lt 180; $attempt++) {
    try { $afterHash = (Get-FileHash -LiteralPath $binary -ErrorAction Stop).Hash.ToLowerInvariant() } catch {}
    if ($afterHash -ceq $expectedNewBinaryHash) { break }
    Start-Sleep -Milliseconds 500
  }
  if ($afterHash -cne $expectedNewBinaryHash) { throw 'The exact published replacement executable did not arrive at the original target.' }
  $updated = Read-Registration $version 105
  if ($updated.key -ne $baseline.key -or $updated.target -ne $baseline.target) { throw 'The registered install identity or target changed.' }
  if ((Get-FileHash -LiteralPath $sentinel).Hash -ne $sentinelHash) { throw 'The authenticated fixture user data changed during upgrade.' }
  [ordered]@{ mode=$upgradeMode; version=$version; exactExecutableSha256=$afterHash; registration=$updated;
    originalRegistryKey=$baseline.key; originalTarget=$baseline.target; appDataPreserved=$true; sentinelHash=$sentinelHash } |
    ConvertTo-Json -Depth 4 | Set-Content -LiteralPath (Join-Path $Evidence 'post-update-pre-health.json') -Encoding utf8NoBOM
  $application = Get-Process praxis-desktop -ErrorAction SilentlyContinue | Where-Object Path -EQ $binary | Select-Object -First 1
  $autoRelaunch = [bool]$application
  if (!$application) { $application = Start-Preview }
  $updatedPid = $application.Id
  if (!$OperatorUi -and $observerExit -eq 0) {
    node $driver read $version $previous $version $Evidence $marker
    if ($LASTEXITCODE -eq 42) {
      Inspect-Preview $application $version 'updated' -VerifyHealth
    } elseif ($LASTEXITCODE) { throw 'The actual updated WebView2 or retained browser state did not verify.' }
  } else {
    Inspect-Preview $application $version 'updated' -VerifyHealth
  }
  if (!$application.WaitForExit(20000)) { throw 'The upgraded preview did not close normally.' }
  $application = Start-Preview
  if ($application.Id -eq $updatedPid -or (Get-FileHash -LiteralPath $binary).Hash.ToLowerInvariant() -ne $afterHash) {
    throw 'The relaunched process did not reopen the exact upgraded executable.'
  }
  Inspect-Preview $application $version 'normal-restart' -VerifyHealth
  if (!$application.WaitForExit(20000)) { throw 'The restarted preview did not close normally.' }
  if ((Get-FileHash -LiteralPath $sentinel).Hash -ne $sentinelHash) { throw 'Fixture user data did not survive normal restart.' }
  $workspacePreserved = $null
  if ($OperatorUi) {
    $afterWorkspace = Join-Path $Evidence 'workspace-after.json'
    node $providerScript workspace $setupRoot $afterWorkspace
    if ($LASTEXITCODE) { throw 'The original workspace did not reopen after the upgrade and restart.' }
    $workspacePreserved = (Get-FileHash -LiteralPath $afterWorkspace).Hash -eq (Get-FileHash -LiteralPath (Join-Path $Evidence 'workspace-before.json')).Hash
    if (!$workspacePreserved) { throw 'The registered original workspace changed during upgrade.' }
  }
  $platform = Get-CimInstance Win32_OperatingSystem
  [ordered]@{
    source=$ExpectedSource; tree=(git rev-parse "${ExpectedSource}^{tree}"); channel='windows-preview'; mode=$upgradeMode
    old=[ordered]@{version=$previous; source='338786b2e8791a5bf9652eef0bfbe4eca4a069e4'; installerSha256=$oldHash; exeSha256=$baselineBinaryHash; firstProcess=$baselinePid; installerExit=$baselineExit}
    new=[ordered]@{version=$version; installerSha256=$installerHash; exeSha256=$afterHash; firstProcess=$updatedPid; restartedProcess=$application.Id; installerExit=$upgradeExit}
    identity=$updated.key; sameTarget=$updated.target; appDataPreserved=$true; sentinelHash=$sentinelHash; workspacePreserved=$workspacePreserved
    tauriMinisignVerifiedForBothVersions=$true; authenticodeStatus=[string](Get-AuthenticodeSignature -LiteralPath $installer).Status
    actualNativeSystemHealthAvailable=$true; sameExecutableAfterRestart=$true; autoRelaunchObserved=$autoRelaunch
    os=$platform.Caption; osBuild=$platform.BuildNumber; architecture=$platform.OSArchitecture
  } | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath (Join-Path $Evidence 'upgrade-provenance.json') -Encoding utf8NoBOM
} finally {
  if ($application -and !$application.HasExited -and $application.Path -eq $binary) {
    Stop-Process -Id $application.Id -ErrorAction SilentlyContinue
  }
  if ($fixtureProvider -and !$fixtureProvider.HasExited) { Stop-Process -Id $fixtureProvider.Id -ErrorAction SilentlyContinue }
}

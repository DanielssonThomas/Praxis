param(
  [Parameter(Mandatory)][string]$ExpectedSource,
  [Parameter(Mandatory)][string]$Evidence,
  [Parameter(Mandatory)][string]$Observer,
  [Parameter(Mandatory)][string]$VerifierSource,
  [string]$UpgradeObserver
)
$ErrorActionPreference = 'Stop'
if ($ExpectedSource -cnotmatch '^[0-9a-f]{40}$') { throw 'Supply the exact integrated source SHA' }
$feedRoot = 'https://github.com/DanielssonThomas/Praxis/releases/download/windows-preview/'
New-Item -ItemType Directory -Path $Evidence -Force | Out-Null
$feedPath = Join-Path $Evidence 'latest.json'
Invoke-WebRequest -Uri ($feedRoot + 'latest.json') -OutFile $feedPath
$feed = Get-Content -LiteralPath $feedPath -Raw | ConvertFrom-Json
$version = $feed.version
if ($version -cnotmatch '^0\.1\.1-preview\.(0|[1-9][0-9]*)\.[1-9][0-9]*$') { throw 'Unexpected preview version' }
$notes = [regex]::Match($feed.notes, '(?m)^Source revision `([0-9a-f]{40})`\s*$')
$checksum = [regex]::Match($feed.notes, '(?m)^Installer SHA-256 `([0-9a-f]{64})`\.')
if (!$notes.Success -or $notes.Groups[1].Value -cne $ExpectedSource -or !$checksum.Success) { throw 'Feed provenance does not match the approved source' }
$offered = $feed.platforms.'windows-x86_64-nsis'
$name = "Praxis_${version}_x64-setup.exe"
if ($offered.url -cne ($feedRoot + $name)) { throw 'Feed does not identify the exact expected Windows x64 installer' }
$installer = Join-Path $Evidence $name
$signatureFile = $installer + '.sig'
Invoke-WebRequest -Uri $offered.url -OutFile $installer
Invoke-WebRequest -Uri ($offered.url + '.sig') -OutFile $signatureFile
$installerHash = (Get-FileHash -LiteralPath $installer -Algorithm SHA256).Hash.ToLowerInvariant()
if ($installerHash -cne $checksum.Groups[1].Value) { throw 'Installer SHA-256 does not match the feed' }
$separateSignature = (Get-Content -LiteralPath $signatureFile -Raw).Trim()
if ($separateSignature -cne $offered.signature) { throw 'The offered updater signature differs from the release signature asset' }
$updater = Get-Content -LiteralPath 'apps/desktop/src-tauri/windows-preview.json' -Raw | ConvertFrom-Json
if (!$updater.requireSignedVersion -or $updater.endpoints.Count -ne 1 -or $updater.endpoints[0] -cne ($feedRoot + 'latest.json')) { throw 'Source updater configuration differs from the preview feed contract' }
$keyText = Join-Path $Evidence 'updater-key.txt'
$signatureText = Join-Path $Evidence 'updater-signature.txt'
[IO.File]::WriteAllBytes($keyText, [Convert]::FromBase64String($updater.pubkey))
[IO.File]::WriteAllBytes($signatureText, [Convert]::FromBase64String($separateSignature))
$verifier = Join-Path $env:RUNNER_TEMP 'praxis-preview-verify'
New-Item -ItemType Directory -Path (Join-Path $verifier 'src') -Force | Out-Null
Copy-Item -LiteralPath $VerifierSource -Destination (Join-Path $verifier 'src/main.rs')
@('[package]', 'name = "praxis-preview-verify"', 'version = "0.0.0"', 'edition = "2024"', '[dependencies]', 'minisign-verify = "=0.3.0"') | Set-Content -LiteralPath (Join-Path $verifier 'Cargo.toml')
$env:CARGO_PROFILE_DEV_DEBUG='0'
rustup toolchain install 1.100.0 --profile minimal
if ($LASTEXITCODE -ne 0) { throw 'The pinned preview verifier toolchain is unavailable' }
cargo +1.100.0 run --quiet --manifest-path (Join-Path $verifier 'Cargo.toml') -- $keyText $signatureText $installer $version
if ($LASTEXITCODE -ne 0) { throw 'Tauri updater signature or bound version verification failed' }
$destination = Join-Path $env:RUNNER_TEMP 'praxis-pilot-installed'
if ((Test-Path -LiteralPath $destination) -or $destination.Contains(' ')) { throw 'Supply a fresh disposable install path without spaces' }
$previousVersion = '0.1.1-preview.5.1'
$upgrade = [ordered]@{mode = 'direct install'; autoRelaunchObserved = $null; previousExecutableSha256 = $null}
$initialInstaller = $installer
if ($UpgradeObserver) {
  $upgrade.mode = 'native updater'
  if ($version -ceq $previousVersion) { throw 'The preview feed did not advance beyond the historical package' }
  $previousName = "Praxis_${previousVersion}_x64-setup.exe"
  $initialInstaller = Join-Path $Evidence $previousName
  $historicalHash = '77d375b5bd26845bad367d6d104fb34e97b445690fbc760a044273f43ded6822'
  Invoke-WebRequest -Uri ($feedRoot + $previousName) -OutFile $initialInstaller
  if ((Get-FileHash -LiteralPath $initialInstaller -Algorithm SHA256).Hash.ToLowerInvariant() -cne $historicalHash) { throw 'Historical installer hash changed' }
  $previousSignatureFile = $initialInstaller + '.sig'
  Invoke-WebRequest -Uri ($feedRoot + $previousName + '.sig') -OutFile $previousSignatureFile
  $previousSignature = (Get-Content -LiteralPath $previousSignatureFile -Raw).Trim()
  $historicalSignature = Join-Path $Evidence 'historical-updater-signature.txt'
  [IO.File]::WriteAllBytes($historicalSignature, [Convert]::FromBase64String($previousSignature))
  cargo +1.100.0 run --quiet --manifest-path (Join-Path $verifier 'Cargo.toml') -- $keyText $historicalSignature $initialInstaller $previousVersion
  if ($LASTEXITCODE -ne 0) { throw 'Historical updater signature or bound version verification failed' }
}
$install = Start-Process -FilePath $initialInstaller -ArgumentList @('/S', "/D=$destination") -PassThru -Wait
if ($install.ExitCode -ne 0) { throw 'The signed NSIS installer failed' }
$binary = Join-Path $destination 'praxis-desktop.exe'
if (!(Test-Path -LiteralPath $binary -PathType Leaf)) { throw 'The NSIS installer did not produce the expected executable' }
$env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = '--remote-debugging-port=49374 --remote-debugging-address=127.0.0.1'
$env:WEBVIEW2_USER_DATA_FOLDER = Join-Path $env:RUNNER_TEMP 'praxis-pilot-webview'
$env:HERMES_HOME = Join-Path $env:RUNNER_TEMP 'praxis-pilot-hermes'
New-Item -ItemType Directory -Path $env:WEBVIEW2_USER_DATA_FOLDER,$env:HERMES_HOME -Force | Out-Null
$appEnvironment = @{
  WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS
  WEBVIEW2_USER_DATA_FOLDER = $env:WEBVIEW2_USER_DATA_FOLDER
}
if ($UpgradeObserver -and $env:GITHUB_ACTIONS -ceq 'true') {
  $appArguments = 'HKCU:\Software\Policies\Microsoft\Edge\WebView2\AdditionalBrowserArguments'
  if (!(Get-ItemProperty -LiteralPath $appArguments -Name 'praxis-desktop.exe' -ErrorAction SilentlyContinue)) {
    New-Item -Path $appArguments -Force | Out-Null
    New-ItemProperty -LiteralPath $appArguments -Name 'praxis-desktop.exe' -Value $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS | Out-Null
  }
}
$windowInspector = Join-Path $PSScriptRoot 'inspect-native-window.ps1'
$application = Start-Process -FilePath $binary -WorkingDirectory $destination -Environment $appEnvironment -PassThru
try {
  if ($UpgradeObserver) {
    $upgrade.previousExecutableSha256 = (Get-FileHash -LiteralPath $binary -Algorithm SHA256).Hash.ToLowerInvariant()
    node $UpgradeObserver 49374 $previousVersion $version $Evidence (Get-Location).Path
    $requestedUpdate = $LASTEXITCODE -eq 0
    if (!$requestedUpdate) {
      powershell.exe -NoProfile -File $windowInspector -ApplicationId $application.Id -ExpectedBinary $binary -Version $previousVersion -Evidence $Evidence -Name 'previous'
    }
    if (!$requestedUpdate -or !$application.WaitForExit(20000)) { throw 'The historical installed preview did not exit through the updater' }
    $replacementHash = $null
    $replacement = $null
    for ($attempt=0; $attempt -lt 160; $attempt++) {
      try { $replacementHash = (Get-FileHash -LiteralPath $binary -Algorithm SHA256 -ErrorAction Stop).Hash.ToLowerInvariant() } catch {}
      if ($replacementHash -and $replacementHash -cne $upgrade.previousExecutableSha256) {
        $replacement = Get-Process -Name 'praxis-desktop' -ErrorAction SilentlyContinue |
          Where-Object { $_.Path -eq $binary } | Select-Object -First 1
        if ($replacement) { break }
      }
      Start-Sleep -Milliseconds 500
    }
    if (!$replacementHash -or $replacementHash -ceq $upgrade.previousExecutableSha256) { throw 'The updater did not replace the exact prior installed executable' }
    $upgrade.autoRelaunchObserved = [bool]$replacement
    if ($replacement) {
      $application = $replacement
      $hasDebugPort = $false
      for ($attempt=0; $attempt -lt 20; $attempt++) {
        try { Invoke-RestMethod 'http://127.0.0.1:49374/json/version' -TimeoutSec 1 | Out-Null; $hasDebugPort = $true; break } catch {}
        Start-Sleep -Milliseconds 250
      }
      if (!$hasDebugPort) {
        $owned = Get-Process -Id $replacement.Id -ErrorAction SilentlyContinue
        if ($owned -and $owned.Path -eq $binary -and $owned.StartTime -eq $replacement.StartTime) {
          Stop-Process -Id $owned.Id
          if (!$owned.WaitForExit(10000)) { throw 'The disposable replacement process did not exit' }
        }
        $application = Start-Process -FilePath $binary -WorkingDirectory $destination -Environment $appEnvironment -PassThru
      }
    } else { $application = Start-Process -FilePath $binary -WorkingDirectory $destination -Environment $appEnvironment -PassThru }
  }
  $actual = Get-Process -Id $application.Id
  if ($actual.Path -ne $binary -or $actual.StartTime -ne $application.StartTime) { throw 'Observed process does not identify the installed executable' }
  $platform = Get-CimInstance Win32_OperatingSystem
  [ordered]@{
    channel = 'windows-preview'; version = $version; sourceRevision = $ExpectedSource; verificationMode = $upgrade
    manifestUrl = $feedRoot + 'latest.json'; offeredInstaller = $offered.url
    installerSha256 = $installerHash; windowsAuthenticode = (Get-AuthenticodeSignature -FilePath $installer).Status.ToString()
    tauriMinisign = 'verified'; signedVersion = $version
    architecture = $platform.OSArchitecture; os = $platform.Caption; osBuild = $platform.BuildNumber
    installedExecutable = $actual.Path; installedExecutableSha256 = (Get-FileHash -LiteralPath $actual.Path -Algorithm SHA256).Hash.ToLowerInvariant()
  } | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $Evidence 'provenance.json')
  node $Observer 49374 $version $Evidence (Get-Location).Path
  if ($LASTEXITCODE -ne 0) {
    powershell.exe -NoProfile -File $windowInspector -ApplicationId $application.Id -ExpectedBinary $binary -Version $version -Evidence $Evidence -Name 'installed' -VerifyHealth
    if ($LASTEXITCODE -ne 0) { throw 'The installed native renderer and accessibility smoke failed' }
  }
  if (!$application.WaitForExit(20000)) { throw 'The installed native app did not exit after Close' }
  $originalPid = $application.Id
  $originalStart = $application.StartTime
  $presentHash = (Get-FileHash -LiteralPath $binary -Algorithm SHA256).Hash.ToLowerInvariant()
  $application = Start-Process -FilePath $binary -WorkingDirectory $destination -Environment $appEnvironment -PassThru
  # Start-Process can return before Windows publishes its executable image path.
  $reopened = $null
  for ($attempt=0; $attempt -lt 50; $attempt++) {
    if ($application.HasExited) { throw "The reopened installed process exited before its image path became available (exit $($application.ExitCode))" }
    $owned = Get-CimInstance Win32_Process -Filter "ProcessId=$($application.Id)"
    if ($owned.ExecutablePath) {
      if ($owned.ExecutablePath -ne $binary) { throw 'The reopened process has a different image path' }
      $reopened = Get-Process -Id $application.Id -ErrorAction SilentlyContinue
      if ($reopened) { break }
    }
    Start-Sleep -Milliseconds 200
  }
  if (!$reopened) { throw 'The reopened installed process did not expose its exact image path' }
  $reopenedHash = (Get-FileHash -LiteralPath $binary -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($reopened.StartTime -le $originalStart -or $reopenedHash -cne $presentHash) {
    throw 'The normal relaunch did not reopen the same installed executable'
  }
  powershell.exe -NoProfile -File $windowInspector -ApplicationId $reopened.Id -ExpectedBinary $binary -Version $version -Evidence $Evidence -Name 'relaunch' -VerifyHealth -Relaunch
  if ($LASTEXITCODE -ne 0 -or !$application.WaitForExit(20000)) { throw 'The relaunched native preview did not pass health and close' }
  [ordered]@{
    originalProcessId = $originalPid; relaunchedProcessId = $reopened.Id
    sameExecutablePath = $binary; sameExecutableSha256 = $reopenedHash
    verifiedVersion = $version; verifiedChannel = 'preview'; normalCloseAndRelaunch = $true
  } | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $Evidence 'relaunch-provenance.json')
} finally {
  $existing = Get-Process -Id $application.Id -ErrorAction SilentlyContinue
  if ($existing -and $existing.Path -eq $binary -and $existing.StartTime -eq $application.StartTime) { Stop-Process -Id $existing.Id }
}

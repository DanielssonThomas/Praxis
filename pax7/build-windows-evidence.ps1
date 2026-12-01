param(
  [Parameter(Mandatory)][ValidateSet('ipc','nsis')][string]$Mode,
  [Parameter(Mandatory)][ValidatePattern('^[0-9a-f]{40}$')][string]$Revision,
  [Parameter(Mandatory)][ValidatePattern('^[0-9a-f]{40}$')][string]$Tree
)

$ErrorActionPreference = 'Stop'
function Invoke-Checked([string]$File, [string[]]$Arguments) {
  & $File @Arguments
  if ($LASTEXITCODE -ne 0) { throw "$File exited with status $LASTEXITCODE." }
}

if ((Invoke-Checked git @('rev-parse', 'HEAD')) -cne $Revision -or
    (Invoke-Checked git @('rev-parse', 'HEAD^{tree}')) -cne $Tree -or
    (Invoke-Checked git @('status', '--porcelain', '--untracked-files=no'))) {
  throw 'The delivery checkout does not match the authorized source revision and tree.'
}
if ($env:RUNNER_OS -ne 'Windows' -or $env:RUNNER_ARCH -ne 'X64') {
  throw 'Run this evidence build on the hosted Windows x64 target.'
}

$stamp = $Revision.Substring(0, 10)
$stage = Join-Path $PSScriptRoot "native/$stamp"
New-Item -ItemType Directory -Path $stage | Out-Null
$stage = (Resolve-Path -LiteralPath $stage).ProviderPath
$env:CARGO_TARGET_DIR = Join-Path $env:RUNNER_TEMP "pax7-$Mode-cargo"
$win = Get-ItemProperty 'HKLM:/SOFTWARE/Microsoft/Windows NT/CurrentVersion'
$gitVersion = Invoke-Checked git @('--version')
$nodeVersion = Invoke-Checked node @('--version')
$npmVersion = Invoke-Checked npm.cmd @('--version')
$receipt = [ordered]@{
  revision = $Revision
  tree = $Tree
  mode = $Mode
  runId = $env:GITHUB_RUN_ID
  runAttempt = $env:GITHUB_RUN_ATTEMPT
  planRevision = $env:GITHUB_SHA
  versions = [ordered]@{
    windows = "$($win.EditionID) $($win.DisplayVersion) $($win.CurrentBuildNumber).$($win.UBR) x64"
    node = $nodeVersion
    npm = $npmVersion
    git = $gitVersion
  }
}

Invoke-Checked npm.cmd @('ci')
Push-Location 'apps/desktop/src-tauri'
try { $receipt.versions.rust = Invoke-Checked rustc @('--version') }
finally { Pop-Location }

if ($Mode -eq 'ipc') {
  Invoke-Checked npm.cmd @('run', 'build:desktop')
  Invoke-Checked npm.cmd @('run', 'generate:desktop-ipc')
  $bindingPath = 'apps/desktop/src/generated/desktop-ipc.ts'
  $changes = @(Invoke-Checked git @('diff', '--name-only', 'HEAD', '--'))
  if ($changes | Where-Object { $_ -cne $bindingPath }) {
    throw 'IPC generation changed paths outside the expected binding.'
  }
  $binding = Join-Path $stage 'desktop-ipc.ts'
  Copy-Item -LiteralPath $bindingPath -Destination $binding
  $receipt.bindingSha256 = (Get-FileHash -LiteralPath $binding).Hash
} else {
  $capture = Join-Path $PSScriptRoot 'capture-package-host.mjs'
  $captureUrl = [Uri]::new($capture).AbsoluteUri
  $env:PAX7_PACKAGE_STAGE = $stage
  try { Invoke-Checked node @('--import', $captureUrl, 'apps/desktop/scripts/package-native.mjs', '--release') }
  finally { Remove-Item -LiteralPath Env:/PAX7_PACKAGE_STAGE }
  $output = Join-Path $env:CARGO_TARGET_DIR 'release/bundle/nsis'
  $normal = @(Get-ChildItem -LiteralPath $output -Filter 'Praxis_*_x64-setup.exe' -File)
  if ($normal.Count -ne 1) { throw 'Expected one production Windows x64 NSIS package.' }
  Copy-Item -LiteralPath $normal[0].FullName -Destination $stage

  $product = "Praxis Validation PAX-7 $stamp"
  $binaryName = "praxis-pax-7-clean-$stamp"
  $hostRoot = Join-Path $stage 'host'
  $overlay = [ordered]@{
    productName = $product
    identifier = "app.praxis.desktop.nativefixturepax7.rev$stamp"
    mainBinaryName = $binaryName
    app = @{ appDirectoriesOverride = '$TEMP/praxis-pax-7-fixture-data' }
    bundle = @{
      windows = @{ nsis = @{ installMode = 'currentUser' } }
      resources = @{ $hostRoot = 'host' }
    }
  }
  $overlayPath = Join-Path $stage 'tauri-fixture.json'
  $overlay | ConvertTo-Json -Depth 10 | Set-Content -LiteralPath $overlayPath -Encoding utf8
  $tauri = (Resolve-Path -LiteralPath 'node_modules/@tauri-apps/cli/tauri.js').ProviderPath
  Push-Location 'apps/desktop'
  try { Invoke-Checked node @($tauri, 'build', '--bundles', 'nsis', '--ci', '--config', $overlayPath, '--', '--locked') }
  finally { Pop-Location }

  $installer = @(Get-ChildItem -LiteralPath $output -Filter "$($product)_*_x64-setup.exe" -File)
  if ($installer.Count -ne 1) { throw 'Expected one isolated Windows x64 NSIS package.' }
  $standalone = Join-Path $env:CARGO_TARGET_DIR "release/$binaryName.exe"
  Copy-Item -LiteralPath $installer[0].FullName -Destination $stage
  Copy-Item -LiteralPath $standalone -Destination $stage
  $manifest = @(Get-ChildItem -LiteralPath $hostRoot -File -Recurse -Force | ForEach-Object {
    [ordered]@{
      path = $_.FullName.Substring($hostRoot.Length + 1).Replace('\', '/')
      bytes = $_.Length
      sha256 = (Get-FileHash -LiteralPath $_.FullName).Hash
    }
  } | Sort-Object -Property { $_.path })
  $manifestPath = Join-Path $stage 'host-files.json'
  ConvertTo-Json -InputObject $manifest -Depth 3 | Set-Content -LiteralPath $manifestPath -Encoding utf8

  $sourceArchive = Join-Path $stage 'source.tar'
  Invoke-Checked git @('archive', '--format=tar', "--output=$sourceArchive", $Revision)
  $receipt.sourceArchiveSha256 = (Get-FileHash -LiteralPath $sourceArchive).Hash
  $receipt.installer = $normal[0].Name
  $receipt.installerSha256 = (Get-FileHash -LiteralPath $normal[0].FullName).Hash
  $receipt.fixtureInstaller = $installer[0].Name
  $receipt.fixtureInstallerSha256 = (Get-FileHash -LiteralPath $installer[0].FullName).Hash
  $receipt.installerProduct = $product
  $receipt.fixture = "$binaryName.exe"
  $receipt.fixtureSha256 = (Get-FileHash -LiteralPath $standalone).Hash
  $receipt.packagedNodeSha256 = (Get-FileHash -LiteralPath (Join-Path $hostRoot 'bin/node.exe')).Hash
  $receipt.hostManifestSha256 = (Get-FileHash -LiteralPath $manifestPath).Hash
  $receipt.tauriOverlaySha256 = (Get-FileHash -LiteralPath $overlayPath).Hash
  $receipt.packageCaptureSha256 = (Get-FileHash -LiteralPath $capture).Hash
  $receipt.trackedChanges = @(Invoke-Checked git @('status', '--porcelain', '--untracked-files=no'))
  if ($receipt.trackedChanges.Count) {
    $patch = Join-Path $stage 'tracked-build-changes.patch'
    Invoke-Checked git @('diff', '--binary', "--output=$patch", 'HEAD', '--')
    Write-Warning ('Tracked build output: ' + ($receipt.trackedChanges -join ', '))
  }
}

$receipt | ConvertTo-Json -Depth 10 | Set-Content -LiteralPath (Join-Path $stage 'build-evidence.json') -Encoding utf8
"path=$stage" >> $env:GITHUB_OUTPUT

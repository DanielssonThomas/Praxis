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


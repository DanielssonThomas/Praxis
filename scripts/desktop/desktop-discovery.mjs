// Resolve the live application and its bundled child together. Never accept a client-supplied address.
export const discoveryScript = String.raw`
$ErrorActionPreference='Stop'
$root = [Environment]::GetFolderPath('LocalApplicationData')
# The worker application guardian uses the same binary as Desktop during verification.
$app = @(Get-CimInstance Win32_Process -Filter "Name='praxis-desktop.exe'" | Where-Object {
  $_.ExecutablePath -eq (Join-Path $root 'Praxis\praxis-desktop.exe') -and
    $_.CommandLine -notmatch '^\s*(?:"[^"]+"|\S+)\s+"?--praxis-worker-application"?\s*$'
})
if (!$app.Count) {exit 21}
if ($app.Count -ne 1) {exit 22}
$children = @(Get-CimInstance Win32_Process -Filter "ParentProcessId=$($app[0].ProcessId)" | Where-Object {
  $_.ExecutablePath -and [IO.Path]::GetDirectoryName($_.ExecutablePath) -eq (Join-Path $root 'app.praxis.desktop\runtime') -and $_.Name -match '^node-[0-9a-f]{64}\.exe$'
})
if ($children.Count -ne 1) {exit 23}
$ports = @(& "$env:SystemRoot\System32\netstat.exe" -ano -p tcp | ForEach-Object {
  if ($_ -match '^\s*TCP\s+127\.0\.0\.1:(\d+)\s+0\.0\.0\.0:0\s+\S+\s+(\d+)\s*$' -and [int]$Matches[2] -eq $children[0].ProcessId) { $Matches[1] }
})
if ($ports.Count -ne 1) {exit 24}
$ports[0]
`;

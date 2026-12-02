# Private discovery helper: no arguments, task commands, profile or inherited developer shell.
$ErrorActionPreference = 'Stop'
if ($args.Count) { exit 1 }
$x86 = [Environment]::GetFolderPath('ProgramFilesX86')
$vswhere = Join-Path $x86 'Microsoft Visual Studio\Installer\vswhere.exe'
$vs = & $vswhere -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
if ($LASTEXITCODE -ne 0 -or !$vs) { exit 1 }
Import-Module (Join-Path $vs 'Common7\Tools\Microsoft.VisualStudio.DevShell.dll')
Enter-VsDevShell -VsInstallPath $vs -SkipAutomaticLocation -DevCmdArguments '-arch=x64 -host_arch=x64' | Out-Null
$bin = Join-Path $env:VCToolsInstallDir 'bin\Hostx64\x64'
$sdk = $env:WindowsSDKVersion.TrimEnd('\')
foreach ($file in @((Join-Path $bin 'cl.exe'), (Join-Path $bin 'link.exe'),
    (Join-Path $env:WindowsSdkDir "Include\$sdk\um\Windows.h"),
    (Join-Path $env:WindowsSdkDir "Lib\$sdk\um\x64\kernel32.lib"),
    (Join-Path $env:WindowsSdkDir "bin\$sdk\x64\rc.exe"))) {
    if (!(Test-Path -LiteralPath $file -PathType Leaf)) { exit 1 }
}
@{ msvc = $env:VCToolsVersion; sdk = $sdk; PATH = "$bin;$env:PATH"; INCLUDE = $env:INCLUDE; LIB = $env:LIB; LIBPATH = $env:LIBPATH } | ConvertTo-Json -Compress

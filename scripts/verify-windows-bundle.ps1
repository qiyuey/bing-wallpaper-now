# Run from the repository root. No installer actions are executed.
param(
    [string]$BundleDir = 'src-tauri/target/release/bundle',
    [ValidateSet('x64', 'arm64')]
    [string]$Architecture = $env:RUNNER_ARCH
)

$ErrorActionPreference = 'Stop'
if (-not $Architecture) {
    $Architecture = [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString()
}

$version = (Get-Content -Raw -LiteralPath 'package.json' | ConvertFrom-Json).version
# Tauri maps a numeric prerelease suffix to WiX's fourth version field.
$expectedVersion = $version -replace '-(\d+)$', '.$1'
$directory = Join-Path $BundleDir 'msi'
$packages = @(Get-ChildItem -LiteralPath $directory -File -Filter '*.msi')
$signatures = @(Get-ChildItem -LiteralPath $directory -File -Filter '*.msi.sig')
if ($packages.Count -ne 1 -or $signatures.Count -ne 1) {
    throw "Expected one MSI and one updater signature in $directory"
}
$msi = $packages[0]
if ($msi.Length -eq 0 -or $signatures[0].Length -eq 0 -or $signatures[0].Name -ne "$($msi.Name).sig") {
    throw "Expected a nonempty MSI and matching .msi.sig for $($msi.Name)"
}

function Get-MsiIndexedProperty($Object, $Name, [int]$Index) {
    $Object.GetType().InvokeMember($Name, 'GetProperty', $null, $Object, @($Index))
}

# Zero opens the database read-only and requests no summary stream changes.
$installer = New-Object -ComObject WindowsInstaller.Installer
$database = $installer.OpenDatabase($msi.FullName, 0)
$view = $database.OpenView('SELECT `Value` FROM `Property` WHERE `Property` = ''ProductVersion''')
try {
    $view.Execute()
    $record = $view.Fetch()
    if (-not $record) { throw "Missing ProductVersion in $($msi.Name)" }
    $actualVersion = Get-MsiIndexedProperty $record 'StringData' 1
} finally {
    $view.Close()
}
if ($actualVersion -ne $expectedVersion) {
    throw "Expected MSI version $expectedVersion, found $actualVersion"
}

# PID_TEMPLATE (7) contains the target platform followed by language IDs.
$summary = Get-MsiIndexedProperty $database 'SummaryInformation' 0
$template = Get-MsiIndexedProperty $summary 'Property' 7
$platform = ($template -split ';')[0]
if ($platform -ne $Architecture) {
    throw "Expected MSI platform $Architecture, found $platform"
}
Write-Host "Verified $($msi.Name) $actualVersion ($platform)"

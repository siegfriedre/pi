<#
.SYNOPSIS
    Batch-download Daas dependencies directly from npmmirror CDN via curl.exe
    (no npm registry needed), and optionally unpack them offline into node_modules.
    Compatible with both Windows PowerShell 5.1 and PowerShell 7+.

.EXAMPLE
    # Download runtime dependencies only (58 .tgz files) and install offline
    .\scripts\download-cdn-deps.ps1 -Install

.EXAMPLE
    # Only download tarballs into .offline-tarballs
    .\scripts\download-cdn-deps.ps1

.EXAMPLE
    # Print raw curl.exe commands without downloading
    .\scripts\download-cdn-deps.ps1 -PrintCommands
#>
param(
	[string]$CdnBase = "https://cdn.npmmirror.com/packages",
	[string]$OutDir = ".offline-tarballs",
	[int]$Concurrency = 4,
	[switch]$IncludeDev,
	[switch]$Install,
	[switch]$Clean,
	[switch]$PrintCommands
)

$ErrorActionPreference = "Stop"

$repoRoot = Split-Path -Parent $PSScriptRoot
$scriptPath = Join-Path $PSScriptRoot "install-from-tarballs.mjs"

$nodeArgs = New-Object System.Collections.Generic.List[string]
$nodeArgs.Add($scriptPath)
$nodeArgs.Add("--cdn")
$nodeArgs.Add($CdnBase)
$nodeArgs.Add("--tarballs")
$nodeArgs.Add($OutDir)
$nodeArgs.Add("--concurrency")
$nodeArgs.Add([string]$Concurrency)

if ($PrintCommands) {
	$nodeArgs.Add("--print-commands")
} elseif ($Install) {
	$nodeArgs.Add("--download")
} else {
	$nodeArgs.Add("--only-download")
}

if ($IncludeDev) { $nodeArgs.Add("--include-dev") }
if ($Clean) { $nodeArgs.Add("--clean") }

Push-Location $repoRoot
try {
	& node @nodeArgs
	exit $LASTEXITCODE
} finally {
	Pop-Location
}

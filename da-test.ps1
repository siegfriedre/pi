$ErrorActionPreference = "Stop"

$scriptDir = $PSScriptRoot
$env:PI_PACKAGE_DIR = Join-Path $scriptDir "packages\coding-agent"

$forwardArgs = New-Object System.Collections.Generic.List[string]
foreach ($arg in $args) {
	if ($arg -eq "--no-env") {
		Remove-Item Env:DEEPSEEK_API_KEY -ErrorAction SilentlyContinue
		Remove-Item Env:OPENAI_API_KEY -ErrorAction SilentlyContinue
	} else {
		$forwardArgs.Add($arg)
	}
}

$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
	throw "node not found. Install Node.js >= 22.19.0 first."
}
$nodeVer = (& node -p "process.versions.node").Trim()
if ([version]$nodeVer -lt [version]"22.19.0") {
	throw "Node.js >= 22.19.0 is required (current: v$nodeVer)."
}

# --import takes a module specifier, so pass the resolver as a file URL (Windows paths are not specifiers).
$resolverUrl = ([System.Uri](Join-Path $scriptDir "packages\coding-agent\src\experimental\source-resolver.ts")).AbsoluteUri
$cliPath = Join-Path $scriptDir "packages\coding-agent\src\cli.ts"
& node --import $resolverUrl $cliPath @forwardArgs
exit $LASTEXITCODE

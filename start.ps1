$ErrorActionPreference = "Stop"
& (Join-Path $PSScriptRoot "da-test.ps1") @args
exit $LASTEXITCODE

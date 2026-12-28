# The window test now runs on every system: this only passes on what you typed.
#   powershell -ExecutionPolicy Bypass -File test\ui-run.ps1 -FilesOnly
node (Join-Path $PSScriptRoot 'ui-run.js') @args
exit $LASTEXITCODE

param([switch]$LocalEnv)

$launcher = Join-Path $PSScriptRoot 'run-local.mjs'
$nodeArgs = @($launcher)
if ($LocalEnv) { $nodeArgs += '--local-node' }
& node @nodeArgs
exit $LASTEXITCODE

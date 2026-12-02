param([Parameter(ValueFromRemainingArguments=$true)][string[]] $DshArgs)
$ErrorActionPreference = 'Stop'
$env:DSH_HOME = Join-Path $PSScriptRoot '.state/dsh-home'
$env:DSH_AGENTS_HOME = Join-Path $env:DSH_HOME 'agents'
$env:GME_AGENT_HOME = Join-Path $PSScriptRoot '.state/gme-agent'
if (!$env:GME_DSH_RUNTIME) { $env:GME_DSH_RUNTIME = Join-Path $PSScriptRoot '.tools/dsh-0.2.2-rc.5' }
$node = if ($env:GME_NODE) { $env:GME_NODE } else { (Get-Command node -ErrorAction Stop).Source }
& $node (Join-Path $PSScriptRoot 'tools/prepare-profile.mjs')
if ($LASTEXITCODE) { exit $LASTEXITCODE }
& $node (Join-Path $env:GME_DSH_RUNTIME 'node_modules/@deepseek-ai/dsh/lib/bin.js') --profile web @DshArgs
exit $LASTEXITCODE

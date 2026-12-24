# Launcher opt-in: executado somente após autorização do destino e das duas cópias reais.
param(
  [Parameter(Mandatory)][ValidateSet('claude', 'codex')][string]$Client,
  [Parameter(Mandatory)][string]$ConfigPath,
  [string]$ResumeId
)
$ErrorActionPreference = 'Stop'
$configRoot = [System.IO.Path]::GetPathRoot($ConfigPath)
if (-not [System.IO.Path]::IsPathRooted($ConfigPath) -or $configRoot.Length -lt 3 -or -not $configRoot.EndsWith([string][System.IO.Path]::DirectorySeparatorChar)) { throw '[CAPTURE_CONFIG] Informe configuração absoluta.' }
if ($ResumeId -and $ResumeId -notmatch '^[0-9a-fA-F]{8}-(?:[0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}$') { throw '[CAPTURE_SCOPE] Retomada exige UUID exato da conversa admitida.' }
$pilotConfig = Get-Content -Raw -LiteralPath $ConfigPath | ConvertFrom-Json
if (-not $pilotConfig.pilot.cwd) { throw '[CAPTURE_SCOPE] Configuração não declara cwd do piloto.' }
$previousCaptureConfig = [Environment]::GetEnvironmentVariable('INFINITUM_CAPTURE_CONFIG', 'Process')
$previousCaptureClient = [Environment]::GetEnvironmentVariable('INFINITUM_CAPTURE_CLIENT', 'Process')
if ($previousCaptureConfig -and $previousCaptureConfig -ne $ConfigPath) { throw '[CAPTURE_CONFIG] Outro piloto já está ativo neste processo.' }
$clientExecutable = (Get-Command "$Client.exe" -CommandType Application -ErrorAction Stop).Source
Push-Location -LiteralPath $pilotConfig.pilot.cwd
try {
  [Environment]::SetEnvironmentVariable('INFINITUM_CAPTURE_CONFIG', $ConfigPath, 'Process')
  [Environment]::SetEnvironmentVariable('INFINITUM_CAPTURE_CLIENT', $Client, 'Process')
  if ($ResumeId) {
    if ($Client -eq 'claude') { & $clientExecutable --resume $ResumeId }
    else { & $clientExecutable resume $ResumeId }
  } else { & $clientExecutable }
  $pilotClientExit = $LASTEXITCODE
} finally {
  [Environment]::SetEnvironmentVariable('INFINITUM_CAPTURE_CONFIG', $previousCaptureConfig, 'Process')
  [Environment]::SetEnvironmentVariable('INFINITUM_CAPTURE_CLIENT', $previousCaptureClient, 'Process')
  Pop-Location
}
exit $pilotClientExit

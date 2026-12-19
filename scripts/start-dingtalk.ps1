# Run from an interactive PowerShell window. Keep the secret out of arguments and shell history.
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Push-Location -LiteralPath $root
$secret = $null
try {
    $settings = (Get-Content -Raw -Encoding UTF8 -LiteralPath 'config.json' | ConvertFrom-Json).dingtalk
    if (-not $settings.enabled -or -not ($settings.client_id -or $env:SHI_DINGTALK_CLIENT_ID)) {
        throw 'Enable DingTalk and configure the client ID in config.json first.'
    }
    $status = & node --import ./src/boot.mjs ./src/main.ts bot dingtalk status
    if ($LASTEXITCODE -ne 0) { throw 'Unable to check the DingTalk service.' }
    if (($status -join "`n" | ConvertFrom-Json).running) {
        Write-Host 'Shi DingTalk is already running.'
        return
    }
    # config.json (git-ignored) may carry dingtalk.client_secret; only prompt when neither it nor the environment has one.
    if (-not $settings.client_secret -and -not $env:SHI_DINGTALK_CLIENT_SECRET) {
        $secret = Read-Host 'DingTalk Client Secret (hidden, Enter to cancel)' -AsSecureString
        if (-not $secret -or $secret.Length -eq 0) { return }
        $env:SHI_DINGTALK_CLIENT_SECRET = [System.Net.NetworkCredential]::new('', $secret).Password
    }
    & node --import ./src/boot.mjs ./src/main.ts bot dingtalk
    if ($LASTEXITCODE -ne 0) { throw 'Shi DingTalk stopped with an error.' }
} finally {
    if ($null -ne $secret) {
        Remove-Item -LiteralPath Env:SHI_DINGTALK_CLIENT_SECRET -ErrorAction SilentlyContinue
        $secret.Dispose()
    }
    Pop-Location
}

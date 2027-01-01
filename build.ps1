param([Parameter(Mandatory=$true)][string]$FFmpeg)
$ErrorActionPreference = 'Stop'
$exe = (Resolve-Path -LiteralPath $FFmpeg).Path
if (!(Test-Path -LiteralPath $exe -PathType Leaf)) { throw "Expected ffmpeg.exe" }
Push-Location $PSScriptRoot
try {
    npm.cmd ci --prefix qq_voice --ignore-scripts --no-audit --no-fund
    if ($LASTEXITCODE) { throw "npm ci failed" }
    New-Item -ItemType Directory -Force -Path dist,qq_voice/bin | Out-Null
    Copy-Item -LiteralPath src/main/nt_bridge.js -Destination qq_voice/src/nt_bridge.js -Force
    if ($exe -ne (Join-Path $PSScriptRoot 'qq_voice\bin\ffmpeg.exe')) {
        Copy-Item -LiteralPath $exe -Destination qq_voice/bin/ffmpeg.exe -Force
    }
    node --test tests/codec.test.cjs tests/attachments.test.cjs tests/greetings.test.cjs
    if ($LASTEXITCODE) { throw "Plugin checks failed" }
    Compress-Archive -Path src,manifest.json,icon.svg,LICENSE -DestinationPath dist/qq_broadcast.zip -Force
    Compress-Archive -Path qq_voice/src,qq_voice/bin,qq_voice/node_modules,qq_voice/manifest.json,qq_voice/icon.svg,qq_voice/cli.cjs,qq_voice/package*.json,LICENSE -DestinationPath dist/qq_voice.zip -Force
} finally {
    Pop-Location
}

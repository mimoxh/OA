<#
.SYNOPSIS
    本机单次构建 OA linux/amd64 镜像并推送至 Forgejo Container Registry + GitHub GHCR 双仓库。

.DESCRIPTION
    薄封装 scripts/docker/build-and-push.mjs，支持标准 PowerShell 参数风格。
    不保存任何明文 Token 或密码，完全复用本机 `docker login` 凭据。

.EXAMPLE
    .\scripts\docker\build-and-push.ps1 -Tag 0.1.7 -DryRun

.EXAMPLE
    .\scripts\docker\build-and-push.ps1 -Tag 0.1.7

.EXAMPLE
    .\scripts\docker\build-and-push.ps1 -Tag 0.1.7 -SkipBuild -Only fallback
#>
[CmdletBinding()]
param(
    [string]$Tag,
    [string]$Primary,
    [string]$Fallback,
    [string]$Platform = "linux/amd64",
    [ValidateSet("all", "primary", "fallback")]
    [string]$Only = "all",
    [switch]$NoLatest,
    [switch]$SkipBuild,
    [switch]$DryRun,
    [string]$EnvFile,
    [switch]$AllowPlaceholder
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
    throw "未找到 node 可执行文件，请先安装 Node.js >= 20。"
}

$scriptPath = Join-Path $PSScriptRoot "build-and-push.mjs"
$nodeArgs = @($scriptPath, "--platform", $Platform, "--only", $Only)

if ($Tag) { $nodeArgs += @("--tag", $Tag) }
if ($Primary) { $nodeArgs += @("--primary", $Primary) }
if ($Fallback) { $nodeArgs += @("--fallback", $Fallback) }
if ($NoLatest) { $nodeArgs += "--no-latest" }
if ($SkipBuild) { $nodeArgs += "--skip-build" }
if ($DryRun) { $nodeArgs += "--dry-run" }
if ($EnvFile) { $nodeArgs += @("--env-file", $EnvFile) }
if ($AllowPlaceholder) { $nodeArgs += "--allow-placeholder" }

& $nodeCmd.Source @nodeArgs
exit $LASTEXITCODE

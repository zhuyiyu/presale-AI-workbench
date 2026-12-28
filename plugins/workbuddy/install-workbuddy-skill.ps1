param(
  [string]$TargetDir = ""
)

$ErrorActionPreference = "Stop"

if ([string]::IsNullOrWhiteSpace($TargetDir)) {
  $TargetDir = Join-Path $env:USERPROFILE ".workbuddy\skills\agent-workbench"
}

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$ScriptDir = (Resolve-Path -LiteralPath $ScriptDir).Path
$RepoRoot = Split-Path -Parent (Split-Path -Parent $ScriptDir)
$SkillDir = Join-Path $RepoRoot "skills\agent-workbench"

function Copy-FileChecked {
  param(
    [string]$Source,
    [string]$Destination
  )
  if (-not (Test-Path -LiteralPath $Source -PathType Leaf)) {
    throw "Missing required file: $Source"
  }
  $parent = Split-Path -Parent $Destination
  if (-not (Test-Path -LiteralPath $parent)) {
    New-Item -ItemType Directory -Force -Path $parent | Out-Null
  }
  Copy-Item -LiteralPath $Source -Destination $Destination -Force
}

function Find-WbMcpSource {
  $candidates = @(
    (Join-Path $RepoRoot "plugins\mcp-bridge\wb-mcp.mjs"),
    (Join-Path $RepoRoot "plugins\wb-mcp.mjs"),
    (Join-Path $ScriptDir "..\mcp-bridge\wb-mcp.mjs"),
    (Join-Path $ScriptDir "..\wb-mcp.mjs"),
    (Join-Path $SkillDir "plugins\wb-mcp.mjs")
  )
  foreach ($candidate in $candidates) {
    if (Test-Path -LiteralPath $candidate -PathType Leaf) {
      return (Resolve-Path -LiteralPath $candidate).Path
    }
  }
  return $null
}

try {
  if (-not (Test-Path -LiteralPath (Join-Path $SkillDir "SKILL.md") -PathType Leaf)) {
    throw "Cannot find skill source at $SkillDir. Run this script from plugins\workbuddy inside the repository."
  }

  if (-not (Test-Path -LiteralPath $TargetDir -PathType Container)) {
    New-Item -ItemType Directory -Force -Path $TargetDir | Out-Null
  }
  # Refresh only managed subdirectories so re-running stays clean without touching unrelated files.
  foreach ($sub in @("scripts", "references", "plugins")) {
    $managed = Join-Path $TargetDir $sub
    if (Test-Path -LiteralPath $managed) {
      Remove-Item -LiteralPath $managed -Recurse -Force
    }
    New-Item -ItemType Directory -Force -Path $managed | Out-Null
  }

  Copy-FileChecked (Join-Path $SkillDir "SKILL.md") (Join-Path $TargetDir "SKILL.md")
  Copy-FileChecked (Join-Path $SkillDir "README.md") (Join-Path $TargetDir "README.md")
  Copy-FileChecked (Join-Path $SkillDir "icon.png") (Join-Path $TargetDir "icon.png")
  Copy-FileChecked (Join-Path $SkillDir "scripts\wb.mjs") (Join-Path $TargetDir "scripts\wb.mjs")

  $refsDir = Join-Path $SkillDir "references"
  if (Test-Path -LiteralPath $refsDir -PathType Container) {
    $refs = Get-ChildItem -LiteralPath $refsDir -File -Recurse
    foreach ($ref in $refs) {
      $rel = $ref.FullName.Substring($refsDir.Length).TrimStart('\', '/')
      Copy-FileChecked $ref.FullName (Join-Path (Join-Path $TargetDir "references") $rel)
    }
  }

  $mcpSource = Find-WbMcpSource
  if ($null -eq $mcpSource) {
    throw "Missing wb-mcp.mjs source (expected at plugins\mcp-bridge\wb-mcp.mjs)"
  }
  Copy-FileChecked $mcpSource (Join-Path $TargetDir "plugins\wb-mcp.mjs")

  Write-Host "Installed agent-workbench WorkBuddy skill to: $TargetDir"
  Write-Host ""
  Write-Host "Next steps (Windows PowerShell):"
  Write-Host "  `$env:WB_TOKEN = `"...`""
  Write-Host "  node `"$TargetDir\scripts\wb.mjs`" status --human"
  Write-Host "  # Standalone desktop: no WB_URL needed (auto-discovers ~/.workbench/runtime.json)"
  Write-Host "  # Cloud edition: `$env:WB_URL = `"https://your-workbench.example.com`""
  Write-Host "  # Optional MCP bridge: $TargetDir\plugins\wb-mcp.mjs"
} catch {
  Write-Error $_.Exception.Message
  exit 1
}

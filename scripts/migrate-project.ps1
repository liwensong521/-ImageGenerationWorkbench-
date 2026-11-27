# 本轮迁移审计脚本：先验证全部目标冲突，再复制并比对 SHA-256，最后只移除已验证的源文件。
$ErrorActionPreference = 'Stop'
$source = 'E:\lws\unity\TrainingTest\designs\image-studio'
$stage = 'E:\lws\unity\TrainingTest\designs\image-studio-project-20261127'
$target = 'E:\lws\online\-ImageGenerationWorkbench-'
$node = 'C:\Users\admin\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe'
$prototypeFiles = @('prototype-20261127.html','verify-prototype.cjs','verification-20261127.html','workbench-preview.png','api-preview.png')
$files = @('index.html','README.md','docs\long-term-plan.json','scripts\build-plan.cjs','scripts\check-project.cjs','scripts\migrate-project.ps1') + @($prototypeFiles | ForEach-Object { 'prototype\' + $_ })
$originalReadmeHash = 'D8369A604828A78C6D5ECA4E75A7A5C7498AFCFE123316FDC2E914DF0A07AA7B'
function Hash-File([string]$file) { (Get-FileHash -Algorithm SHA256 -LiteralPath $file).Hash }
# 路径校验用固定的授权位置，禁止对仓库根目录或 Unity 根目录做递归清理。
foreach ($entry in @(@($source,'E:\lws\unity\TrainingTest\designs\image-studio'),@($stage,'E:\lws\unity\TrainingTest\designs\image-studio-project-20261127'),@($target,'E:\lws\online\-ImageGenerationWorkbench-'))) {
  if ([IO.Path]::GetFullPath($entry[0]) -ne $entry[1]) { throw 'Resolved path differs from the authorized location.' }
}
foreach ($relative in $files) {
  $from = Join-Path $stage $relative
  $to = Join-Path $target $relative
  if (!(Test-Path -LiteralPath $from -PathType Leaf)) { throw "Missing staged file: $relative" }
  if (Test-Path -LiteralPath $to) {
    $actual = Hash-File $to
    if (($actual -ne (Hash-File $from)) -and !(($relative -eq 'README.md') -and ($actual -eq $originalReadmeHash))) { throw "Destination conflict; no overwrite authorized: $relative" }
  }
}
foreach ($name in $prototypeFiles) {
  if ((Hash-File (Join-Path $source $name)) -ne (Hash-File (Join-Path $stage ('prototype\'+$name)))) { throw "Source changed after staging: $name" }
}
# 只写入明确列出的项目文件；现有 .git 和技能目录不会被复制、删除或重新初始化。
foreach ($relative in $files) {
  $from = Join-Path $stage $relative
  $to = Join-Path $target $relative
  New-Item -ItemType Directory -Path (Split-Path -Parent $to) -Force | Out-Null
  Copy-Item -LiteralPath $from -Destination $to -Force
  if ((Hash-File $from) -ne (Hash-File $to)) { throw "Copy verification failed: $relative" }
}
$manifest = [ordered]@{
  version = 1
  project = 'ImageGenerationWorkbench'
  migratedAt = [DateTimeOffset]::Now.ToString('o')
  source = $source
  destination = $target
  originalReadmeSha256 = $originalReadmeHash
  preserved = @('.git','.agents','.claude','.codebuddy','.codex')
  files = @($files | ForEach-Object { [ordered]@{ relativePath = $_.Replace('\','/'); sha256 = Hash-File (Join-Path $target $_); source = $(if ($_.StartsWith('prototype\')) { Join-Path $source (Split-Path -Leaf $_) } else { 'Generated project documentation' }) } })
}
$manifestPath = Join-Path $target 'migration-manifest.json'
if (Test-Path -LiteralPath $manifestPath) {
  $oldManifest = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json
  if (($oldManifest.project -ne 'ImageGenerationWorkbench') -or ($oldManifest.source -ne $source)) { throw 'Unrelated existing migration manifest; refusing overwrite.' }
}
# Windows PowerShell 5.1 不支持 utf8NoBOM 参数；显式使用无 BOM 编码，保证 Node.js 可直接解析 JSON。
[IO.File]::WriteAllText($manifestPath, ($manifest | ConvertTo-Json -Depth 8), [Text.UTF8Encoding]::new($false))
& $node (Join-Path $target 'scripts\check-project.cjs')
if ($LASTEXITCODE -ne 0) { throw 'Target project checks failed; source retained.' }
& $node (Join-Path $target 'prototype\verify-prototype.cjs')
if ($LASTEXITCODE -ne 0) { throw 'Target prototype syntax failed; source retained.' }
& $node (Join-Path $target 'scripts\check-project.cjs')
if ($LASTEXITCODE -ne 0) { throw 'Regenerated verification page differs; source retained.' }
# 再次逐文件核对才删除源文件。源目录若出现未列出的新文件，保留目录及这些文件。
foreach ($name in $prototypeFiles) {
  $from = Join-Path $source $name
  $to = Join-Path $target ('prototype\'+$name)
  if ((Hash-File $from) -ne (Hash-File $to)) { throw "Source cleanup verification failed: $name" }
  Remove-Item -LiteralPath $from
}
if (@(Get-ChildItem -LiteralPath $source -Force).Count -eq 0) { Remove-Item -LiteralPath $source }
foreach ($relative in $files) {
  $from = Join-Path $stage $relative
  if ((Hash-File $from) -ne (Hash-File (Join-Path $target $relative))) { throw "Staging cleanup verification failed: $relative" }
  Remove-Item -LiteralPath $from
}
foreach ($directory in @('prototype','scripts','docs','')) {
  $cleanup = if ($directory) { Join-Path $stage $directory } else { $stage }
  if ((Test-Path -LiteralPath $cleanup) -and (@(Get-ChildItem -LiteralPath $cleanup -Force).Count -eq 0)) { Remove-Item -LiteralPath $cleanup }
}
Write-Output ('MIGRATION_PASS: {0} project files verified; {1} prototype artifacts relocated; source exists={2}' -f $files.Count,$prototypeFiles.Count,(Test-Path -LiteralPath $source))

# Desktop owns its host, profile packages and lifecycle. Never register the Web launcher here.
function Resolve-DshosDesktopInstallation {
  param([string]$RequestedCommand)
  if ($RequestedCommand.Length -gt 0) {
    $command = Assert-DshosExecutablePath $RequestedCommand
    $root = [IO.Path]::GetFullPath((Join-Path (Split-Path -Parent $command) '..\..\..\..'))
  } else {
    $installed = @(Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*' -ErrorAction SilentlyContinue | Where-Object {
      $null -ne $_.PSObject.Properties['DisplayName'] -and $_.DisplayName -ceq 'DeepSeek Harness' -and
      $null -ne $_.PSObject.Properties['InstallLocation'] -and [IO.Path]::IsPathRooted([string]$_.InstallLocation)
    } | Select-Object -ExpandProperty InstallLocation -Unique)
    if ($installed.Count -ne 1) { throw '无法唯一确定官方 DSH 桌面版，请用 --dsh-path 指定桌面版 resources/runtime/cli/bin/dsh.cmd。' }
    $root = [IO.Path]::GetFullPath([string]$installed[0])
    $command = Join-Path $root 'resources\runtime\cli\bin\dsh.cmd'
  }
  $expected = Join-Path $root 'resources\runtime\cli\bin\dsh.cmd'
  $application = Join-Path $root 'DeepSeek Harness.exe'
  if ($command -ine $expected -or -not (Test-Path -LiteralPath $application -PathType Leaf) -or
    -not (Test-Path -LiteralPath $command -PathType Leaf) -or
    -not (Test-Path -LiteralPath (Join-Path $root 'resources\app.asar') -PathType Leaf)) {
    throw '必须使用官方桌面版自带的 dsh.cmd；不会用 npm DSH 修改或启动 desktop 配置。'
  }
  return [pscustomobject]@{root=$root;command=$command;application=$application}
}

function Assert-DshosDesktopStopped {
  param([string]$Application)
  $processes = @(Get-CimInstance Win32_Process -Filter "Name='DeepSeek Harness.exe'" -ErrorAction Stop)
  foreach ($process in $processes) {
    if ([string]::IsNullOrEmpty([string]$process.ExecutablePath) -or
      [IO.Path]::GetFullPath([string]$process.ExecutablePath) -ieq $Application) {
      throw '请先从 DSH 桌面版的应用菜单或托盘选择退出，再安装、升级或卸载插件；关闭窗口仍可能在后台运行。'
    }
  }
}

# DSH 0.3 checks all bundles during "plugin add". A previously enabled
# 0.1.7 helper must move together with the connector, even if it never loaded.
function Assert-DshosUpdaterFiles {
  param([string]$Root, $Files, [string]$Hash)
  $name = '@dshos-link/connector-updater'
  $manifest = Get-Content -LiteralPath (Join-Path $Root 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json
  $spec = [string]$manifest.dependencies.$name
  if ($manifest.dsh.profile.bundles -cnotcontains $name -or !$spec.StartsWith('file:')) {
    throw '升级助手已停用或来源不明，已保留原设置。'
  }
  $archive = [IO.Path]::GetFullPath([IO.Path]::Combine($Root, $spec.Substring(5)))
  if (!(Test-Path -LiteralPath $archive -PathType Leaf) -or
      ((Get-Item -LiteralPath $archive -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) -or
      (Get-DshosFileSha256 $archive) -ine $Hash) { throw '升级助手原包缺失或校验不一致。' }
  $directory = Join-Path $Root 'node_modules\@dshos-link\connector-updater'
  $entries = @(Get-ChildItem -LiteralPath $directory -Force)
  if ($entries.Count -ne 7 -or @($Files.PSObject.Properties).Count -ne 7 -or
      ((Get-Item -LiteralPath $directory -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    throw '升级助手安装内容不完整。'
  }
  foreach ($item in $entries) {
    $expected = $Files.PSObject.Properties[$item.Name]
    if (!$expected -or $item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
        (Get-DshosFileSha256 $item.FullName) -ine $expected.Value) { throw '升级助手文件与归档不一致。' }
  }
}

# The backup manifest belongs to the original profile. Resolve relative file:
# references against that profile even when the live manifest is incomplete.
function Get-DshosUpdaterIdentity {
  param([string]$Root, [string]$ManifestPath, [switch]$CheckInstalled)
  $name = '@dshos-link/connector-updater'
  $manifest = Get-Content -LiteralPath $ManifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
  $entry = $manifest.dependencies.PSObject.Properties[$name]
  $bundles = $manifest.dsh.profile.bundles
  if ($bundles -isnot [array]) { throw '升级助手登记无法核实。' }
  if (!$entry) {
    if ($bundles -ccontains $name) { throw '升级助手安装记录不一致。' }
    if ($CheckInstalled) {
      $directory = Join-Path $Root 'node_modules\@dshos-link\connector-updater'
      try {
        [void][IO.File]::GetAttributes($directory)
        throw '升级助手安装目录仍然存在。'
      } catch [IO.FileNotFoundException] {} catch [IO.DirectoryNotFoundException] {}
    }
    return [pscustomobject]@{ spec=''; hash='' }
  }
  $spec = $entry.Value
  if ($bundles -cnotcontains $name -or $spec -isnot [string] -or !$spec.StartsWith('file:')) {
    throw '无法核实旧升级助手来源。'
  }
  $file = [IO.Path]::GetFullPath([IO.Path]::Combine($Root, $spec.Substring(5)))
  if ([IO.Path]::GetExtension($file) -ine '.tgz' -or !(Test-Path -LiteralPath $file -PathType Leaf) -or
      ((Get-Item -LiteralPath $file -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    throw '请先找回旧升级助手原包。'
  }
  $hash = Get-DshosFileSha256 $file
  if ([IO.Path]::GetFileName($file) -match '^updater-([0-9a-f]{64})\.tgz$' -and $Matches[1] -ine $hash) {
    throw '升级助手缓存与原包摘要不一致。'
  }
  $meta = Get-DshosUpdaterPayload
  if ($hash -ieq $meta.sha256) { $files = $meta.installedFiles }
  else {
    $known = $meta.previousArchives.PSObject.Properties[$hash]
    if (!$known) { throw '无法核实旧升级助手，已保留原安装。' }
    $files = $known.Value
  }
  if ($CheckInstalled) { Assert-DshosUpdaterFiles $Root $files $hash }
  return [pscustomobject]@{ spec=$spec; hash=$hash }
}

function Get-DshosUpdaterPayload {
  $base = $BalanceHelperDirectory
  if (!(Test-Path -LiteralPath (Join-Path $base 'updater-payload.json'))) { $base = Join-Path $base '..\..\dist' }
  $meta = Get-Content -LiteralPath (Join-Path $base 'updater-payload.json') -Raw -Encoding UTF8 | ConvertFrom-Json
  $source = Join-Path $base 'updater.tgz'
  if ($meta.name -cne '@dshos-link/connector-updater' -or $meta.version -cne '0.1.11' -or
      $meta.sha256 -cnotmatch '^[0-9a-f]{64}$' -or (Get-DshosFileSha256 $source) -ine $meta.sha256) {
    throw '内置升级助手校验失败。'
  }
  return [pscustomobject]@{ source=$source; sha256=$meta.sha256; installedFiles=$meta.installedFiles; previousArchives=$meta.previousArchives }
}

function Get-DshosUpdaterReplacement {
  param([string]$Root, [string]$State)
  $journal = Join-Path $State 'operation.json'
  if (Test-Path -LiteralPath $journal) {
    $item = Get-Item -LiteralPath $journal -Force
    if ($item.Length -gt 131072 -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw '升级记录异常。' }
    $job = Get-Content -LiteralPath $journal -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($job -is [array] -or $job.phase -cnotin @('succeeded','restored','failed') -or
        $job.needsRecovery -isnot [bool] -or $job.needsRecovery) { throw '请先完成或恢复上次升级。' }
    foreach ($key in 'previousVersion','targetVersion') {
      $prop = $job.PSObject.Properties[$key]
      if ($prop -and ($prop.Value -isnot [string] -or $prop.Value -notmatch '^(\d+\.\d+\.\d+)?$')) { throw '升级记录异常。' }
    }
  }
  $old = Get-DshosUpdaterIdentity $Root (Join-Path $Root 'package.json') -CheckInstalled
  if (!$old.hash) { return }
  $meta = Get-DshosUpdaterPayload
  if ($old.hash -ieq $meta.sha256) { return }
  $source = $meta.source
  $cache = Join-Path $State 'bootstrap'
  [void][IO.Directory]::CreateDirectory($cache)
  if ((Get-Item -LiteralPath $cache -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw '升级助手缓存目录异常。' }
  $target = Join-Path $cache ("updater-" + $meta.sha256 + '.tgz')
  if (!(Test-Path -LiteralPath $target)) { [IO.File]::Copy($source,$target,$false) }
  if (((Get-Item -LiteralPath $target -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) -or
      (Get-DshosFileSha256 $target) -ine $meta.sha256) { throw '升级助手缓存校验失败。' }
  return [pscustomobject]@{ path=$target; files=$meta.installedFiles; hash=$meta.sha256 }
}

function Assert-DshosOfflineTargets {
  param([string]$DshCommand, [string]$ConnectorTarget, [string]$ProviderTarget, $Updater)
  # pnpm's default store depends on the target volume. Exercise the official
  # resolver there, without copying settings or touching the desktop manifest.
  $homePath = [IO.Path]::GetFullPath($env:DSH_HOME).TrimEnd('\')
  $probe = Join-Path $homePath ('linkcheck-' + [Guid]::NewGuid().ToString('N'))
  if (Test-Path -LiteralPath $probe) { throw '临时检查目录已存在。' }
  $previousHome = $env:DSH_HOME
  [void][IO.Directory]::CreateDirectory($probe)
  try {
    $env:DSH_HOME = $probe
    $targets = @('plugin', '--profile', 'linkcheck', 'add', '--save-exact', '--offline', '--ignore-scripts',
      $ConnectorTarget, $ProviderTarget, "$SplitBalanceAuthPackageName@$SplitBalanceAuthVersion")
    if ($Updater) { $targets += $Updater.path }
    [void](Invoke-DshosCommand $DshCommand $targets)
  } catch {
    throw '目标磁盘的离线依赖检查未通过，原插件配置已保留。请在可联网时使用同一版本的完整安装包重试，或先补齐此磁盘的依赖缓存。'
  } finally {
    $env:DSH_HOME = $previousHome
    $resolved = [IO.Path]::GetFullPath((Resolve-Path -LiteralPath $probe).ProviderPath)
    if ((Split-Path -Parent $resolved) -ine $homePath -or $resolved -ine $probe -or
        (Split-Path -Leaf $resolved) -cnotmatch '^linkcheck-[a-f0-9]{32}$' -or
        ((Get-Item -LiteralPath $resolved -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
      throw '临时检查目录异常，停止安装。'
    }
    Remove-Item -LiteralPath $resolved -Recurse -Force
  }
}

function Install-DshosDesktopConnector {
  param([string]$DshCommand, [string]$Application, [string]$ConnectorTarget, [string]$ProviderTarget)
  $lock = $null
  $updater = $null
  try {
    if ($OfficialBalancePackageVersion -cin @('0.3.0-rc.1', '0.3.0-rc.2', '0.3.0-rc.3', '0.3.0-rc.4', '0.3.0-rc.5')) {
      Assert-DshosDesktopStopped $Application
      $manifest = Get-DshosProfileManifestPath 'desktop'
      $root = Split-Path -Parent $manifest
      $profileData = Get-Content -LiteralPath $manifest -Raw -Encoding UTF8 | ConvertFrom-Json
      $state = Join-Path $root '.dshos-link\plugin-updater-v1'
      if ((Test-Path -LiteralPath $state) -or $profileData.dependencies.PSObject.Properties['@dshos-link/connector-updater'] -or
          (Test-Path -LiteralPath (Join-Path $root 'node_modules\@dshos-link\connector-updater')) -or
          $profileData.dsh.profile.bundles -ccontains '@dshos-link/connector-updater') {
        [void][IO.Directory]::CreateDirectory($state)
        foreach ($dir in @((Split-Path -Parent $state), $state)) {
          if ((Get-Item -LiteralPath $dir -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw '升级记录目录异常。' }
        }
        $lock = [IO.FileStream]::new((Join-Path $state 'operation.json.lock'), [IO.FileMode]::CreateNew,
          [IO.FileAccess]::Write, [IO.FileShare]::Read, 4096, [IO.FileOptions]::DeleteOnClose)
        $bytes = [Text.Encoding]::ASCII.GetBytes([string]$PID + [Environment]::NewLine)
        $lock.Write($bytes,0,$bytes.Length)
        $lock.Flush($true)
        $updater = Get-DshosUpdaterReplacement $root $state
      }
      if ($env:npm_config_offline -in @('true', '1') -or $env:pnpm_config_offline -in @('true', '1')) {
        Assert-DshosOfflineTargets $DshCommand $ConnectorTarget $ProviderTarget $updater
        Assert-DshosDesktopStopped $Application
      }
    }
    return Install-DshosDesktopPackages $DshCommand $Application $ConnectorTarget $ProviderTarget $updater
  } finally { if ($lock) { $lock.Dispose() } }
}

function Install-DshosDesktopPackages {
  param([string]$DshCommand, [string]$Application, [string]$ConnectorTarget, [string]$ProviderTarget, $Updater)
  for ($attempt = 0; $attempt -lt 2; $attempt++) {
    try {
      return Install-DshosConnectorWithBalance $DshCommand 'desktop' $ConnectorTarget $ProviderTarget $Updater
    } catch {
      $failure = $_.Exception
      if ($failure.Data['DshosRollbackFailed'] -eq $true) { throw }
      if ($failure.Data['DshosInstallRollbackComplete'] -ne $true) { throw }
      if ($attempt -eq 0 -and $failure.Data['DshosPackageProcessCrash'] -eq $true) {
        Assert-DshosDesktopStopped $Application
        Write-Host '安装进程意外退出，原配置已恢复。正在自动重试一次，请稍候。'
        continue
      }
      $reported = [InvalidOperationException]::new('此次插件安装未完成，已恢复安装前的插件依赖和启用配置。如果 DSH 已升级，恢复的连接器和余额组件可能与当前版本不兼容。请保持 DSH 关闭，使用与当前 DSH 桌面版本匹配的完整安装包重试。', $failure)
      foreach ($key in $failure.Data.Keys) { $reported.Data[$key] = $failure.Data[$key] }
      throw $reported
    }
  }
}

function Invoke-DshosDesktopManager {
  if ($Action -eq 'run') { throw 'DSH 桌面版由官方应用启动，不运行网页版后台进程。' }
  if ($ServiceEnvironment.Length -gt 0 -or $HostAddress.Length -gt 0) {
    throw '桌面版使用宿主环境及插件内的连接设置，不通过网页版安装器写入全局环境。'
  }
  $installation = Resolve-DshosDesktopInstallation $DshPath
  $previousHome = [Environment]::GetEnvironmentVariable('DSH_HOME', 'Process')
  $desktopMutex = $null
  try {
    $homePath = Resolve-DshosHomePath $DshHome
    $profileRoot = Join-Path $homePath 'profiles\desktop'
    $manifestPath = Join-Path $profileRoot 'package.json'
    [Environment]::SetEnvironmentVariable('DSH_HOME', $homePath, 'Process')
    # Scope recovery from the original directory, not from a potentially
    # truncated current manifest. Keep the ordinary host/lifecycle gates first.
    $RuntimeRoot = Join-Path $profileRoot '.dshos-link\desktop-installer'
    $RuntimePackageRoot = Join-Path $RuntimeRoot 'packages'
    $command = [string]$installation.command
    if ($Action -notin @('open', 'status') -and
      (Test-Path -LiteralPath (Join-Path $RuntimeRoot 'balance-recovery-required.json'))) {
      $desktopMutex = Enter-DshosManagerMutex
      Assert-DshosDesktopStopped $installation.application
      Set-DshosBalanceCompatibility (Invoke-DshosCommand $command @('--version'))
      Resume-DshosBalanceRecovery $command 'desktop'
    }
    if (-not (Test-Path -LiteralPath $manifestPath -PathType Leaf)) {
      throw '请先打开一次官方 DSH 桌面版完成初始化；不会创建新的空 desktop 配置。'
    }
    try { $manifest = Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json }
    catch { throw 'DSH 桌面配置无法读取，已保留原资料并停止安装。请联系支持，不要删除会话或配对后重装。' }
    if ($null -eq $manifest -or $null -eq $manifest.PSObject.Properties['name'] -or
      $manifest.name -cne 'dsh-profile-desktop' -or $null -eq $manifest.PSObject.Properties['dsh'] -or
      $null -eq $manifest.dsh -or $null -eq $manifest.dsh.PSObject.Properties['profile'] -or
      $null -eq $manifest.dsh.profile -or $null -eq $manifest.dsh.profile.PSObject.Properties['bundles'] -or
      $manifest.dsh.profile.bundles -isnot [Array]) {
      throw 'DSH 桌面配置不完整，已保留原资料并停止安装。请联系支持，不要删除会话或配对后重装。'
    }
    if ($Action -eq 'open') {
      Assert-DshosBalanceRuntimeReady
      Start-Process -FilePath $installation.application | Out-Null
      return
    }
    if ($Action -eq 'status') {
      $status = Get-DshosBalanceProfile $command 'desktop'
      Write-Host ('DSH 桌面版：' + (Invoke-DshosCommand $command @('--version')))
      Write-Host ('插件版本：' + [string]$status.connectorVersion)
      Write-Host ('专家配置：' + (Join-Path $profileRoot '.dshos-link\pairing-v1\experts.json'))
      Write-Host '桌面宿主由官方应用管理；本插件不另开网页版实例。'
      return
    }
    if ($null -eq $desktopMutex) {
      $desktopMutex = Enter-DshosManagerMutex
      Assert-DshosDesktopStopped $installation.application
      Set-DshosBalanceCompatibility (Invoke-DshosCommand $command @('--version'))
    }
    Resume-DshosBalanceRecovery $command 'desktop'
    if ($Action -eq 'uninstall') {
      Restore-DshosOriginalBalanceProvider $command 'desktop'
      $manifest = Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
      if ($null -ne $manifest.dependencies.PSObject.Properties[$ConnectorPackageName]) {
        Invoke-DshosPluginCommand $command @('plugin','--profile','desktop','remove',$ConnectorPackageName) -ConnectorBundleChange remove
      }
      Write-Host '桌面版插件已卸载，原会话、配对记录和其他插件保留。'
      return
    }
    Write-Host '配对诊断默认开启，仅上传配对进度、错误类别和插件版本，不含聊天内容或文件。'
    Write-Host '可在 DSH 左侧“插件 → DSHOS Link”关闭“帮助改进配对体验”；已有的关闭选择在升级后保留。'
    $target = Resolve-DshosInstallTarget $PackagePath $PackageSpec
    if ($PackageSpec.Length -eq 0) { $target = Save-DshosReleasePackage (Get-Item -LiteralPath $target) $RuntimePackageRoot }
    $provider = Save-DshosBalancePayload $PackagePath
    $transaction = Install-DshosDesktopConnector $command $installation.application $target $provider
    try {
      $installed = Get-DshosBalanceProfile $command 'desktop'
      $selected = Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
      if ($installed.connectorVersion -cne $ConnectorVersion -or $selected.dsh.profile.bundles -cnotcontains $ConnectorPackageName) {
        Write-DshosInstallDiagnostic 'install' 'failed' 'verification' 0 0
        throw '桌面版插件包或启用记录未达到候选要求。'
      }
    } catch {
      $failure = $_
      Restore-DshosBalanceTransaction $transaction $command 'desktop'
      throw $failure
    }
    Write-DshosInstallDiagnostic 'install' 'ok' 'none' 0 0
    Write-Host ('桌面版插件 ' + $ConnectorVersion + ' 已安装。请打开原 DSH 桌面版，在左侧“插件 → DSHOS Link”开始配对。')
  } finally {
    $env:DSH_HOME = $previousHome
    if ($null -ne $desktopMutex) { Exit-DshosManagerMutex $desktopMutex }
  }
}

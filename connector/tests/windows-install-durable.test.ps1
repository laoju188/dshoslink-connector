param([string]$ManagerPath = (Join-Path $PSScriptRoot '..\scripts\windows\Manage-DshosLinkConnector.ps1'),
  [string]$ChildRoot = '', [string]$ChildAction = '')
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
Import-Module (Join-Path $PSHOME 'Modules\Microsoft.PowerShell.Utility\Microsoft.PowerShell.Utility.psd1')
. $ManagerPath
$expectedConnectorVersion = (Get-Content -LiteralPath (Join-Path $PSScriptRoot '..\package.json') -Raw -Encoding UTF8 | ConvertFrom-Json).version
if ($ConnectorVersion -cne $expectedConnectorVersion) { throw 'Manager and candidate package versions disagree' }
$script:forbidden = 0
$node = $env:R137_TEST_NODE
if (-not $node) { throw 'Fixture requires an explicit Node executable' }
function Check($Condition, [string]$Message) { if (-not $Condition) { throw $Message } }
function Put([string]$Path, $Value) { [IO.File]::WriteAllText($Path, ($Value | ConvertTo-Json -Depth 20), [Text.UTF8Encoding]::new($false)) }
function Read-Config { return Get-Content -LiteralPath (Join-Path $script:caseRoot 'process-state.json') -Raw -Encoding UTF8 | ConvertFrom-Json }
function Change-Config([string]$Name, $Value) { $c = Read-Config; $c.$Name = $Value; Put (Join-Path $script:caseRoot 'process-state.json') $c }
function Block { $script:forbidden++; throw 'Forbidden real operation' }
function Get-CimInstance { Block }
function Stop-Process { Block }
function Invoke-WebRequest { Block }
function Invoke-RestMethod { Block }
function Get-ItemProperty { Block }
function Enable-DshosPinnedPnpm { Block }
function Get-DshosCommandPath { param([string]$Name); Check ($Name -ceq 'node') 'Unexpected executable'; return $node }
function Resolve-DshosHomePath { return $script:DshHome }
function Invoke-DshosCommand {
  param([string]$Command, [string[]]$Arguments)
  if ($Command -ceq $script:commandPath -and ($Arguments -join ',') -ceq '--version') { if ((Read-Config).gate -ceq 'unsupported') { return '99.0.0' }; return '0.2.0-rc.2' }
  Check ($Command -ceq $node -and $Arguments.Count -eq 2 -and $Arguments[1] -ceq $script:profileRoot -and
    [IO.Path]::GetFullPath($Arguments[0]) -ieq (Join-Path $BalanceHelperDirectory 'Inspect-DshosBalance.mjs')) 'Unexpected inspector'
  $output = & $Command @Arguments
  Check ($LASTEXITCODE -eq 0) 'Package inspector failed'
  return ($output -join "`n")
}
function Resolve-DshosDesktopInstallation { if ((Read-Config).gate -ceq 'wrong-host') { throw 'Synthetic unofficial host' }; return [pscustomobject]@{ root=$script:caseRoot; command=$script:commandPath; application='synthetic-desktop.exe' } }
function Assert-DshosDesktopStopped { param([string]$Application); Check ($Application -ceq 'synthetic-desktop.exe') 'Unexpected desktop'; if ((Read-Config).gate -ceq 'running') { throw 'Synthetic running desktop' } }
function Enter-DshosManagerMutex { if ((Read-Config).gate -ceq 'busy') { throw 'Synthetic busy installer' }; return 'synthetic-mutex' }
function Exit-DshosManagerMutex {}
function Save-DshosBalancePayload { return 'synthetic-provider.tgz' }
function Resolve-DshosInstallTarget { return $PackageSpec }
function Start-Process { param([string]$FilePath); Check ($FilePath -ceq 'synthetic-desktop.exe') 'Unexpected launch'; $script:opened++ }
function Error-Of([scriptblock]$Operation) { try { & $Operation | Out-Null; return $null } catch { return $_.Exception } }
function Set-Case([string]$Root) {
  $absolute = [IO.Path]::GetFullPath($Root)
  Check ($absolute.StartsWith(([IO.Path]::GetTempPath()).TrimEnd('\') + '\', [StringComparison]::OrdinalIgnoreCase)) 'Fixture escaped temporary directory'
  $script:caseRoot=$absolute; $script:DshHome=Join-Path $absolute 'home'; $script:profileRoot=Join-Path $DshHome 'profiles\desktop'
  $script:RuntimeRoot=Join-Path $profileRoot '.dshos-link\desktop-installer'; $script:guard=Join-Path $RuntimeRoot 'balance-recovery-required.json'
  $script:commandPath=Join-Path $absolute 'synthetic.cmd'
  $script:Profile='desktop'; $script:Action='upgrade'; $script:ServiceEnvironment=''; $script:HostAddress=''; $script:DshPath=''; $script:PackagePath=''
  $script:PackageSpec=$ConnectorPackageName+'@'+$ConnectorVersion; $script:opened=0
  Set-DshosBalanceCompatibility '0.2.0-rc.2'
}
function Install-Test { return Install-DshosDesktopConnector $commandPath 'synthetic-desktop.exe' 'connector.tgz' 'provider.tgz' }
if ($ChildRoot) {
  Set-Case $ChildRoot
  $err = Error-Of {
    if ($ChildAction -ceq 'resume') { Resume-DshosBalanceRecovery $commandPath 'desktop' }
    elseif ($ChildAction -cin @('install','upgrade')) { $script:Action=$ChildAction; Invoke-DshosConnectorManager }
    else { throw 'Unexpected child action' }
  }
  $script:Action='open'; $openError=Error-Of { Invoke-DshosConnectorManager }
  Put (Join-Path $caseRoot 'child-result.json') @{
    failed=($null -ne $err); error=$(if ($err) { $err.Message } else { '' }); opened=$script:opened;
    claimedRestored=($null -ne $err -and $err.Data['DshosInstallRollbackComplete'] -eq $true);
    guard=(Test-Path -LiteralPath $guard); process=(Read-Config); forbidden=$script:forbidden
  }
  exit 0
}
function Child([string]$Operation) {
  & (Join-Path $PSHOME 'powershell.exe') -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $PSCommandPath -ManagerPath $ManagerPath -ChildRoot $caseRoot -ChildAction $Operation | Out-Host
  Check ($LASTEXITCODE -eq 0) 'Fresh PowerShell process failed before producing evidence'
  return Get-Content -LiteralPath (Join-Path $caseRoot 'child-result.json') -Raw -Encoding UTF8 | ConvertFrom-Json
}
function Put-Package([string]$Name, [string]$Version) {
  if (-not $Version) { return }
  $p=Join-Path (Join-Path $profileRoot 'node_modules') $Name
  New-Item -ItemType Directory $p -Force | Out-Null
  Put (Join-Path $p 'package.json') @{name=$Name;version=$Version}
}
$fixture=Join-Path ([IO.Path]::GetTempPath()) ('dshos-durable-'+[Guid]::NewGuid().ToString('N'))
$script:results=@()
function Case([string]$Name, [scriptblock]$Test, [string]$Prior='official') {
  Set-Case (Join-Path $fixture ([Guid]::NewGuid().ToString('N')))
  New-Item -ItemType Directory $RuntimeRoot -Force | Out-Null
  $initial=@{ prior=$Prior; version='0.2.0-rc.2'; connectorVersion='0.1.13'; authVersion='' }
  $dependencies=@{$BalancePackageName='0.2.0-rc.2'; $ConnectorPackageName='0.1.13'}
  if ($Prior -ceq 'managed') {
    $initial.version='0.2.0-rc.1-dshoslink.1'; $dependencies[$BalancePackageName]='file:old-provider.tgz'
    $initial.authVersion='0.2.0-rc.1'; $dependencies[$SplitBalanceAuthPackageName]=$initial.authVersion
    Put-Package $SplitBalanceAuthPackageName $initial.authVersion
  }
  if ($Prior -ceq 'absent') { $initial.version=''; $initial.connectorVersion=''; $dependencies=@{} }
  Put (Join-Path $profileRoot 'package.json') @{name='dsh-profile-desktop';dependencies=$dependencies;dsh=@{profile=@{bundles=@('other-enabled')}}}
  if ($Prior -cne 'absent') { [IO.File]::WriteAllText((Join-Path $profileRoot 'pnpm-lock.yaml'),'original-lock') }
  if ($Prior -ceq 'managed') { Put (Join-Path $RuntimeRoot 'balance-provider-state.json') @{schemaVersion=2;profile='desktop';root=$profileRoot;prior='official';authPrior='absent'} }
  Put-Package $BalancePackageName $initial.version; Put-Package $ConnectorPackageName $initial.connectorVersion
  [IO.File]::WriteAllText((Join-Path $profileRoot 'session-and-pairing-fixture'),'original-user-data')
  $config=Join-Path $caseRoot 'process-state.json'
  Put $config @{root=$profileRoot;initial=$initial;targetVersion=$expectedConnectorVersion;adds=0;restores=0;calls=@();firstExit=-2147483645;recovery='correct';postcheck=$false;failSecondRestore=$false;gate=''}
  [IO.File]::WriteAllText($commandPath,('@"'+$node+'" "'+(Join-Path $PSScriptRoot 'fixtures\installer-native-process.mjs')+'" "'+$config+'" %*'),[Text.Encoding]::ASCII)
  $passed=$false; $errorText=''
  try {
    & $Test
    Check ((Get-Content -LiteralPath (Join-Path $profileRoot 'session-and-pairing-fixture') -Raw -Encoding UTF8) -ceq 'original-user-data') 'Unrelated user data changed'
    $passed=$true
  } catch { $errorText=$_.Exception.Message }
  $script:results += [pscustomobject]@{name=$Name;passed=$passed;error=$errorText;fixture=$caseRoot;process=(Read-Config)}
  if ($passed) { Write-Output ('PASS '+$Name) } else { Write-Output ('FAIL '+$Name+' : '+$errorText) }
}
function Expand-TestHelper([string]$Archive,[string]$Destination,[string]$Expected) {
  Check ((Get-DshosFileSha256 $Archive) -ieq $Expected) 'Unexpected helper archive'
  [void][IO.Directory]::CreateDirectory($Destination)
  & tar.exe -xf $Archive --strip-components 1 -C $Destination
  Check ($LASTEXITCODE -eq 0 -and @(Get-ChildItem -LiteralPath $Destination -Force).Count -eq 7) 'Unexpected helper contents'
}
foreach ($mode in 'ordinary','crash','legacy','absent','changed-archive') {
  Case ('zero-exit dependency recovery must restore the exact helper: '+$mode) {
    $updaterName='@dshos-link/connector-updater'
    $directory=Join-Path $profileRoot ('node_modules/'+$updaterName)
    $new=Join-Path $PSScriptRoot '..\dist\updater.tgz'
    $payload=Get-Content -LiteralPath (Join-Path $PSScriptRoot '..\dist\updater-payload.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    Expand-TestHelper $new (Join-Path $profileRoot 'fixture-new') $payload.sha256
    $old=Join-Path $profileRoot 'helper.tgz'
    $priorHash='b7a75be0c338d93bb603eb4ef5433d6b89e7f44ca0530864829b54a46fc0652c'
    if ($mode -ne 'absent') {
      Copy-Item -LiteralPath $env:DSHOS_UPGRADE_HELPER_FROM_036 -Destination $old
      Expand-TestHelper $old $directory $priorHash
      $path=Join-Path $profileRoot 'package.json'
      $manifest=Get-Content -LiteralPath $path -Raw -Encoding UTF8 | ConvertFrom-Json
      $manifest.dependencies | Add-Member -NotePropertyName $updaterName -NotePropertyValue 'file:helper.tgz'
      $manifest.dsh.profile.bundles += $updaterName
      Put $path $manifest
    }
    if ($mode -eq 'ordinary') { Change-Config 'firstExit' 1 }
    Change-Config 'recovery' 'stale-helper'
    $replacement=Get-DshosUpdaterReplacement $profileRoot (Join-Path $profileRoot '.dshos-link\plugin-updater-v1')
    $err=Error-Of { Install-DshosDesktopPackages $commandPath 'synthetic-desktop.exe' 'connector.tgz' 'provider.tgz' $replacement }
    Check ($err.Data['DshosRollbackFailed'] -eq $true -and !$err.Data['DshosInstallRollbackComplete']) 'Helper mismatch reported as restored'
    Check ((Read-Config).adds -eq 1 -and (Read-Config).restores -eq 1) 'Unexpected package retry or missing restore'
    $record=Get-Content -LiteralPath $guard -Raw -Encoding UTF8 | ConvertFrom-Json
    Check ($record.schemaVersion -eq 4) 'Missing new recovery schema'
    if ($mode -eq 'legacy') {
      $record.schemaVersion=3
      $record.transaction.originalProfile.PSObject.Properties.Remove('updater')
      Put $guard $record
    }
    if ($mode -eq 'changed-archive') { Copy-Item -LiteralPath $new -Destination $old -Force }
    $saved=[IO.File]::ReadAllText($guard)
    $child=Child 'upgrade'
    Check ($child.failed -and $child.guard -and !$child.claimedRestored -and $child.opened -eq 0 -and $child.process.adds -eq 1) 'Fresh process accepted mismatched helper'
    Check ([IO.File]::ReadAllText($guard) -ceq $saved) 'Original recovery guard changed'
    if ($mode -eq 'absent') {
      Check ((Split-Path -Parent $directory) -eq (Join-Path $profileRoot 'node_modules\@dshos-link')) 'Invalid fixture path'
      foreach ($item in Get-ChildItem -LiteralPath $directory -File -Force) { Remove-Item -LiteralPath $item.FullName -Force }
      [IO.Directory]::Delete($directory)
    } else {
      Copy-Item -LiteralPath $env:DSHOS_UPGRADE_HELPER_FROM_036 -Destination $old -Force
      Expand-TestHelper $old $directory $priorHash
    }
    $child=Child 'resume'
    Check (!$child.failed -and !$child.guard -and $child.opened -eq 1 -and $child.process.adds -eq 1) 'Matching original helper did not permit recovery'
  }
}
foreach ($wrong in @('wrong-connector','wrong-provider','wrong-auth')) {
  Case ('fresh process refuses zero-exit '+$wrong+' recovery') {
    Change-Config 'recovery' $wrong
    $err=Error-Of { Install-Test }; Check ($err.Data['DshosRollbackFailed'] -eq $true) 'Initial mismatch not guarded'
    $saved=Get-Content -LiteralPath $guard -Raw -Encoding UTF8
    $child=Child 'upgrade'
    Check ($child.failed -and $child.guard -and $child.opened -eq 0 -and $child.process.adds -eq 1 -and -not $child.claimedRestored) 'Second command trusted wrong original version'
    Check ((Get-Content -LiteralPath $guard -Raw -Encoding UTF8) -ceq $saved) 'Second command replaced original recovery basis'
  }
}
foreach ($wrong in @('wrong-auth','missing-auth','wrong-auth-name','wrong-auth-spec')) {
  Case ('managed split auth keeps recovery pending on '+$wrong+' until matched') {
    Change-Config 'recovery' $wrong
    $err=Error-Of { Install-Test }
    Check ($err.Data['DshosRollbackFailed'] -eq $true) 'Initial auth mismatch was reported as restored'
    $saved=[IO.File]::ReadAllText($guard)
    Check (($saved | ConvertFrom-Json).transaction.originalProfile.authVersion -ceq '0.2.0-rc.1') 'Uninstall ownership confused with installed version'
    $child=Child 'upgrade'
    Check ($child.failed -and $child.guard -and $child.opened -eq 0 -and $child.process.adds -eq 1) 'Mismatched auth allowed restart or retry'
    Check ([IO.File]::ReadAllText($guard) -ceq $saved) 'Original recovery record changed'
    Change-Config 'recovery' 'correct'
    $child=Child 'resume'
    Check (-not $child.failed -and -not $child.guard -and $child.opened -eq 1) 'Correct auth did not recover'
    Check ((Get-DshosInstalledBalanceAuthVersion $profileRoot) -ceq '0.2.0-rc.1') 'Old entrypoint was not restored'
  } 'managed'
}
Case 'fresh process verifies recovery before a later installation' {
  Change-Config 'recovery' 'throw'; $err=Error-Of { Install-Test }
  Check ($err.Data['DshosRollbackFailed'] -eq $true) 'First restoration did not fail'
  Change-Config 'recovery' 'correct'; $child=Child 'resume'
  Check (-not $child.failed -and -not $child.guard -and $child.opened -eq 1) 'Verified recovery did not unblock startup'
  Check ((Get-DshosBalanceProfile $commandPath 'desktop').connectorVersion -ceq '0.1.13') 'Recovery used later version'
  Invoke-DshosDesktopManager | Out-Null
  Check ((Read-Config).adds -eq 2 -and (Get-DshosBalanceProfile $commandPath 'desktop').connectorVersion -ceq $expectedConnectorVersion) 'Later installation did not complete'
}
Case 'recovery interrupted again retains the same durable basis' {
  Change-Config 'recovery' 'throw'; $err=Error-Of { Install-Test }; $saved=Get-Content -LiteralPath $guard -Raw -Encoding UTF8
  $child=Child 'resume'; Check ($child.failed -and $child.guard -and $child.opened -eq 0) 'Interrupted second recovery allowed startup'
  Check ((Get-Content -LiteralPath $guard -Raw -Encoding UTF8) -ceq $saved) 'Failed recovery replaced original record'
  Change-Config 'recovery' 'correct'; $child=Child 'resume'
  Check (-not $child.failed -and -not $child.guard) 'Third invocation cannot recover'
}
Case 'stdout retry postcheck failure remains recoverable in a fresh process' {
  Change-Config 'postcheck' $true; Change-Config 'failSecondRestore' $true
  $err=Error-Of { Invoke-DshosDesktopManager }; Check ($null -ne $err -and (Test-Path -LiteralPath $guard)) 'Expected final rollback interruption missing'
  $record=Get-Content -LiteralPath $guard -Raw -Encoding UTF8 | ConvertFrom-Json
  Check ($record.transaction -is [pscustomobject] -and $record.transaction.originalProfile.connectorVersion -ceq '0.1.13') 'Stdout polluted recovery transaction'
  $child=Child 'resume'
  Check (-not $child.failed -and -not $child.guard -and $child.process.adds -eq 2 -and $child.process.restores -eq 3) 'Next command failed to recover final postcheck'
}
Case 'managed prior ownership bytes and version survive ordinary failure' {
  $state=Join-Path $RuntimeRoot 'balance-provider-state.json'; $before=[Convert]::ToBase64String([IO.File]::ReadAllBytes($state))
  Change-Config 'firstExit' 7; $err=Error-Of { Install-Test }
  Check ($err.Data['DshosInstallRollbackComplete'] -eq $true -and (Read-Config).adds -eq 1) 'Managed recovery did not finish without retry'
  Check ([Convert]::ToBase64String([IO.File]::ReadAllBytes($state)) -ceq $before) 'Ownership record bytes changed'
} 'managed'
Case 'damaged current manifest does not prevent restoring the saved manifest' {
  Change-Config 'recovery' 'throw'; $err=Error-Of { Install-Test }
  [IO.File]::WriteAllText((Join-Path $profileRoot 'package.json'),'{')
  Change-Config 'recovery' 'correct'; $child=Child 'upgrade'
  Check (-not $child.failed -and -not $child.guard) 'Resume inspected damaged current manifest instead of restoring backup'
}
foreach ($kind in @('legacy','legacy-v2','missing-auth','invalid-auth','array','missing-original','wrong-backup','damaged-json')) {
  Case ('unverifiable '+$kind+' record is retained without mutation') {
    Change-Config 'recovery' 'throw'; $err=Error-Of { Install-Test }
    $record=Get-Content -LiteralPath $guard -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($kind -ceq 'legacy') { $record.schemaVersion=1; $record.transaction.PSObject.Properties.Remove('originalProfile') }
    if ($kind -ceq 'legacy-v2') { $record.schemaVersion=2 }
    if ($kind -in @('legacy-v2','missing-auth')) { $record.transaction.originalProfile.PSObject.Properties.Remove('authVersion') }
    if ($kind -ceq 'invalid-auth') { $record.transaction.originalProfile.authVersion=$null }
    if ($kind -ceq 'array') { $record.transaction=@('Done in 100ms', $record.transaction) }
    if ($kind -ceq 'missing-original') { $record.transaction.PSObject.Properties.Remove('originalProfile') }
    if ($kind -ceq 'wrong-backup') { $record.transaction.backup=Join-Path $caseRoot 'wrong-backup' }
    Put $guard $record
    if ($kind -ceq 'damaged-json') { [IO.File]::WriteAllText($guard,'{"schemaVersion":2,') }
    $saved=Get-Content -LiteralPath $guard -Raw -Encoding UTF8; $count=@((Read-Config).calls).Count
    $child=Child 'upgrade'
    Check ($child.failed -and $child.guard -and $child.opened -eq 0 -and @($child.process.calls).Count -eq $count) 'Unverifiable record caused native mutation or startup'
    Check ((Get-Content -LiteralPath $guard -Raw -Encoding UTF8) -ceq $saved) 'Original unverifiable record overwritten'
    if ($kind -ceq 'damaged-json') { Check ($child.error -match '\u5b89\u88c5\u6062\u590d\u8bb0\u5f55\u65e0\u6cd5\u8bfb\u53d6') 'Unusable record shows a parser error instead of readable guidance' }
  }
}
Case 'array transaction cannot overwrite a valid guard' {
  Change-Config 'recovery' 'throw'; $err=Error-Of { Install-Test }
  $saved=Get-Content -LiteralPath $guard -Raw -Encoding UTF8; $record=$saved | ConvertFrom-Json
  $err=Error-Of { Write-DshosBalanceRecoveryIntent @('Done',$record.transaction) $commandPath 'desktop' }
  Check ($null -ne $err -and (Get-Content -LiteralPath $guard -Raw -Encoding UTF8) -ceq $saved) 'Invalid return value overwrote usable recovery data'
}
Case 'native stdout plus retry returns exactly one transaction' {
  $result=@(Install-Test)
  Check ($result.Count -eq 1 -and $result[0] -is [pscustomobject] -and $result[0].originalProfile.connectorVersion -ceq '0.1.13') 'Native output leaked into transaction'
}
Case 'array transaction cannot create a corrupt new guard' {
  $result=Install-Test
  Check (-not (Test-Path -LiteralPath $guard)) 'Successful installation left a guard'
  $err=Error-Of { Write-DshosBalanceRecoveryIntent @('Done',$result) $commandPath 'desktop' }
  Check ($null -ne $err -and -not (Test-Path -LiteralPath $guard)) 'Invalid array created a new corrupt recovery record'
}
Case 'unbooted empty profile restores absent packages before its bounded retry' {
  $result=@(Install-Test)
  Check ($result.Count -eq 1 -and $result[0].originalProfile.version -ceq '' -and $result[0].originalProfile.connectorVersion -ceq '') 'Absent original state not preserved'
  Check ((Read-Config).adds -eq 2 -and (Read-Config).restores -eq 1 -and -not (Test-Path -LiteralPath $guard)) 'Empty profile did not finish bounded retry'
} 'absent'

# These scenarios use the same public dispatcher as the user's installation
# command in a separate PowerShell process, not only the internal Resume helper.
foreach ($operation in @('install','upgrade')) {
  foreach ($damage in @('invalid-json','missing-file','missing-fields')) {
    Case ('public '+$operation+' restores then installs after '+$damage) {
      Change-Config 'recovery' 'throw'; $err=Error-Of { Install-Test }
      Check ($err.Data['DshosRollbackFailed'] -eq $true) 'Expected recoverable interruption missing'
      $path=Join-Path $profileRoot 'package.json'
      if ($damage -ceq 'invalid-json') { [IO.File]::WriteAllText($path,'{') }
      elseif ($damage -ceq 'missing-file') {
        Check ((Split-Path -Parent ([IO.Path]::GetFullPath($path))) -ceq $profileRoot) 'Unexpected fixture path'
        Remove-Item -LiteralPath $path
      } else { Put $path @{name='dsh-profile-desktop';dependencies=@{}} }
      Change-Config 'recovery' 'correct'; $child=Child $operation
      Check (-not $child.failed -and -not $child.guard -and $child.opened -eq 1 -and $child.process.adds -eq 2 -and $child.process.restores -eq 2) 'Public command did not recover before adding'
      Check ((Get-DshosBalanceProfile $commandPath 'desktop').connectorVersion -ceq $expectedConnectorVersion) 'Public command did not finish requested installation'
    }
  }
  foreach ($damage in @('invalid-json','missing-file','missing-fields','scalar')) {
    Case ('public '+$operation+' preserves unrecorded '+$damage+' configuration') {
      $path=Join-Path $profileRoot 'package.json'
      if ($damage -ceq 'invalid-json') { [IO.File]::WriteAllText($path,'{') }
      elseif ($damage -ceq 'missing-file') {
        Check ((Split-Path -Parent ([IO.Path]::GetFullPath($path))) -ceq $profileRoot) 'Unexpected fixture path'
        Remove-Item -LiteralPath $path
      } elseif ($damage -ceq 'scalar') { Put $path 7 }
      else { Put $path @{name='dsh-profile-desktop';dependencies=@{}} }
      $before=$(if (Test-Path -LiteralPath $path) { [IO.File]::ReadAllText($path) } else { $null })
      $child=Child $operation
      Check ($child.failed -and -not $child.guard -and $child.opened -eq 0 -and @($child.process.calls).Count -eq 0) 'No recovery basis permitted mutation or startup'
      if ($null -eq $before) { Check (-not (Test-Path -LiteralPath $path)) 'Created missing profile manifest' }
      else { Check ([IO.File]::ReadAllText($path) -ceq $before) 'Changed unrecorded original manifest' }
      Check ($child.error -notmatch "Invalid object|property .* cannot|ConvertFrom-Json") 'Public error is a raw parser/property message'
    }
  }
}
foreach ($gate in @('running','busy','wrong-host','unsupported')) {
  Case ('public recovery retains '+$gate+' protection before any package change') {
    Change-Config 'recovery' 'throw'; $err=Error-Of { Install-Test }
    [IO.File]::WriteAllText((Join-Path $profileRoot 'package.json'),'{')
    $saved=Get-Content -LiteralPath $guard -Raw -Encoding UTF8; $calls=@((Read-Config).calls).Count
    Change-Config 'recovery' 'correct'; Change-Config 'gate' $gate
    $child=Child 'upgrade'
    Check ($child.failed -and $child.guard -and $child.opened -eq 0 -and @($child.process.calls).Count -eq $calls) 'Lifecycle/host gate was bypassed during early recovery'
    $expected=@{running='Synthetic running desktop';busy='Synthetic busy installer';'wrong-host'='Synthetic unofficial host';unsupported='99.0.0'}
    Check ($child.error.Contains($expected[$gate])) 'Expected protection was not reached before parsing the damaged manifest'
    Check ((Get-Content -LiteralPath $guard -Raw -Encoding UTF8) -ceq $saved) 'Protected gate overwrote recovery basis'
    Check ([IO.File]::ReadAllText((Join-Path $profileRoot 'package.json')) -ceq '{') 'Protected gate restored files before permission to mutate'
  }
}
Case 'public early recovery still rejects a transaction for another profile root' {
  Change-Config 'recovery' 'throw'; $err=Error-Of { Install-Test }
  [IO.File]::WriteAllText((Join-Path $profileRoot 'package.json'),'{')
  $record=Get-Content -LiteralPath $guard -Raw -Encoding UTF8 | ConvertFrom-Json
  $record.transaction.root=Join-Path $caseRoot 'other-profile'; Put $guard $record
  $saved=Get-Content -LiteralPath $guard -Raw -Encoding UTF8; $calls=@((Read-Config).calls).Count
  Change-Config 'recovery' 'correct'; $child=Child 'install'
  Check ($child.failed -and $child.guard -and $child.opened -eq 0 -and @($child.process.calls).Count -eq $calls) 'Early recovery used another profile'
  Check ((Get-Content -LiteralPath $guard -Raw -Encoding UTF8) -ceq $saved) 'Wrong profile record was rewritten'
}

Put (Join-Path $fixture 'results.json') @{cases=$script:results;forbiddenOperations=$script:forbidden;scope='Real fixed installer and inspector, actual separate PowerShell and Node processes, synthetic package operations/data only.'}
Write-Output ('RESULT_FILE='+(Join-Path $fixture 'results.json'))
if (@($script:results | Where-Object passed -EQ $false).Count -gt 0 -or $script:forbidden) { exit 1 }

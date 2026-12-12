#requires -Version 5.1
[CmdletBinding(SupportsShouldProcess)]
param(
    [string] $TvIp = '10.168.168.120',
    [string] $ExpectedModel = 'LS32DG802SUXEN',
    [string] $SdbPath = 'D:\tizen-studio\tools\sdb.exe',
    [string] $SourceDir,
    [string] $DistributorCertificate,
    [string] $DistributorPasswordFile,
    [string] $OutputDir,
    [securestring] $DistributorPassword,
    [switch] $Inspect,
    [switch] $Start
)

$ErrorActionPreference = 'Stop'
$null = Get-Command -Name $SdbPath -CommandType Application
$workspace = (Resolve-Path (Join-Path $PSScriptRoot '..\..\..')).Path
if (-not $SourceDir) {
    $SourceDir = Join-Path $workspace 'backups\TizenTube-2.1.1-S90F-T10-r1-stable\wgt'
}
if ($TvIp -eq '10.168.168.142') {
    throw 'The S90F is reserved. Use its existing production deployment script for a separately authorized S90F update.'
}
if ($ExpectedModel -notlike 'LS32DG80*') { throw 'This deployment supports the Odyssey G80SD model group.' }
$address = [Net.IPAddress]::Parse($TvIp)
if ($address.AddressFamily -ne [Net.Sockets.AddressFamily]::InterNetwork -or $address.ToString() -ne $TvIp) {
    throw 'Specify a canonical IPv4 address.'
}
$serial = "${TvIp}:26101"

function Invoke-TargetSdb([string[]] $SdbArguments) {
    $lines = @(& $SdbPath @SdbArguments)
    if ($LASTEXITCODE -ne 0) { throw "SDB failed: $($SdbArguments -join ' ') $($lines -join ' ')" }
    return ($lines -join "`n")
}

$api = Invoke-RestMethod -Uri "http://${TvIp}:8001/api/v2/" -TimeoutSec 5
if ($api.device.modelName -ne $ExpectedModel) { throw "Unexpected model: $($api.device.modelName)" }
if ([string] $api.device.developerMode -ne '1') { throw 'Developer Mode is disabled.' }
$tcp = [Net.Sockets.TcpClient]::new()
try {
    if (!$tcp.ConnectAsync($address, 26101).Wait(4000)) { throw 'TCP 26101 timeout.' }
    $localAddress = $tcp.Client.LocalEndPoint.Address
    if ($localAddress.IsIPv4MappedToIPv6) { $localAddress = $localAddress.MapToIPv4() }
    $hostIp = $localAddress.ToString()
} finally { $tcp.Dispose() }
Write-Host "Model $ExpectedModel, Windows IPv4 $hostIp, developer host $($api.device.developerIP)"
Write-Host (Invoke-TargetSdb @('connect', $serial))
$devices = Invoke-TargetSdb @('devices')
if ($devices -notmatch "(?m)^$([regex]::Escape($serial))\s+device(?:\s|$)") {
    throw "SDB did not connect. Set Host PC IP on this device to $hostIp and restart it."
}
$duid = (Invoke-TargetSdb @('-s', $serial, 'shell', '0', 'getduid')).Trim()
if ($duid -notmatch '^[A-Za-z0-9._#-]+$') { throw 'The device returned no usable DUID.' }
$listing = Invoke-TargetSdb @('-s', $serial, 'shell', '0', 'vd_applist')
if ($listing -notmatch '(?im)^\s*apps count:\s*\d+') { throw 'The device returned no usable app inventory.' }
if ($Inspect) {
    Invoke-TargetSdb @('-s', $serial, 'capability')
    $listing -split '(?m)^-{50,}[ \t]*$' | Where-Object { $_ -match '(?i)app_title\s*=TizenTube' } |
        ForEach-Object { ($_ -split "`n") -match 'app_(title|version|tizen_id|package_name)\s*=' }
    return
}
if (-not $PSCmdlet.ShouldProcess($TvIp, 'Sign and install the Starter and Cobalt WGTs in place')) { return }
$null = Get-Command -Name node -CommandType Application
if (-not $DistributorCertificate) { throw 'Specify -DistributorCertificate with a Samsung Partner certificate for this device.' }
$distributor = (Resolve-Path -LiteralPath $DistributorCertificate).Path
if (-not $DistributorPassword) {
    $DistributorPassword = if ($DistributorPasswordFile) {
        ConvertTo-SecureString (Get-Content -Raw -LiteralPath $DistributorPasswordFile).Trim()
    } else { Read-Host 'Distributor certificate password' -AsSecureString }
}
$nameMap = [ordered]@{
    'Starter' = 'xvvl3S1TTL.TizenTubeStarter'
    'DHCP-Cobalt' = 'xvvl3S1TT1.TizenTubeStandalone'
}
$hashes = @{}
Get-Content -LiteralPath (Join-Path $SourceDir 'SHA256SUMS.txt') | ForEach-Object {
    if ($_ -match '^([0-9a-f]{64})\s+\*?(.+)$') { $hashes[$Matches[2].Trim()] = $Matches[1] }
}
$scratch = Join-Path ([IO.Path]::GetTempPath()) ('tizentube-target-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $scratch | Out-Null
$staged = [ordered]@{}
$credential = [PSCredential]::new('Samsung Partner distributor', $DistributorPassword)
$anchor = Join-Path $workspace 's90f-tools\signer\sign-local.cjs'
$profile = Join-Path $env:USERPROFILE 'share\tizenbrewInstallerConfig.json'
$previousEncoding = $OutputEncoding
try {
    $OutputEncoding = [Text.UTF8Encoding]::new($false)
    foreach ($variant in $nameMap.Keys) {
        $candidates = @($hashes.Keys | Where-Object { $_ -like "*-${variant}-signed.wgt" })
        if ($candidates.Count -ne 1) { throw "Expected one $variant package in SHA256SUMS.txt." }
        $source = (Resolve-Path -LiteralPath (Join-Path $SourceDir $candidates[0])).Path
        if ((Get-FileHash -LiteralPath $source).Hash -ne $hashes[$candidates[0]]) { throw "Checksum mismatch: $source" }
        $output = Join-Path $scratch $candidates[0]
        $credential.GetNetworkCredential().Password | & node (Join-Path $PSScriptRoot 'resign-target-wgt.cjs') $anchor $source $output $profile $distributor $duid
        if ($LASTEXITCODE -ne 0 -or !(Test-Path -LiteralPath $output)) { throw "Signing failed: $variant" }
        & node (Join-Path $PSScriptRoot 'Test-TargetWgtPayload.cjs') $anchor $source $output
        if ($LASTEXITCODE -ne 0) { throw "Payload verification failed: $variant" }
        $staged[$variant] = $output
    }
    if ($OutputDir) {
        $artifactDir = New-Item -ItemType Directory -Path $OutputDir -ErrorAction Stop
        $checksums = foreach ($path in $staged.Values) {
            $artifact = Copy-Item -LiteralPath $path -Destination $artifactDir.FullName -PassThru
            '{0}  {1}' -f (Get-FileHash -LiteralPath $artifact.FullName).Hash, $artifact.Name
        }
        Set-Content -LiteralPath (Join-Path $artifactDir.FullName 'SHA256SUMS.txt') -Value $checksums -Encoding Ascii
    }
    # Update the existing engine first. A rejected author signature leaves the old
    # package installed and stops before adding the companion Starter.
    foreach ($variant in 'DHCP-Cobalt','Starter') {
        $remote = '/home/owner/share/tmp/sdk_tools/tmp/' + (Split-Path -Leaf $staged[$variant])
        Write-Host (Invoke-TargetSdb @('-s', $serial, 'push', $staged[$variant], $remote))
        $result = Invoke-TargetSdb @('-s', $serial, 'shell', '0', 'vd_appinstall', $nameMap[$variant], $remote)
        Write-Host $result
        if ($result -notmatch 'install completed' -or $result -match '(?i)install failed') {
            throw "Installation failed for $variant. Existing apps are not removed."
        }
        if ((Invoke-TargetSdb @('-s', $serial, 'shell', '0', 'vd_applist')) -notmatch [regex]::Escape($nameMap[$variant])) {
            throw "The inventory did not confirm $variant."
        }
    }
    if ($Start) {
        $result = Invoke-TargetSdb @('-s', $serial, 'shell', '0', 'execute', $nameMap['Starter'])
        Write-Host $result
        if ($result -notmatch '(?i)successfully launched|\bresumed\b') { throw 'The device did not confirm launch.' }
    }
} finally {
    $OutputEncoding = $previousEncoding
    Get-ChildItem -LiteralPath $scratch -File -Filter '*.wgt' | Remove-Item
    Remove-Item -LiteralPath $scratch
}

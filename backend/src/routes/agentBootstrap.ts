import zlib from 'node:zlib';
import { Router, type Request, type Response } from 'express';

export const agentBootstrapRouter = Router();

// Precompute IEEE 802.3 CRC-32 lookup table for standard PKZIP archives
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export function buildZipArchive(entries: Array<{ name: string; content: Buffer }>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  // Fixed MS-DOS timestamp (2026-01-01 00:00:00) for deterministic archive headers
  const dosTime = 0x0000;
  const dosDate = ((2026 - 1980) << 9) | (1 << 5) | 1;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf-8');
    const rawBuf = entry.content;
    const checksum = crc32(rawBuf);
    const compressedBuf = zlib.deflateRawSync(rawBuf);

    // Local file header (30 bytes + filename)
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0); // signature
    localHeader.writeUInt16LE(20, 4); // version needed (2.0)
    localHeader.writeUInt16LE(0, 6); // general purpose bit flag
    localHeader.writeUInt16LE(8, 8); // compression method: deflate (8)
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(compressedBuf.length, 18);
    localHeader.writeUInt32LE(rawBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28); // extra field length

    localParts.push(localHeader, nameBuf, compressedBuf);

    // Central directory file header (46 bytes + filename)
    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0); // signature
    centralHeader.writeUInt16LE(20, 4); // version made by
    centralHeader.writeUInt16LE(20, 6); // version needed
    centralHeader.writeUInt16LE(0, 8); // flags
    centralHeader.writeUInt16LE(8, 10); // compression method: deflate
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(compressedBuf.length, 20);
    centralHeader.writeUInt32LE(rawBuf.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30); // extra length
    centralHeader.writeUInt16LE(0, 32); // comment length
    centralHeader.writeUInt16LE(0, 34); // disk number start
    centralHeader.writeUInt16LE(0, 36); // internal attrs
    centralHeader.writeUInt32LE(0, 38); // external attrs
    centralHeader.writeUInt32LE(offset, 42); // relative offset of local header

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + compressedBuf.length;
  }

  const centralDirBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // EOCD signature
  eocd.writeUInt16LE(0, 4); // disk number
  eocd.writeUInt16LE(0, 6); // disk with central dir
  eocd.writeUInt16LE(entries.length, 8); // entries on this disk
  eocd.writeUInt16LE(entries.length, 10); // total entries
  eocd.writeUInt32LE(centralDirBuf.length, 12); // central dir byte size
  eocd.writeUInt32LE(offset, 16); // central dir offset
  eocd.writeUInt16LE(0, 20); // comment length

  return Buffer.concat([...localParts, centralDirBuf, eocd]);
}

function resolveServerBaseUrl(req: Request): string {
  const protoHeader = req.headers['x-forwarded-proto'];
  const proto =
    typeof protoHeader === 'string'
      ? protoHeader.split(',')[0].trim()
      : req.protocol || 'https';
  const host = req.headers['x-forwarded-host'] || req.headers.host || 'localhost:3000';
  return `${proto}://${host}`;
}

function buildAgentPowerShellRuntime(defaultServerUrl: string): string {
  return `# UpdatePilot Windows Agent Runtime (DPAPI Credential Storage + WinGet Engine)
$ErrorActionPreference = 'Continue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$InstallDir = Join-Path $env:LOCALAPPDATA 'UpdatePilot'
if (-not (Test-Path $InstallDir)) {
  New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
}
$ConfigFile = Join-Path $InstallDir 'config.json'
$CredFile   = Join-Path $InstallDir 'credential.dpapi'

$Mode = ''
$ExplicitCode = ''
for ($i = 0; $i -lt $args.Count; $i++) {
  $a = [string]$args[$i]
  if ($a -eq '--pair' -or $a -eq 'pair') { $Mode = 'pair' }
  elseif ($a -eq '--listen' -or $a -eq 'listen' -or $a -eq '--run' -or $a -eq 'run') { $Mode = 'listen' }
  elseif ($a -eq '--code' -and ($i + 1) -lt $args.Count) {
    $ExplicitCode = [string]$args[$i + 1]
    $i++
  }
}

$SavedCfg = $null
if (Test-Path $ConfigFile) {
  try { $SavedCfg = Get-Content $ConfigFile -Raw | ConvertFrom-Json } catch { $SavedCfg = $null }
}

$ApiUrl = if ($env:UPDATEPILOT_API_URL) {
  $env:UPDATEPILOT_API_URL.Trim().TrimEnd('/')
} elseif ($env:UP_SERVER) {
  $env:UP_SERVER.Trim().TrimEnd('/')
} elseif ($SavedCfg -and $SavedCfg.api_url) {
  ([string]$SavedCfg.api_url).Trim().TrimEnd('/')
} else {
  '${defaultServerUrl}'
}

$AllowedHost = if ($env:UPDATEPILOT_ALLOWED_HOST) {
  $env:UPDATEPILOT_ALLOWED_HOST.Trim()
} elseif ($SavedCfg -and $SavedCfg.allowed_host) {
  ([string]$SavedCfg.allowed_host).Trim()
} else {
  ''
}

try {
  $parsedUri = [Uri]$ApiUrl
  if ($AllowedHost -and ($parsedUri.Host.ToLowerInvariant() -ne $AllowedHost.ToLowerInvariant())) {
    Write-Host "[ERROR] Security check failed: API URL host '$($parsedUri.Host)' does not match UPDATEPILOT_ALLOWED_HOST '$AllowedHost'." -ForegroundColor Red
    exit 1
  }
} catch {
  Write-Host "[ERROR] Invalid UPDATEPILOT_API_URL: $ApiUrl" -ForegroundColor Red
  exit 1
}

function Save-DpapiToken {
  param([string]$PlainToken)
  $sec = ConvertTo-SecureString -String $PlainToken -AsPlainText -Force
  $enc = ConvertFrom-SecureString -SecureString $sec
  Set-Content -Path $CredFile -Value $enc -Encoding ASCII -NoNewline
}

function Read-DpapiToken {
  if (-not (Test-Path $CredFile)) { return '' }
  try {
    $enc = (Get-Content -Path $CredFile -Raw).Trim()
    $sec = ConvertTo-SecureString -String $enc
    $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)
    try {
      return [Runtime.InteropServices.Marshal]::PtrToStringAuto($bstr)
    } finally {
      [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
    }
  } catch {
    return ''
  }
}

function Invoke-UpApi {
  param(
    [string]$Method,
    [string]$Path,
    [string]$Token = '',
    $BodyObj = $null
  )
  $headers = @{ 'Accept' = 'application/json' }
  if ($Token) { $headers['Authorization'] = "Bearer $Token" }
  $params = @{
    Uri             = "$ApiUrl$Path"
    Method          = $Method
    Headers         = $headers
    TimeoutSec      = 60
    UseBasicParsing = $true
    ErrorAction     = 'Stop'
  }
  if ($null -ne $BodyObj) {
    $json = $BodyObj | ConvertTo-Json -Depth 10 -Compress
    $params['Body']        = [System.Text.Encoding]::UTF8.GetBytes($json)
    $params['ContentType'] = 'application/json; charset=utf-8'
  }
  return Invoke-RestMethod @params
}

function Parse-WingetTable {
  param([string]$RawOutput)
  if (-not $RawOutput) { return @() }
  $clean = $RawOutput -replace "\\x1B\\[[0-9;]*[A-Za-z]", ""
  $lines = @()
  foreach ($rawLine in ($clean -split "\`n")) {
    $parts = ($rawLine.TrimEnd("\`r")) -split "\`r"
    $lines += $parts[$parts.Length - 1]
  }
  $sepIdx = -1
  for ($i = 1; $i -lt $lines.Count; $i++) {
    if ($lines[$i].Trim() -match '^-{10,}$') { $sepIdx = $i }
  }
  if ($sepIdx -lt 1) { return @() }

  $hdr = $lines[$sepIdx - 1]
  $idStart    = $hdr.IndexOf('Id')
  $verStart   = $hdr.IndexOf('Version')
  $availStart = $hdr.IndexOf('Available')
  $srcStart   = $hdr.IndexOf('Source')
  if ($idStart -lt 0 -or $verStart -lt 0) { return @() }

  $rows = [System.Collections.Generic.List[hashtable]]::new()
  for ($i = $sepIdx + 1; $i -lt $lines.Count; $i++) {
    $ln = $lines[$i]
    if (-not $ln -or $ln.Trim().Length -eq 0) { continue }
    if ($ln.Trim() -match '^\\d+\\s+upgrades?\\s+available') { continue }
    if ($ln.Length -lt $verStart) { continue }

    $name = $ln.Substring(0, [Math]::Min($idStart, $ln.Length)).Trim()
    $idLen = $verStart - $idStart
    $id = if ($ln.Length -ge ($idStart + $idLen)) { $ln.Substring($idStart, $idLen).Trim() } else { $ln.Substring($idStart).Trim() }

    $verEnd = if ($availStart -gt $verStart) { $availStart } elseif ($srcStart -gt $verStart) { $srcStart } else { $ln.Length }
    $ver = if ($ln.Length -gt $verStart) { $ln.Substring($verStart, [Math]::Max(0, [Math]::Min($verEnd, $ln.Length) - $verStart)).Trim() } else { '' }

    $avail = ''
    if ($availStart -gt 0 -and $ln.Length -gt $availStart) {
      $avEnd = if ($srcStart -gt $availStart) { $srcStart } else { $ln.Length }
      $avail = $ln.Substring($availStart, [Math]::Max(0, [Math]::Min($avEnd, $ln.Length) - $availStart)).Trim()
    }
    $src = ''
    if ($srcStart -gt 0 -and $ln.Length -gt $srcStart) {
      $src = $ln.Substring($srcStart).Trim()
    }
    if (-not $name -or -not $id) { continue }
    $ellipsis = [string][char]0x2026
    $rows.Add(@{
      name      = $name
      id        = $id.Replace($ellipsis, '')
      version   = ($ver -replace '^<\\s*','').Trim()
      available = $avail.Trim()
      source    = $src.Trim()
    })
  }
  return $rows
}

function Run-WingetCapture {
  param([string[]]$WingetArgs)
  try {
    $out = & winget @WingetArgs 2>&1 | Out-String
    return @{ stdout = $out; code = $LASTEXITCODE }
  } catch {
    return @{ stdout = ''; code = 1; err = $_.Exception.Message }
  }
}

if ($Mode -eq 'pair') {
  $code = if ($ExplicitCode) { $ExplicitCode.Trim() } elseif ($env:UP_CODE) { $env:UP_CODE.Trim() } else { '' }
  if (-not $code) {
    $code = (Read-Host 'Enter pairing code').Trim()
  }
  if (-not $code) {
    Write-Host '[ERROR] Pairing code is required.' -ForegroundColor Red
    exit 1
  }

  $osCaption = 'Windows'
  try {
    $osObj = Get-CimInstance Win32_OperatingSystem -ErrorAction Stop
    $osCaption = "$($osObj.Caption) ($($osObj.Version))"
  } catch {}

  Write-Host "[Pair] Pairing Windows host '$env:COMPUTERNAME' with $ApiUrl ..." -ForegroundColor Cyan
  try {
    $pairRes = Invoke-UpApi -Method 'POST' -Path '/api/agent/pair' -BodyObj @{
      code          = $code
      pairing_token = $code
      hostname      = $env:COMPUTERNAME
      computer_name = $env:COMPUTERNAME
      os_version    = $osCaption
      agent_version = '1.3.0-win-x64'
    }
    $env:UP_CODE = $null
    $deviceId = [string]$pairRes.data.device_id
    $token    = [string]$pairRes.data.token

    Save-DpapiToken -PlainToken $token
    @{
      api_url      = $ApiUrl
      allowed_host = if ($AllowedHost) { $AllowedHost } else { ([Uri]$ApiUrl).Host }
      device_id    = $deviceId
      hostname     = $env:COMPUTERNAME
      paired_at    = (Get-Date).ToString('o')
    } | ConvertTo-Json | Set-Content -Path $ConfigFile -Encoding UTF8

    Write-Host "[OK] Successfully paired '$env:COMPUTERNAME' (Device ID: $deviceId)." -ForegroundColor Green
    Write-Host "     Credentials encrypted with Windows DPAPI for $env:USERNAME." -ForegroundColor Gray
    Write-Host "     Next: Run Step 3 (--listen) and leave this PowerShell window open." -ForegroundColor Cyan
    exit 0
  } catch {
    $errMsg = $_.Exception.Message
    try {
      $stream = $_.Exception.Response.GetResponseStream()
      if ($stream) {
        $reader = New-Object System.IO.StreamReader($stream)
        $rawBody = $reader.ReadToEnd() | ConvertFrom-Json
        if ($rawBody.error.message) { $errMsg = $rawBody.error.message }
      }
    } catch {}
    Write-Host "[ERROR] Pairing failed: $errMsg" -ForegroundColor Red
    exit 1
  }
}

if ($Mode -eq 'listen') {
  $Token = Read-DpapiToken
  if (-not $Token) {
    Write-Host "[ERROR] Agent is not paired on this Windows account yet. Run Step 1 or Step 2 (--pair) first." -ForegroundColor Red
    exit 1
  }

  Write-Host "[Agent] UpdatePilot Windows Agent listening on '$env:COMPUTERNAME' -> $ApiUrl" -ForegroundColor Green
  Write-Host "        Leave this PowerShell window open to run scans & approved updates (Press Ctrl+C to stop)." -ForegroundColor Gray

  while ($true) {
    $didWork = $false
    try {
      Invoke-UpApi -Method 'POST' -Path '/api/agent/heartbeat' -Token $Token -BodyObj @{} | Out-Null
      $jobsRes = Invoke-UpApi -Method 'GET' -Path '/api/agent/jobs' -Token $Token
      $jobs = @($jobsRes.data.jobs)

      foreach ($job in $jobs) {
        if (-not $job -or -not $job.id) { continue }
        $didWork = $true
        $jobId = [string]$job.id
        $jobType = [string]$job.type

        try {
          Invoke-UpApi -Method 'POST' -Path "/api/agent/jobs/$jobId/claim" -Token $Token -BodyObj @{} | Out-Null
        } catch {
          continue
        }

        if ($jobType -eq 'scan_inventory') {
          Write-Host "[Scan] Scanning installed applications on $env:COMPUTERNAME..." -ForegroundColor Cyan
          try { Invoke-UpApi -Method 'POST' -Path "/api/agent/jobs/$jobId/progress" -Token $Token -BodyObj @{ percent = 35; step = 'listing_winget'; message = 'Enumerating packages via WinGet' } | Out-Null } catch {}

          $wg = Run-WingetCapture -WingetArgs @('list', '--accept-source-agreements')
          $wgRows = Parse-WingetTable -RawOutput $wg.stdout

          try { Invoke-UpApi -Method 'POST' -Path "/api/agent/jobs/$jobId/progress" -Token $Token -BodyObj @{ percent = 72; step = 'reading_registry'; message = 'Reading Windows Uninstall Registry' } | Out-Null } catch {}

          $regPaths = @(
            'HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*',
            'HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*',
            'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*'
          )
          $regItems = Get-ItemProperty -Path $regPaths -ErrorAction SilentlyContinue |
            Where-Object { $_.DisplayName -and ($_.SystemComponent -ne 1) } |
            Select-Object DisplayName, DisplayVersion, Publisher

          $pubLookup = @{}
          foreach ($r in $regItems) {
            $k = ([string]$r.DisplayName).Trim().ToLowerInvariant()
            if ($k -and $r.Publisher -and -not $pubLookup.ContainsKey($k)) {
              $pubLookup[$k] = ([string]$r.Publisher).Trim()
            }
          }

          $discovered = [System.Collections.Generic.List[hashtable]]::new()
          $seenNames = @{}

          foreach ($row in $wgRows) {
            $nm = [string]$row.name
            $id = [string]$row.id
            $ver = if ($row.version) { [string]$row.version } else { 'unknown' }
            $srcRaw = ([string]$row.source).ToLowerInvariant()
            $isWingetId = ($id -match '^[A-Za-z0-9_+-]+(\\.[A-Za-z0-9_+-]+)+$') -and ($id -notmatch '^(ARP|MSIX)\\\\')
            $pub = $pubLookup[$nm.ToLowerInvariant()]
            if (-not $pub -and $isWingetId) { $pub = ($id -split '\\.')[0] }

            $pkgSource = if ($srcRaw -eq 'msstore') { 'msstore' } elseif ($srcRaw -eq 'winget' -or $isWingetId) { 'winget' } else { 'registry' }
            $discovered.Add(@{
              name              = $nm.Substring(0, [Math]::Min(255, $nm.Length))
              package_id        = if ($pkgSource -eq 'winget' -and $isWingetId) { $id } else { $null }
              installed_version = $ver.Substring(0, [Math]::Min(120, $ver.Length))
              available_version = if ($row.available) { [string]$row.available } else { $null }
              publisher         = if ($pub) { ([string]$pub).Substring(0, [Math]::Min(255, ([string]$pub).Length)) } else { $null }
              source            = $pkgSource
              is_managed        = [bool]($pkgSource -eq 'winget' -and $isWingetId)
            })
            $seenNames[$nm.ToLowerInvariant()] = $true
          }

          foreach ($r in $regItems) {
            $nm = ([string]$r.DisplayName).Trim()
            if (-not $nm -or $seenNames.ContainsKey($nm.ToLowerInvariant())) { continue }
            $seenNames[$nm.ToLowerInvariant()] = $true
            $ver = if ($r.DisplayVersion) { ([string]$r.DisplayVersion).Trim() } else { 'unknown' }
            $pub = if ($r.Publisher) { ([string]$r.Publisher).Trim() } else { $null }
            $discovered.Add(@{
              name              = $nm.Substring(0, [Math]::Min(255, $nm.Length))
              package_id        = $null
              installed_version = $ver.Substring(0, [Math]::Min(120, $ver.Length))
              available_version = $null
              publisher         = if ($pub) { $pub.Substring(0, [Math]::Min(255, $pub.Length)) } else { $null }
              source            = 'registry'
              is_managed        = $false
            })
          }

          Invoke-UpApi -Method 'POST' -Path "/api/agent/scans/$jobId/results" -Token $Token -BodyObj @{
            exit_code           = 0
            discovered_packages = $discovered
          } | Out-Null
          Write-Host "[OK] [Scan] Synced $($discovered.Count) installed applications from $env:COMPUTERNAME." -ForegroundColor Green
        }
        elseif ($jobType -eq 'check_updates') {
          Write-Host "[Updates] Checking WinGet updates on $env:COMPUTERNAME..." -ForegroundColor Cyan
          try { Invoke-UpApi -Method 'POST' -Path "/api/agent/jobs/$jobId/progress" -Token $Token -BodyObj @{ percent = 45; step = 'checking_updates'; message = 'Querying WinGet for available updates' } | Out-Null } catch {}

          $upg = Run-WingetCapture -WingetArgs @('upgrade', '--accept-source-agreements')
          $upgRows = Parse-WingetTable -RawOutput $upg.stdout
          $updates = [System.Collections.Generic.List[hashtable]]::new()
          foreach ($u in $upgRows) {
            if (-not $u.id -or -not $u.available) { continue }
            if ($u.id -notmatch '^[A-Za-z0-9_+-]+(\\.[A-Za-z0-9_+-]+)+$') { continue }
            $updates.Add(@{
              name              = [string]$u.name
              package_id        = [string]$u.id
              installed_version = if ($u.version) { [string]$u.version } else { 'unknown' }
              available_version = [string]$u.available
              source            = if ($u.source) { [string]$u.source } else { 'winget' }
            })
          }
          Invoke-UpApi -Method 'POST' -Path "/api/agent/update-checks/$jobId/results" -Token $Token -BodyObj @{
            winget_available = $true
            updates          = $updates
          } | Out-Null
          Write-Host "[OK] [Updates] Reported $($updates.Count) available update(s) on $env:COMPUTERNAME." -ForegroundColor Green
        }
        elseif ($jobType -eq 'get_package_metadata') {
          $pkgIds = @($job.package_ids) | Select-Object -First 20
          $pkgResults = [System.Collections.Generic.List[hashtable]]::new()
          foreach ($pkgId in $pkgIds) {
            if (-not $pkgId) { continue }
            $sh = Run-WingetCapture -WingetArgs @('show', '--id', [string]$pkgId, '--exact', '--accept-source-agreements')
            $txt = $sh.stdout
            $ver = if ($txt -match '(?m)^Version:\\s*(.+)$') { $Matches[1].Trim() } else { $null }
            $pub = if ($txt -match '(?m)^Publisher:\\s*(.+)$') { $Matches[1].Trim() } else { $null }
            $homeUrl = if ($txt -match '(?m)^Homepage:\\s*(https?://\\S+)') { $Matches[1].Trim() } else { $null }
            $pubUrl  = if ($txt -match '(?m)^Publisher Url:\\s*(https?://\\S+)') { $Matches[1].Trim() } else { $null }
            $rnUrl   = if ($txt -match '(?m)^Release Notes Url:\\s*(https?://\\S+)') { $Matches[1].Trim() } else { $null }
            $pkgResults.Add(@{
              package_id        = [string]$pkgId
              version           = $ver
              publisher         = $pub
              homepage_url      = $homeUrl
              publisher_url     = $pubUrl
              release_notes_url = $rnUrl
              fetch_status      = 'success'
            })
          }
          Invoke-UpApi -Method 'POST' -Path "/api/agent/metadata/$jobId/results" -Token $Token -BodyObj @{
            packages = $pkgResults
          } | Out-Null
        }
        elseif ($jobType -eq 'apply_update') {
          $pkgId = [string]$job.package_id
          Write-Host "[Upgrade] Installing approved update for $pkgId..." -ForegroundColor Yellow
          try { Invoke-UpApi -Method 'POST' -Path "/api/agent/jobs/$jobId/progress" -Token $Token -BodyObj @{ percent = 50; step = 'installing_update'; message = "Upgrading $pkgId via WinGet" } | Out-Null } catch {}

          $res = Run-WingetCapture -WingetArgs @('upgrade', '--id', $pkgId, '--exact', '--silent', '--accept-package-agreements', '--accept-source-agreements')
          $ok = ($res.code -eq 0)
          Invoke-UpApi -Method 'POST' -Path "/api/agent/jobs/$jobId/results" -Token $Token -BodyObj @{
            success           = $ok
            exit_code         = [int]$res.code
            installed_version = if ($job.target_version) { [string]$job.target_version } else { $null }
            stderr            = if ($ok) { '' } else { ([string]$res.stdout).Substring(0, [Math]::Min(450, ([string]$res.stdout).Length)) }
          } | Out-Null
          if ($ok) {
            Write-Host "[OK] [Upgrade] Successfully updated $pkgId!" -ForegroundColor Green
          } else {
            Write-Host "[ERROR] [Upgrade] WinGet exited with code $($res.code) for $pkgId." -ForegroundColor Red
          }
        }
      }
    } catch {
      $statusCode = $null
      try { $statusCode = [int]$_.Exception.Response.StatusCode } catch {}
      if ($statusCode -eq 401) {
        Write-Host '[ERROR] Agent credential was revoked. Generate a new pairing code in Settings and run Step 2 (--pair).' -ForegroundColor Red
        exit 1
      }
    }

    Start-Sleep -Seconds $(if ($didWork) { 1 } else { 3 })
  }
}

Write-Host 'Usage: UpdatePilot.Agent.exe [--pair | --listen]' -ForegroundColor Yellow
exit 1
`;
}

function buildLauncherCompilerScript(): string {
  return `$ErrorActionPreference = 'Stop'
$InstallDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$ExePath = Join-Path $InstallDir 'UpdatePilot.Agent.exe'

$csharpSource = @'
using System;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Text;

public static class Program {
    public static int Main(string[] args) {
        string exeDir = Path.GetDirectoryName(Assembly.GetExecutingAssembly().Location);
        string scriptPath = Path.Combine(exeDir, "agent.ps1");
        if (!File.Exists(scriptPath)) {
            Console.Error.WriteLine("Missing agent runtime: " + scriptPath);
            return 1;
        }
        StringBuilder sb = new StringBuilder();
        sb.Append("-NoProfile -ExecutionPolicy Bypass -File \\"");
        sb.Append(scriptPath);
        sb.Append("\\"");
        foreach (string a in args) {
            sb.Append(" \\"");
            sb.Append(a.Replace("\\"", "\\\\\\""));
            sb.Append("\\"");
        }
        ProcessStartInfo psi = new ProcessStartInfo("powershell.exe", sb.ToString());
        psi.UseShellExecute = false;
        Process proc = Process.Start(psi);
        if (proc == null) return 1;
        proc.WaitForExit();
        return proc.ExitCode;
    }
}
'@

try {
  Add-Type -TypeDefinition $csharpSource -OutputAssembly $ExePath -OutputType ConsoleApplication
} catch {
  # If UpdatePilot.Agent.exe is already running/locked on disk, keep existing binary
  if (-not (Test-Path $ExePath)) { throw }
}
`;
}

function buildInstallerScript(defaultServerUrl: string): string {
  return `# UpdatePilot Windows Agent Installer (Step 1: Download, install, and pair)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$ApiUrl = if ($env:UPDATEPILOT_API_URL) { $env:UPDATEPILOT_API_URL.Trim().TrimEnd('/') } else { '${defaultServerUrl}' }
$AgentUrl = if ($env:UPDATEPILOT_AGENT_URL) { $env:UPDATEPILOT_AGENT_URL.Trim() } else { "$ApiUrl/api/agent/UpdatePilot-Agent-win-x64.zip" }
$InstallDir = Join-Path $env:LOCALAPPDATA 'UpdatePilot'
$TempZip = Join-Path ([System.IO.Path]::GetTempPath()) "UpdatePilot-Agent-$([Guid]::NewGuid().ToString('N')).zip"

Write-Host "[Install] Downloading UpdatePilot Windows Agent from $AgentUrl ..." -ForegroundColor Cyan
New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null

try {
  Invoke-WebRequest -Uri $AgentUrl -OutFile $TempZip -UseBasicParsing -TimeoutSec 60
  Expand-Archive -Path $TempZip -DestinationPath $InstallDir -Force
} finally {
  if (Test-Path $TempZip) { Remove-Item -Path $TempZip -Force -ErrorAction SilentlyContinue }
}

$BuilderScript = Join-Path $InstallDir 'build-launcher.ps1'
if (Test-Path $BuilderScript) {
  & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $BuilderScript
}

Write-Host "[OK] Installed UpdatePilot Agent to $InstallDir" -ForegroundColor Green

$ExePath = Join-Path $InstallDir 'UpdatePilot.Agent.exe'
$CmdPath = Join-Path $InstallDir 'UpdatePilot.Agent.cmd'
$env:UPDATEPILOT_API_URL = $ApiUrl
$env:UPDATEPILOT_ALLOWED_HOST = ([Uri]$ApiUrl).Host

if (Test-Path $ExePath) {
  & $ExePath --pair
} else {
  & $CmdPath --pair
}
`;
}

// 1. Downloadable UpdatePilot-Agent-win-x64.zip package (works on ANY Windows 10/11 PC)
agentBootstrapRouter.get(
  [
    '/UpdatePilot-Agent-win-x64.zip',
    '/agent/UpdatePilot-Agent-win-x64.zip',
    '/v1/agent/UpdatePilot-Agent-win-x64.zip',
  ],
  (req: Request, res: Response): void => {
    const defaultServerUrl = resolveServerBaseUrl(req);
    const cmdBatch =
      '@echo off\r\npowershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0agent.ps1" %*\r\nexit /b %ERRORLEVEL%\r\n';
    const readmeText = [
      'UpdatePilot Windows Agent (win-x64)',
      '===================================',
      '',
      'Quick Setup:',
      '1. Open PowerShell and extract this folder to %LOCALAPPDATA%\\UpdatePilot',
      '2. Run powershell -ExecutionPolicy Bypass -File .\\build-launcher.ps1',
      `3. Pair:   $env:UPDATEPILOT_API_URL="${defaultServerUrl}"; .\\UpdatePilot.Agent.exe --pair`,
      `4. Listen: $env:UPDATEPILOT_API_URL="${defaultServerUrl}"; .\\UpdatePilot.Agent.exe --listen`,
      '',
    ].join('\r\n');

    const zipBuffer = buildZipArchive([
      { name: 'agent.ps1', content: Buffer.from(buildAgentPowerShellRuntime(defaultServerUrl), 'utf-8') },
      { name: 'build-launcher.ps1', content: Buffer.from(buildLauncherCompilerScript(), 'utf-8') },
      { name: 'UpdatePilot.Agent.cmd', content: Buffer.from(cmdBatch, 'utf-8') },
      { name: 'install.ps1', content: Buffer.from(buildInstallerScript(defaultServerUrl), 'utf-8') },
      { name: 'README.txt', content: Buffer.from(readmeText, 'utf-8') },
    ]);

    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', 'attachment; filename="UpdatePilot-Agent-win-x64.zip"');
    res.setHeader('Content-Length', String(zipBuffer.length));
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).send(zipBuffer);
  }
);

// 2. Step 1 PowerShell Installer (/install.ps1 and /api/agent/install.ps1)
agentBootstrapRouter.get(
  ['/install.ps1', '/agent/install.ps1', '/v1/agent/install.ps1', '/agent/connect.ps1', '/v1/agent/connect.ps1'],
  (req: Request, res: Response): void => {
    const defaultServerUrl = resolveServerBaseUrl(req);
    const script = buildInstallerScript(defaultServerUrl);
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).send(script);
  }
);

# Orbtile live hook connector for Windows (PowerShell 5.1+ / pwsh).
# Source of truth: shared/orbtile-connect.ps1. Plugins carry identical copies.
#
# Usage:
#   orbtile-connect.ps1 <agent> <Event>
#   orbtile-connect.ps1 <agent> --test-event [--source <src>]
#   orbtile-connect.ps1 <agent> status
#   <agent>: claude | claude-code | codex
#
# Dynamic endpoint discovery only: reads %LOCALAPPDATA%\Orbtile\hook-endpoint.json or endpoint.json
# at runtime, authenticates the server via HMAC-SHA256 over the current-user named pipe, or delegates
# to Orbtile.HookHelper.exe / orbtile-hook.exe. Always exits 0 in hook mode.

$ErrorActionPreference = 'SilentlyContinue'

$agentRaw = ''
$modeOrEvent = ''
$testSource = 'onboarding_test'

$idx = 0
if ($args.Count -gt 0 -and $args[0] -eq '--test-event') {
    $agentRaw = 'claude'
    $modeOrEvent = '--test-event'
    $idx = 1
} else {
    if ($args.Count -gt 0) { $agentRaw = [string]$args[0] }
    if ($args.Count -gt 1) { $modeOrEvent = [string]$args[1] }
    $idx = 2
}

while ($idx -lt $args.Count) {
    $arg = [string]$args[$idx]
    if ($arg -eq '--source' -and ($idx + 1) -lt $args.Count) {
        $testSource = [string]$args[$idx + 1]
        $idx += 2
    } elseif ($arg -like '--source=*') {
        $testSource = $arg.Substring(9)
        $idx += 1
    } else {
        $idx += 1
    }
}

if ($testSource -notmatch '^[A-Za-z0-9_]{1,32}$') { $testSource = 'onboarding_test' }

switch ($agentRaw) {
    'claude'      { $agent = 'claude'; $canonicalAgent = 'claude-code'; $helperAgent = 'claude' }
    'claude-code' { $agent = 'claude'; $canonicalAgent = 'claude-code'; $helperAgent = 'claude' }
    'codex'       { $agent = 'codex';  $canonicalAgent = 'codex';       $helperAgent = 'codex'  }
    default       { exit 0 }
}

if ($agent -eq 'claude') {
    $cfgDir = if ($env:CLAUDE_CONFIG_DIR) { $env:CLAUDE_CONFIG_DIR } else { Join-Path $env:USERPROFILE '.claude' }
    $configFile = Join-Path $cfgDir 'settings.json'
} else {
    $cfgDir = if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $env:USERPROFILE '.codex' }
    $configFile = Join-Path $cfgDir 'hooks.json'
}

$timeoutMs = 1200
if ($env:ORBTILE_CONNECT_TIMEOUT) {
    $parsedSec = 0.0
    if ([double]::TryParse($env:ORBTILE_CONNECT_TIMEOUT, [Globalization.NumberStyles]::Float, [Globalization.CultureInfo]::InvariantCulture, [ref]$parsedSec)) {
        if ($parsedSec -ge 0.1 -and $parsedSec -le 2.0) {
            $timeoutMs = [int][math]::Round($parsedSec * 1000)
        }
    }
}

function Get-DesktopMarker {
    if (-not (Test-Path -LiteralPath $configFile -PathType Leaf)) { return '' }
    $text = Get-Content -LiteralPath $configFile -Raw
    if (-not $text) { return '' }
    if ($agent -eq 'claude') {
        $m = [regex]::Match($text, '"(orbtile@orbtile|orbtile-enterprise@orbtile-enterprise|orbtile-sandbox@orbtile-sandbox)"\s*:\s*true')
        if ($m.Success) { return ('plugin ' + $m.Groups[1].Value) }
        if ($text -match '--orbtile-claude-hook') { return 'desktop --orbtile-claude-hook' }
        if ($text -match '"path"\s*:\s*"[^"]*[Oo]rbtile[^"]*claude-plugin[/\\]*"' -and $text -notmatch '"(orbtile@orbtile|orbtile-enterprise@orbtile-enterprise|orbtile-sandbox@orbtile-sandbox)"\s*:\s*false') {
            return 'desktop claude-plugin marketplace'
        }
        return ''
    } else {
        if ($text -match 'orbtile(-[a-z]+)?-codex-hook') { return 'desktop orbtile-codex-hook' }
        if ($text -match '--orbtile-agent["\s,]+codex') { return 'desktop --orbtile-agent codex' }
        return ''
    }
}

function Test-RegularNonReparseFile([string]$Path) {
    if (-not $Path) { return $false }
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return $false }
    try {
        $item = Get-Item -LiteralPath $Path -Force -ErrorAction Stop
        if ($item.Attributes -band [IO.FileAttributes]::Directory) { return $false }
        if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { return $false }
        return $true
    } catch {
        return $false
    }
}

function Test-SecureEndpointFile([string]$Path) {
    if (-not (Test-RegularNonReparseFile $Path)) { return $false }
    try {
        $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
        $currentUser = $identity.User
        $currentOwner = $identity.Owner
        if ($null -eq $currentUser) { return $false }
        $acl = Get-Acl -LiteralPath $Path -ErrorAction Stop
        $ownerSid = $acl.GetOwner([Security.Principal.SecurityIdentifier])
        if ($null -eq $ownerSid) { return $false }
        if ($ownerSid.Equals($currentUser)) { return $true }
        if ($null -ne $currentOwner -and $ownerSid.Equals($currentOwner)) { return $true }
        return $false
    } catch {
        return $false
    }
}

function Test-IsUnderWindowsApps([string]$Path, [string]$LocalAppData) {
    if (-not $Path -or -not $LocalAppData) { return $false }
    try {
        $winApps = [IO.Path]::GetFullPath((Join-Path $LocalAppData 'Microsoft\WindowsApps')).TrimEnd('\') + '\'
        $full = [IO.Path]::GetFullPath($Path)
        return $full.StartsWith($winApps, [StringComparison]::OrdinalIgnoreCase)
    } catch {
        return $false
    }
}

function Test-HookHelperFile([string]$Path, [string]$LocalAppData) {
    if (-not $Path) { return $false }
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return $false }
    try {
        $item = Get-Item -LiteralPath $Path -Force -ErrorAction Stop
        if ($item.Attributes -band [IO.FileAttributes]::Directory) { return $false }
        if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
            # Windows Store MSIX App Execution Aliases under Microsoft\WindowsApps use IO_REPARSE_TAG_APPEXECLINK.
            return (Test-IsUnderWindowsApps $Path $LocalAppData)
        }
        return $true
    } catch {
        return $false
    }
}

function Find-EndpointFile {
    if ($env:ORBTILE_HOOK_ENDPOINT_FILE) {
        if (Test-SecureEndpointFile $env:ORBTILE_HOOK_ENDPOINT_FILE) { return $env:ORBTILE_HOOK_ENDPOINT_FILE }
        return ''
    }
    $candidates = @()
    if ($env:ORBTILE_STATE_DIR) {
        $candidates += (Join-Path $env:ORBTILE_STATE_DIR 'hook-endpoint.json')
        $candidates += (Join-Path $env:ORBTILE_STATE_DIR 'endpoint.json')
    }
    $la = if ($env:ORBTILE_WIN_LOCALAPPDATA) { $env:ORBTILE_WIN_LOCALAPPDATA } else { $env:LOCALAPPDATA }
    if ($la) {
        $candidates += (Join-Path $la 'Orbtile\hook-endpoint.json')
        $candidates += (Join-Path $la 'Orbtile\endpoint.json')
        $candidates += (Join-Path $la 'Orbtile Enterprise\hook-endpoint.json')
        $candidates += (Join-Path $la 'Orbtile Enterprise\endpoint.json')
    }
    foreach ($c in $candidates) {
        if (Test-SecureEndpointFile $c) { return $c }
    }
    return ''
}

function Find-HookHelper([string]$EndpointPath = '') {
    $la = if ($env:ORBTILE_WIN_LOCALAPPDATA) { $env:ORBTILE_WIN_LOCALAPPDATA } else { $env:LOCALAPPDATA }
    if ($env:ORBTILE_HOOK_HELPER) {
        if (Test-HookHelperFile $env:ORBTILE_HOOK_HELPER $la) { return $env:ORBTILE_HOOK_HELPER }
        return ''
    }
    if ($EndpointPath -and (Test-SecureEndpointFile $EndpointPath)) {
        try {
            $epRaw = Get-Content -LiteralPath $EndpointPath -Raw -ErrorAction Stop
            $epObj = $epRaw | ConvertFrom-Json -ErrorAction Stop
            $epHelper = if ($epObj.PSObject.Properties['helper']) { [string]$epObj.helper } elseif ($epObj.PSObject.Properties['Helper']) { [string]$epObj.Helper } else { '' }
            if ($epHelper -and (Test-HookHelperFile $epHelper $la)) { return $epHelper }
        } catch {}
    }
    $candidates = @()
    if ($la) {
        $candidates += (Join-Path $la 'Microsoft\WindowsApps\orbtile-hook.exe')
        $candidates += (Join-Path $la 'Programs\Orbtile\Orbtile.HookHelper.exe')
        $candidates += (Join-Path $la 'Orbtile\Orbtile.HookHelper.exe')
    }
    if ($env:ProgramFiles) {
        $candidates += (Join-Path $env:ProgramFiles 'Orbtile\Orbtile.HookHelper.exe')
    }
    foreach ($c in $candidates) {
        if (Test-HookHelperFile $c $la) { return $c }
    }
    return ''
}

function ConvertFrom-HexString([string]$Hex) {
    if (-not $Hex -or ($Hex.Length % 2) -ne 0) { throw 'Invalid hex' }
    $bytes = New-Object byte[] ($Hex.Length / 2)
    for ($i = 0; $i -lt $bytes.Length; $i++) {
        $bytes[$i] = [Convert]::ToByte($Hex.Substring($i * 2, 2), 16)
    }
    return $bytes
}

function ConvertTo-UpperHex([byte[]]$Bytes) {
    return ([BitConverter]::ToString($Bytes) -replace '-', '').ToUpperInvariant()
}

function New-RandomNonceHex {
    $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
    try {
        $buf = New-Object byte[] 32
        $rng.GetBytes($buf)
        return (ConvertTo-UpperHex $buf)
    } finally {
        $rng.Dispose()
    }
}

function Get-HookProof([byte[]]$KeyBytes, [string]$Role, [string]$ClientNonce, [string]$ServerNonce, [string]$Body = '') {
    $hmac = New-Object Security.Cryptography.HMACSHA256 (,$KeyBytes)
    try {
        $msg = "orbtile-0.2.17|$Role|$ClientNonce|$ServerNonce|$Body"
        $hash = $hmac.ComputeHash([Text.Encoding]::UTF8.GetBytes($msg))
        return (ConvertTo-UpperHex $hash)
    } finally {
        $hmac.Dispose()
    }
}

function Test-FixedTimeHexEqual([string]$ExpectedHex, [string]$ActualHex) {
    if (-not $ExpectedHex -or -not $ActualHex) { return $false }
    try {
        $a = ConvertFrom-HexString $ExpectedHex
        $b = ConvertFrom-HexString $ActualHex
        if ($a.Length -ne $b.Length) { return $false }
        $diff = 0
        for ($i = 0; $i -lt $a.Length; $i++) { $diff = $diff -bor ($a[$i] -bxor $b[$i]) }
        return ($diff -eq 0)
    } catch {
        return $false
    }
}

function Read-PipeLine([IO.Stream]$Stream, [int]$MaxBytes = 65536, [int]$DeadlineMs = 1200) {
    $ms = New-Object IO.MemoryStream
    $one = New-Object byte[] 1
    $sw = [Diagnostics.Stopwatch]::StartNew()
    try {
        while ($true) {
            $remaining = $DeadlineMs - [int]$sw.ElapsedMilliseconds
            if ($remaining -le 0) { throw (New-Object TimeoutException 'Pipe read timeout') }
            $task = $Stream.ReadAsync($one, 0, 1)
            if (-not $task.Wait($remaining)) { throw (New-Object TimeoutException 'Pipe read timeout') }
            $n = $task.Result
            if ($n -eq 0) { throw (New-Object IO.EndOfStreamException) }
            if ($one[0] -eq 10) {
                $utf8 = New-Object Text.UTF8Encoding($false, $true)
                return $utf8.GetString($ms.ToArray())
            }
            if ($ms.Length -ge $MaxBytes) { throw (New-Object IO.IOException 'Frame too large') }
            $ms.WriteByte($one[0])
        }
    } finally {
        $ms.Dispose()
    }
}

function Write-PipeLine([IO.Stream]$Stream, [string]$Value, [int]$DeadlineMs = 1200) {
    $utf8 = New-Object Text.UTF8Encoding($false, $true)
    $bytes = $utf8.GetBytes($Value + "`n")
    $task = $Stream.WriteAsync($bytes, 0, $bytes.Length)
    if (-not $task.Wait($DeadlineMs)) { throw (New-Object TimeoutException 'Pipe write timeout') }
    $Stream.Flush()
}

function Build-AllowedPayloadJson([string]$RawInput, [string]$EventName) {
    $allowKeys = @(
        'session_id', 'hook_event_name', 'cwd', 'model', 'session_title', 'prompt_id',
        'tool_name', 'tool_use_id', 'tool_label', 'tool_question',
        'notification_type', 'message', 'title',
        'agent_id', 'agent_type', 'source', 'reason',
        'error', 'error_details', 'is_interrupt', 'duration_ms',
        'message_id', 'turn_id', 'index', 'final', 'delta',
        'last_assistant_message', 'mcp_server_name',
        'stop_hook_active', 'background_task_count', 'trigger'
    )
    $out = [ordered]@{}
    if ($RawInput) {
        try {
            $parsed = $RawInput | ConvertFrom-Json -ErrorAction Stop
            if ($parsed -is [PSCustomObject]) {
                foreach ($k in $allowKeys) {
                    $prop = $parsed.PSObject.Properties[$k]
                    if ($null -eq $prop) { continue }
                    $val = $prop.Value
                    if ($val -is [string]) {
                        if ($val.Length -gt 4096) { $val = $val.Substring(0, 4096) }
                        $out[$k] = $val
                    } elseif ($val -is [bool] -or $val -is [int] -or $val -is [long] -or $val -is [double] -or $val -is [decimal]) {
                        $out[$k] = $val
                    }
                }
                if (-not $out.Contains('session_id')) {
                    foreach ($alias in @('sessionId', 'conversation_id', 'conversationId', 'invocation_id')) {
                        $ap = $parsed.PSObject.Properties[$alias]
                        if ($null -ne $ap -and $ap.Value -is [string]) {
                            $sv = $ap.Value
                            if ($sv.Length -gt 1024) { $sv = $sv.Substring(0, 1024) }
                            $out['session_id'] = $sv
                            break
                        }
                    }
                }
            }
        } catch {
            # Malformed stdin JSON: still send minimal event envelope cleanly.
        }
    }
    $out['orbtile_agent'] = $helperAgent
    $out['hook_event_name'] = $EventName
    return ($out | ConvertTo-Json -Compress -Depth 4)
}

function Send-OverNamedPipe([string]$EndpointPath, [string]$BodyJson) {
    $raw = Get-Content -LiteralPath $EndpointPath -Raw -ErrorAction Stop
    $ep = $raw | ConvertFrom-Json -ErrorAction Stop
    $pipeName = if ($ep.PSObject.Properties['Pipe']) { [string]$ep.Pipe } elseif ($ep.PSObject.Properties['pipe']) { [string]$ep.pipe } else { '' }
    $secretHex = if ($ep.PSObject.Properties['Secret']) { [string]$ep.Secret } elseif ($ep.PSObject.Properties['secret']) { [string]$ep.secret } else { '' }
    if ($pipeName -notmatch '^[A-Za-z0-9._-]+$' -or $secretHex -notmatch '^[0-9A-Fa-f]{32,128}$') {
        return $false
    }
    $keyBytes = ConvertFrom-HexString $secretHex
    $pipe = New-Object IO.Pipes.NamedPipeClientStream('.', $pipeName, [IO.Pipes.PipeDirection]::InOut, [IO.Pipes.PipeOptions]::Asynchronous)
    try {
        $pipe.Connect($timeoutMs)
        $clientNonce = New-RandomNonceHex
        Write-PipeLine $pipe $clientNonce $timeoutMs
        $helloLine = Read-PipeLine $pipe 65536 $timeoutMs
        $hello = $helloLine | ConvertFrom-Json -ErrorAction Stop
        $serverNonce = [string]$hello.nonce
        $serverProof = [string]$hello.proof
        $expectedServerProof = Get-HookProof $keyBytes 'server' $clientNonce $serverNonce ''
        if (-not (Test-FixedTimeHexEqual $expectedServerProof $serverProof)) {
            return $false
        }
        $clientProof = Get-HookProof $keyBytes 'client' $clientNonce $serverNonce $BodyJson
        $frameObj = [ordered]@{ body = $BodyJson; proof = $clientProof }
        $frameJson = $frameObj | ConvertTo-Json -Compress -Depth 4
        Write-PipeLine $pipe $frameJson $timeoutMs
        $reply = Read-PipeLine $pipe 65536 $timeoutMs
        return ($reply -eq 'OK')
    } finally {
        $pipe.Dispose()
    }
}

function Invoke-HookHelper([string]$HelperPath, [string[]]$HelperArgs, [string]$StdinText) {
    $quotedArgs = (($HelperArgs | ForEach-Object {
        if ($_ -match '[\s"]') { '"' + ($_ -replace '"', '\"') + '"' } else { $_ }
    }) -join ' ')
    $psi = New-Object Diagnostics.ProcessStartInfo
    if ($HelperPath -match '\.(cmd|bat)$') {
        $psi.FileName = 'cmd.exe'
        $psi.Arguments = "/d /c `"`"$HelperPath`" $quotedArgs`""
    } else {
        $psi.FileName = $HelperPath
        $psi.Arguments = $quotedArgs
    }
    $psi.UseShellExecute = $false
    $psi.RedirectStandardInput = $true
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.CreateNoWindow = $true
    $proc = [Diagnostics.Process]::Start($psi)
    if ($null -eq $proc) { return @{ ok = $false; out = '' } }
    try {
        if ($StdinText) {
            $utf8Bytes = [Text.Encoding]::UTF8.GetBytes($StdinText)
            $proc.StandardInput.BaseStream.Write($utf8Bytes, 0, $utf8Bytes.Length)
            $proc.StandardInput.BaseStream.Flush()
        }
        $proc.StandardInput.Close()
        $outTask = $proc.StandardOutput.ReadToEndAsync()
        if (-not $proc.WaitForExit($timeoutMs)) {
            try { $proc.Kill() } catch {}
            return @{ ok = $false; out = '' }
        }
        $outText = if ($outTask.Wait(200)) { $outTask.Result.Trim() } else { '' }
        return @{ ok = ($proc.ExitCode -eq 0); out = $outText }
    } finally {
        $proc.Dispose()
    }
}

function Read-BoundedStdin {
    if (-not [Console]::IsInputRedirected) { return '' }
    $stream = [Console]::OpenStandardInput()
    $maxBytes = 65536
    $buf = New-Object byte[] $maxBytes
    $total = 0
    while ($total -lt $maxBytes) {
        $n = $stream.Read($buf, $total, $maxBytes - $total)
        if ($n -le 0) { break }
        $total += $n
    }
    if ($total -eq 0) { return '' }
    $offset = 0
    if ($total -ge 3 -and $buf[0] -eq 0xEF -and $buf[1] -eq 0xBB -and $buf[2] -eq 0xBF) {
        $offset = 3
    }
    return [Text.Encoding]::UTF8.GetString($buf, $offset, $total - $offset)
}

if ($modeOrEvent -eq 'status') {
    $marker = Get-DesktopMarker
    $epFile = Find-EndpointFile
    $helper = Find-HookHelper $epFile
    [Console]::Out.WriteLine("Orbtile plugin status for $canonicalAgent")
    [Console]::Out.WriteLine('- Platform: windows')
    if ($marker) {
        [Console]::Out.WriteLine("- Desktop integration: active ($marker in $configFile; plugin hooks stand down to avoid duplicate events)")
    } else {
        [Console]::Out.WriteLine('- Desktop integration: not detected (plugin hooks active)')
    }
    if ($epFile) {
        [Console]::Out.WriteLine("- Running endpoint: found ($epFile)")
    } else {
        [Console]::Out.WriteLine('- Running endpoint: not found (Orbtile app does not appear to be running)')
    }
    if ($helper) {
        [Console]::Out.WriteLine("- Windows helper: found ($helper)")
    } else {
        [Console]::Out.WriteLine('- Windows helper: not found (using PowerShell named-pipe client)')
    }
    exit 0
}

if ($modeOrEvent -eq '--test-event') {
    $pingObj = [ordered]@{
        hook_event_name = 'OrbtilePing'
        orbtile_agent   = $canonicalAgent
        source          = $testSource
    }
    $pingJson = $pingObj | ConvertTo-Json -Compress
    $epFile = Find-EndpointFile
    if ($epFile) {
        try {
            if (Send-OverNamedPipe $epFile $pingJson) {
                [Console]::Out.WriteLine("OK (200): Orbtile received OrbtilePing for $canonicalAgent (source=$testSource)")
                exit 0
            }
        } catch {}
    }
    $helper = Find-HookHelper $epFile
    if ($helper) {
        $res = Invoke-HookHelper $helper @('--orbtile-ping', '--orbtile-agent', $helperAgent, '--source', $testSource) $pingJson
        if ($res.ok -and ($res.out -eq '200' -or $res.out -eq 'OK')) {
            [Console]::Out.WriteLine("OK (200): Orbtile received OrbtilePing for $canonicalAgent via helper (source=$testSource)")
            exit 0
        }
    }
    [Console]::Out.WriteLine("FAIL (000): Orbtile did not accept OrbtilePing for $canonicalAgent")
    exit 1
}

# --- Standard hook forwarding mode (always exit 0, never block) ---
if ($modeOrEvent -notmatch '^[A-Za-z][A-Za-z0-9]{0,63}$') { exit 0 }

if ($env:ORBTILE_FORCE_PLUGIN -ne '1') {
    if ($agent -eq 'claude' -and ($env:PLUGIN_ROOT -or $env:ZCODE_PLUGIN_ROOT)) { exit 0 }
    if (Get-DesktopMarker) { exit 0 }
}

if ($agent -eq 'codex' -and $modeOrEvent -eq 'PermissionRequest') { exit 0 }

$rawInput = Read-BoundedStdin

# Prefer direct named-pipe handshake when endpoint.json / hook-endpoint.json is present.
$epFile = Find-EndpointFile
if ($epFile -and (-not $env:ORBTILE_HOOK_HELPER -or $env:ORBTILE_HOOK_ENDPOINT_FILE)) {
    try {
        $bodyJson = Build-AllowedPayloadJson $rawInput $modeOrEvent
        if (Send-OverNamedPipe $epFile $bodyJson) { exit 0 }
    } catch {}
}

# Fallback: delegate to Orbtile.HookHelper.exe / orbtile-hook.exe if present.
$helper = Find-HookHelper $epFile
if ($helper) {
    try {
        $null = Invoke-HookHelper $helper @('--orbtile-agent', $helperAgent, '--event', $modeOrEvent) $rawInput
    } catch {}
}

exit 0

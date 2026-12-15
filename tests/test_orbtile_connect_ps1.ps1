# Tests for shared/orbtile-connect.ps1 and shared/orbtile-connect.cmd on Windows.
# Exercises real NamedPipeServerStream mutual HMAC-SHA256 handshake, field stripping,
# OrbtilePing --test-event, desktop deduplication, helper fallback, and quiet exit 0.
# Usage (Windows): powershell -NoProfile -ExecutionPolicy Bypass -File tests\test_orbtile_connect_ps1.ps1

$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $PSScriptRoot
$script = Join-Path $here 'shared\orbtile-connect.ps1'
$cmdWrapper = Join-Path $here 'codex\orbtile\skills\orbtile-connect\scripts\orbtile-connect.cmd'

$script:pass = 0
$script:fail = 0
function Ok { $script:pass++ }
function Bad([string]$m) { $script:fail++; Write-Output "FAIL $m" }

$tmp = Join-Path ([IO.Path]::GetTempPath()) ("orbtile-connect-ps1-test-" + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tmp | Out-Null

function Start-MockPipeServer([string]$PipeName, [string]$SecretHex, [string]$OutFile, [switch]$BadServerProof) {
    $ps = [PowerShell]::Create()
    $null = $ps.AddScript({
        param($pipeName, $secretHex, $outFile, $badProof)
        function FromHex([string]$h) {
            $b = New-Object byte[] ($h.Length / 2)
            for ($i = 0; $i -lt $b.Length; $i++) { $b[$i] = [Convert]::ToByte($h.Substring($i * 2, 2), 16) }
            return $b
        }
        function ToHex([byte[]]$b) { ([BitConverter]::ToString($b) -replace '-', '').ToUpperInvariant() }
        function Proof([byte[]]$k, [string]$r, [string]$c, [string]$s, [string]$body) {
            $h = New-Object Security.Cryptography.HMACSHA256 (,$k)
            try { ToHex ($h.ComputeHash([Text.Encoding]::UTF8.GetBytes("orbtile-0.2.17|$r|$c|$s|$body"))) } finally { $h.Dispose() }
        }
        function ReadLine([IO.Stream]$st) {
            $ms = New-Object IO.MemoryStream
            $one = New-Object byte[] 1
            while ($st.Read($one, 0, 1) -gt 0) {
                if ($one[0] -eq 10) { return ([Text.Encoding]::UTF8.GetString($ms.ToArray())) }
                $ms.WriteByte($one[0])
            }
            return $null
        }
        function WriteLine([IO.Stream]$st, [string]$v) {
            $bytes = [Text.Encoding]::UTF8.GetBytes($v + "`n")
            $st.Write($bytes, 0, $bytes.Length)
            $st.Flush()
        }
        $key = FromHex $secretHex
        $srv = New-Object IO.Pipes.NamedPipeServerStream($pipeName, [IO.Pipes.PipeDirection]::InOut, 1, [IO.Pipes.PipeTransmissionMode]::Byte, [IO.Pipes.PipeOptions]::Asynchronous)
        try {
            $ar = $srv.BeginWaitForConnection($null, $null)
            if (-not $ar.AsyncWaitHandle.WaitOne(8000)) { return }
            $srv.EndWaitForConnection($ar)
            $clientNonce = ReadLine $srv
            if (-not $clientNonce) { return }
            $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
            $buf = New-Object byte[] 32; $rng.GetBytes($buf); $rng.Dispose()
            $serverNonce = ToHex $buf
            $serverProof = if ($badProof) { '0' * 64 } else { Proof $key 'server' $clientNonce $serverNonce '' }
            $hello = (@{ nonce = $serverNonce; proof = $serverProof } | ConvertTo-Json -Compress)
            WriteLine $srv $hello
            $frameLine = ReadLine $srv
            if (-not $frameLine) { return }
            $frame = $frameLine | ConvertFrom-Json
            $expected = Proof $key 'client' $clientNonce $serverNonce ([string]$frame.body)
            if ($expected -ceq ([string]$frame.proof).ToUpperInvariant()) {
                Set-Content -LiteralPath $outFile -Value ([string]$frame.body) -Encoding utf8
                WriteLine $srv 'OK'
            } else {
                WriteLine $srv 'ERR'
            }
        } catch {
        } finally {
            $srv.Dispose()
        }
    }).AddArgument($PipeName).AddArgument($SecretHex).AddArgument($OutFile).AddArgument([bool]$BadServerProof)
    $handle = $ps.BeginInvoke()
    Start-Sleep -Milliseconds 150
    return @{ ps = $ps; handle = $handle }
}

function Stop-MockPipeServer($srv) {
    try { $null = $srv.handle.AsyncWaitHandle.WaitOne(3000) } catch {}
    try { $srv.ps.EndInvoke($srv.handle) } catch {}
    try { $srv.ps.Dispose() } catch {}
}

function Invoke-Connect([string[]]$ScriptArgs, [hashtable]$EnvOverrides, [string]$StdinText = '', [string]$FileToRun = $script) {
    $psi = New-Object Diagnostics.ProcessStartInfo
    if ($FileToRun -like '*.cmd') {
        $psi.FileName = 'cmd.exe'
        $psi.Arguments = "/d /c `"`"$FileToRun`" $($ScriptArgs -join ' ')`""
    } else {
        $psi.FileName = 'powershell.exe'
        $psi.Arguments = "-NoProfile -ExecutionPolicy Bypass -File `"$FileToRun`" $($ScriptArgs -join ' ')"
    }
    $psi.UseShellExecute = $false
    $psi.RedirectStandardInput = $true
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.CreateNoWindow = $true
    foreach ($k in $EnvOverrides.Keys) {
        if ($null -eq $EnvOverrides[$k]) {
            $psi.EnvironmentVariables.Remove($k)
        } else {
            $psi.EnvironmentVariables[$k] = [string]$EnvOverrides[$k]
        }
    }
    $p = [Diagnostics.Process]::Start($psi)
    if ($StdinText) {
        $utf8Bytes = [Text.Encoding]::UTF8.GetBytes($StdinText)
        $p.StandardInput.BaseStream.Write($utf8Bytes, 0, $utf8Bytes.Length)
        $p.StandardInput.BaseStream.Flush()
    }
    $p.StandardInput.Close()
    $out = $p.StandardOutput.ReadToEnd()
    $err = $p.StandardError.ReadToEnd()
    $p.WaitForExit(10000) | Out-Null
    return @{ code = $p.ExitCode; out = $out.Trim(); err = $err.Trim() }
}

$secret = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
$baseCfg = Join-Path $tmp 'cfg'
$baseLocal = Join-Path $tmp 'local'
New-Item -ItemType Directory -Force -Path $baseCfg, (Join-Path $baseLocal 'Orbtile') | Out-Null

# --- 1. Claude hook over real Windows named pipe with HMAC handshake & field allowlist ---
$pipe1 = 'orbtile-hooks-ps1test-' + [guid]::NewGuid().ToString('N').Substring(0, 12)
$out1 = Join-Path $tmp 'received1.json'
$ep1 = Join-Path $baseLocal 'Orbtile\endpoint.json'
Set-Content -LiteralPath $ep1 -Value (@{ Pipe = $pipe1; Secret = $secret } | ConvertTo-Json -Compress) -Encoding ascii
$srv1 = Start-MockPipeServer $pipe1 $secret $out1
$res1 = Invoke-Connect @('claude', 'PostToolUse') @{
    CLAUDE_CONFIG_DIR = $baseCfg; LOCALAPPDATA = $baseLocal; ORBTILE_HOOK_ENDPOINT_FILE = $null; ORBTILE_HOOK_HELPER = $null; ORBTILE_STATE_DIR = $null; PLUGIN_ROOT = $null; ZCODE_PLUGIN_ROOT = $null
} '{"session_id":"win-s1","tool_name":"Bash","prompt":"SECRET_PROMPT_DO_NOT_SEND"}'
Stop-MockPipeServer $srv1
if ($res1.code -eq 0 -and (Test-Path -LiteralPath $out1)) {
    $rec1 = Get-Content -LiteralPath $out1 -Raw | ConvertFrom-Json
    if ($rec1.session_id -eq 'win-s1' -and $rec1.tool_name -eq 'Bash' -and $rec1.hook_event_name -eq 'PostToolUse' -and $rec1.orbtile_agent -eq 'claude' -and (-not $rec1.PSObject.Properties['prompt'])) { Ok }
    else { Bad "pipe-claude payload wrong: $($rec1 | ConvertTo-Json -Compress)" }
} else {
    Bad "pipe-claude failed (code=$($res1.code), err=$($res1.err))"
}

# --- 2. Codex hook via .cmd polyglot wrapper over real Windows named pipe ---
$pipe2 = 'orbtile-hooks-ps1test-' + [guid]::NewGuid().ToString('N').Substring(0, 12)
$out2 = Join-Path $tmp 'received2.json'
Set-Content -LiteralPath $ep1 -Value (@{ Pipe = $pipe2; Secret = $secret } | ConvertTo-Json -Compress) -Encoding ascii
$srv2 = Start-MockPipeServer $pipe2 $secret $out2
$res2 = Invoke-Connect @('codex', 'Stop') @{
    CODEX_HOME = $baseCfg; LOCALAPPDATA = $baseLocal; ORBTILE_HOOK_ENDPOINT_FILE = $null; ORBTILE_HOOK_HELPER = $null; ORBTILE_STATE_DIR = $null
} '{"session_id":"win-cx1"}' $cmdWrapper
Stop-MockPipeServer $srv2
if ($res2.code -eq 0 -and (Test-Path -LiteralPath $out2)) {
    $rec2 = Get-Content -LiteralPath $out2 -Raw | ConvertFrom-Json
    if ($rec2.session_id -eq 'win-cx1' -and $rec2.hook_event_name -eq 'Stop' -and $rec2.orbtile_agent -eq 'codex') { Ok }
    else { Bad "pipe-codex payload wrong: $($rec2 | ConvertTo-Json -Compress)" }
} else {
    Bad "pipe-codex via cmd wrapper failed (code=$($res2.code), err=$($res2.err))"
}

# --- 3. Self-test --test-event (OrbtilePing) over real named pipe ---
$pipe3 = 'orbtile-hooks-ps1test-' + [guid]::NewGuid().ToString('N').Substring(0, 12)
$out3 = Join-Path $tmp 'received3.json'
Set-Content -LiteralPath $ep1 -Value (@{ Pipe = $pipe3; Secret = $secret } | ConvertTo-Json -Compress) -Encoding ascii
$srv3 = Start-MockPipeServer $pipe3 $secret $out3
$res3 = Invoke-Connect @('claude', '--test-event', '--source', 'plugin_test') @{
    CLAUDE_CONFIG_DIR = $baseCfg; LOCALAPPDATA = $baseLocal; ORBTILE_HOOK_ENDPOINT_FILE = $null; ORBTILE_HOOK_HELPER = $null; ORBTILE_STATE_DIR = $null
}
Stop-MockPipeServer $srv3
if ($res3.code -eq 0 -and $res3.out -like 'OK (200)*plugin_test*' -and (Test-Path -LiteralPath $out3)) {
    $rec3 = Get-Content -LiteralPath $out3 -Raw | ConvertFrom-Json
    if ($rec3.hook_event_name -eq 'OrbtilePing' -and $rec3.orbtile_agent -eq 'claude-code' -and $rec3.source -eq 'plugin_test') { Ok }
    else { Bad "pipe-ping payload wrong: $($rec3 | ConvertTo-Json -Compress)" }
} else {
    Bad "pipe-ping failed (code=$($res3.code), out=$($res3.out))"
}

# --- 4. Server with invalid HMAC proof is rejected BEFORE payload is sent ---
$pipe4 = 'orbtile-hooks-ps1test-' + [guid]::NewGuid().ToString('N').Substring(0, 12)
$out4 = Join-Path $tmp 'received4.json'
Set-Content -LiteralPath $ep1 -Value (@{ Pipe = $pipe4; Secret = $secret } | ConvertTo-Json -Compress) -Encoding ascii
$srv4 = Start-MockPipeServer $pipe4 $secret $out4 -BadServerProof
$res4 = Invoke-Connect @('claude', 'Stop') @{
    CLAUDE_CONFIG_DIR = $baseCfg; LOCALAPPDATA = $baseLocal; ORBTILE_HOOK_ENDPOINT_FILE = $null; ORBTILE_HOOK_HELPER = $null; ORBTILE_STATE_DIR = $null
} '{"session_id":"never-send"}'
Stop-MockPipeServer $srv4
if ($res4.code -eq 0 -and (-not (Test-Path -LiteralPath $out4))) { Ok } else { Bad "bad-server-proof was not rejected" }

# --- 5. Desktop deduplication (Claude orbtile@orbtile:true and Codex --orbtile-agent codex) ---
$dedupCfg = Join-Path $tmp 'dedup-cfg'
New-Item -ItemType Directory -Force -Path $dedupCfg | Out-Null
Set-Content -LiteralPath (Join-Path $dedupCfg 'settings.json') -Value '{"enabledPlugins":{"orbtile@orbtile":true}}' -Encoding ascii
$pipe5 = 'orbtile-hooks-ps1test-' + [guid]::NewGuid().ToString('N').Substring(0, 12)
$out5 = Join-Path $tmp 'received5.json'
Set-Content -LiteralPath $ep1 -Value (@{ Pipe = $pipe5; Secret = $secret } | ConvertTo-Json -Compress) -Encoding ascii
$srv5 = Start-MockPipeServer $pipe5 $secret $out5
$res5 = Invoke-Connect @('claude', 'Stop') @{
    CLAUDE_CONFIG_DIR = $dedupCfg; LOCALAPPDATA = $baseLocal; ORBTILE_HOOK_ENDPOINT_FILE = $null; ORBTILE_HOOK_HELPER = $null; ORBTILE_STATE_DIR = $null; ORBTILE_FORCE_PLUGIN = $null
} '{"session_id":"should-dedup"}'
if ($res5.code -eq 0 -and (-not (Test-Path -LiteralPath $out5))) { Ok } else { Bad "claude desktop dedup failed" }
# Now with ORBTILE_FORCE_PLUGIN=1 against the same waiting server -> succeeds!
$res5b = Invoke-Connect @('claude', 'Stop') @{
    CLAUDE_CONFIG_DIR = $dedupCfg; LOCALAPPDATA = $baseLocal; ORBTILE_HOOK_ENDPOINT_FILE = $null; ORBTILE_HOOK_HELPER = $null; ORBTILE_STATE_DIR = $null; ORBTILE_FORCE_PLUGIN = '1'
} '{"session_id":"forced-ok"}'
Stop-MockPipeServer $srv5
if ($res5b.code -eq 0 -and (Test-Path -LiteralPath $out5)) { Ok } else { Bad "ORBTILE_FORCE_PLUGIN=1 failed" }

# --- 6. Helper fallback via ORBTILE_HOOK_HELPER ---
$helperLog = Join-Path $tmp 'helper-fallback.log'
$helperCmd = Join-Path $tmp 'mock-helper.cmd'
Set-Content -LiteralPath $helperCmd -Value "@echo off`r`necho %*>>`"$helperLog`"`r`nexit /b 0" -Encoding ascii
$emptyLocal = Join-Path $tmp 'empty-local'
New-Item -ItemType Directory -Force -Path $emptyLocal | Out-Null
$res6 = Invoke-Connect @('claude', 'PreToolUse') @{
    CLAUDE_CONFIG_DIR = $baseCfg; LOCALAPPDATA = $emptyLocal; ORBTILE_HOOK_ENDPOINT_FILE = $null; ORBTILE_HOOK_HELPER = $helperCmd; ORBTILE_STATE_DIR = $null
} '{"session_id":"helper1"}'
if ($res6.code -eq 0 -and (Test-Path -LiteralPath $helperLog) -and ((Get-Content -LiteralPath $helperLog -Raw) -match '--orbtile-agent claude --event PreToolUse')) { Ok }
else { Bad "helper fallback failed" }

# --- 7. Quiet exit 0 when Orbtile is not running ---
$res7 = Invoke-Connect @('claude', 'Stop') @{
    CLAUDE_CONFIG_DIR = $baseCfg; LOCALAPPDATA = $emptyLocal; ORBTILE_HOOK_ENDPOINT_FILE = $null; ORBTILE_HOOK_HELPER = $null; ORBTILE_STATE_DIR = $null
} '{}'
if ($res7.code -eq 0 -and $res7.out -eq '') { Ok } else { Bad "not-running expected quiet exit 0, got code=$($res7.code) out=$($res7.out)" }

# --- 8. Status never leaks Secret ---
$res8 = Invoke-Connect @('claude', 'status') @{
    CLAUDE_CONFIG_DIR = $baseCfg; LOCALAPPDATA = $baseLocal; ORBTILE_HOOK_ENDPOINT_FILE = $null; ORBTILE_HOOK_HELPER = $null; ORBTILE_STATE_DIR = $null
}
if ($res8.code -eq 0 -and $res8.out -match 'Running endpoint: found' -and (-not $res8.out.Contains($secret))) { Ok } else { Bad "status output wrong or leaked secret: $($res8.out)" }

# --- 9. Non-ASCII UTF-8 stdin cwd & session_title preserved without OEM codepage corruption (FINDING-7) ---
$pipe9 = 'orbtile-hooks-ps1test-' + [guid]::NewGuid().ToString('N').Substring(0, 12)
$out9 = Join-Path $tmp 'received9.json'
Set-Content -LiteralPath $ep1 -Value (@{ Pipe = $pipe9; Secret = $secret } | ConvertTo-Json -Compress) -Encoding ascii
$utfCwd = 'C:\Users\example\caf' + [char]0x00E9
$utfTitle = 'Fix ' + [char]0x65E5 + [char]0x672C + [char]0x8A9E + ' title'
$utfPayload = (@{ session_id = 'win-utf8'; cwd = $utfCwd; session_title = $utfTitle } | ConvertTo-Json -Compress)
$srv9 = Start-MockPipeServer $pipe9 $secret $out9
$res9 = Invoke-Connect @('claude', 'UserPromptSubmit') @{
    CLAUDE_CONFIG_DIR = $baseCfg; LOCALAPPDATA = $baseLocal; ORBTILE_HOOK_ENDPOINT_FILE = $null; ORBTILE_HOOK_HELPER = $null; ORBTILE_STATE_DIR = $null; PLUGIN_ROOT = $null; ZCODE_PLUGIN_ROOT = $null
} $utfPayload
Stop-MockPipeServer $srv9
if ($res9.code -eq 0 -and (Test-Path -LiteralPath $out9)) {
    $rec9 = Get-Content -LiteralPath $out9 -Raw -Encoding utf8 | ConvertFrom-Json
    if ($rec9.cwd -ceq $utfCwd -and $rec9.session_title -ceq $utfTitle) { Ok }
    else { Bad "utf8 stdin corrupted: cwd=$($rec9.cwd) title=$($rec9.session_title)" }
} else {
    Bad "utf8 stdin delivery failed (code=$($res9.code), err=$($res9.err))"
}

# --- 10. Endpoint file security: owner SID check & non-reparse enforcement (FINDING-3 & FINDING-7) ---
$secLocal = Join-Path $tmp 'sec-local'
$secOrb = Join-Path $secLocal 'Orbtile'
New-Item -ItemType Directory -Force -Path $secOrb | Out-Null
# 10a: Endpoint file explicitly owned by current user SID succeeds
$pipe10a = 'orbtile-hooks-ps1test-' + [guid]::NewGuid().ToString('N').Substring(0, 12)
$out10a = Join-Path $tmp 'received10a.json'
$epUser = Join-Path $secOrb 'endpoint.json'
Set-Content -LiteralPath $epUser -Value (@{ Pipe = $pipe10a; Secret = $secret } | ConvertTo-Json -Compress) -Encoding ascii
try {
    $aclUser = Get-Acl -LiteralPath $epUser
    $aclUser.SetOwner([Security.Principal.WindowsIdentity]::GetCurrent().User)
    Set-Acl -LiteralPath $epUser -AclObject $aclUser
} catch {}
$srv10a = Start-MockPipeServer $pipe10a $secret $out10a
$res10a = Invoke-Connect @('claude', 'Stop') @{
    CLAUDE_CONFIG_DIR = $baseCfg; LOCALAPPDATA = $secLocal; ORBTILE_HOOK_ENDPOINT_FILE = $null; ORBTILE_HOOK_HELPER = $null; ORBTILE_STATE_DIR = $null
} '{"session_id":"owner-ok"}'
Stop-MockPipeServer $srv10a
if ($res10a.code -eq 0 -and (Test-Path -LiteralPath $out10a)) { Ok } else { Bad "owner-current-user endpoint rejected" }

# 10b: Endpoint file owned by foreign SID (NT AUTHORITY\SYSTEM S-1-5-18) is rejected
$foreignEp = Join-Path $tmp 'foreign-endpoint.json'
$pipe10b = 'orbtile-hooks-ps1test-' + [guid]::NewGuid().ToString('N').Substring(0, 12)
$out10b = Join-Path $tmp 'received10b.json'
Set-Content -LiteralPath $foreignEp -Value (@{ Pipe = $pipe10b; Secret = $secret } | ConvertTo-Json -Compress) -Encoding ascii
$foreignSet = $false
try {
    $aclSys = Get-Acl -LiteralPath $foreignEp
    $aclSys.SetOwner([Security.Principal.SecurityIdentifier]'S-1-5-18')
    Set-Acl -LiteralPath $foreignEp -AclObject $aclSys
    $foreignSet = ((Get-Acl -LiteralPath $foreignEp).GetOwner([Security.Principal.SecurityIdentifier]).Value -eq 'S-1-5-18')
} catch {}
if ($foreignSet) {
    $srv10b = Start-MockPipeServer $pipe10b $secret $out10b
    $res10b = Invoke-Connect @('claude', 'Stop') @{
        CLAUDE_CONFIG_DIR = $baseCfg; LOCALAPPDATA = $emptyLocal; ORBTILE_HOOK_ENDPOINT_FILE = $foreignEp; ORBTILE_HOOK_HELPER = $null; ORBTILE_STATE_DIR = $null
    } '{"session_id":"foreign-owner"}'
    Stop-MockPipeServer $srv10b
    if ($res10b.code -eq 0 -and (-not (Test-Path -LiteralPath $out10b))) { Ok } else { Bad "foreign-owner endpoint was NOT rejected" }
} else {
    Bad "could not set foreign owner SID S-1-5-18 in test"
}

# 10c: Symlink (ReparsePoint) endpoint.json is rejected
$epLinkDir = Join-Path $tmp 'ep-link-local\Orbtile'
New-Item -ItemType Directory -Force -Path $epLinkDir | Out-Null
$epLink = Join-Path $epLinkDir 'endpoint.json'
$null = cmd.exe /d /c "mklink `"$epLink`" `"$ep1`"" 2>&1
$pipe10c = 'orbtile-hooks-ps1test-' + [guid]::NewGuid().ToString('N').Substring(0, 12)
$out10c = Join-Path $tmp 'received10c.json'
Set-Content -LiteralPath $ep1 -Value (@{ Pipe = $pipe10c; Secret = $secret } | ConvertTo-Json -Compress) -Encoding ascii
$srv10c = Start-MockPipeServer $pipe10c $secret $out10c
$res10c = Invoke-Connect @('claude', 'Stop') @{
    CLAUDE_CONFIG_DIR = $baseCfg; LOCALAPPDATA = (Join-Path $tmp 'ep-link-local'); ORBTILE_HOOK_ENDPOINT_FILE = $null; ORBTILE_HOOK_HELPER = $null; ORBTILE_STATE_DIR = $null
} '{"session_id":"reparse-ep"}'
Stop-MockPipeServer $srv10c
if ($res10c.code -eq 0 -and (-not (Test-Path -LiteralPath $out10c))) { Ok } else { Bad "reparse endpoint.json was NOT rejected" }

# --- 11. Windows Store MSIX App Execution Alias (ReparsePoint under Microsoft\WindowsApps) allowed in Find-HookHelper (FINDING-3) ---
$storeLocal = Join-Path $tmp 'store-local'
$storeApps = Join-Path $storeLocal 'Microsoft\WindowsApps'
$storeOrb = Join-Path $storeLocal 'Orbtile'
New-Item -ItemType Directory -Force -Path $storeApps, $storeOrb | Out-Null
$storeLog = Join-Path $tmp 'store-alias.log'
$storeRealCmd = Join-Path $tmp 'real-store-helper.cmd'
Set-Content -LiteralPath $storeRealCmd -Value "@echo off`r`necho %*>>`"$storeLog`"`r`nexit /b 0" -Encoding ascii
# Note: use .cmd target linked at Microsoft\WindowsApps\orbtile-hook.exe? No, cmd.exe only runs .cmd;
# test via hook-endpoint.json "helper" pointing to Microsoft\WindowsApps\orbtile-hook.cmd alias AND check status finds Microsoft\WindowsApps\orbtile-hook.exe reparse point!
$storeAliasExe = Join-Path $storeApps 'orbtile-hook.exe'
$null = cmd.exe /d /c "mklink `"$storeAliasExe`" `"$storeRealCmd`"" 2>&1
$res11a = Invoke-Connect @('claude', 'status') @{
    CLAUDE_CONFIG_DIR = $baseCfg; LOCALAPPDATA = $storeLocal; ORBTILE_HOOK_ENDPOINT_FILE = $null; ORBTILE_HOOK_HELPER = $null; ORBTILE_STATE_DIR = $null
}
if ($res11a.code -eq 0 -and $res11a.out -match 'Windows helper: found \(.*Microsoft\\WindowsApps\\orbtile-hook\.exe\)') { Ok }
else { Bad "Store WindowsApps alias not recognized in status: $($res11a.out)" }

# Endpoint "helper" path under Microsoft\WindowsApps as ReparsePoint is allowed & invoked on fallback
$storeAliasCmd = Join-Path $storeApps 'orbtile-hook-alias.cmd'
$null = cmd.exe /d /c "mklink `"$storeAliasCmd`" `"$storeRealCmd`"" 2>&1
$storeEp = Join-Path $storeOrb 'hook-endpoint.json'
Set-Content -LiteralPath $storeEp -Value (@{ Pipe = 'orbtile-hooks-unreachable-test'; Secret = $secret; helper = $storeAliasCmd } | ConvertTo-Json -Compress) -Encoding ascii
$res11b = Invoke-Connect @('claude', 'PreToolUse') @{
    CLAUDE_CONFIG_DIR = $baseCfg; LOCALAPPDATA = $storeLocal; ORBTILE_HOOK_ENDPOINT_FILE = $null; ORBTILE_HOOK_HELPER = $null; ORBTILE_STATE_DIR = $null; ORBTILE_CONNECT_TIMEOUT = '0.2'
} '{"session_id":"store-ep-helper"}'
if ($res11b.code -eq 0 -and (Test-Path -LiteralPath $storeLog) -and ((Get-Content -LiteralPath $storeLog -Raw) -match '--orbtile-agent claude --event PreToolUse')) { Ok }
else { Bad "endpoint helper alias under WindowsApps not invoked" }

# Symlink helper OUTSIDE Microsoft\WindowsApps must still be rejected
$badHelperLocal = Join-Path $tmp 'bad-helper-local'
New-Item -ItemType Directory -Force -Path (Join-Path $badHelperLocal 'Orbtile') | Out-Null
$badHelperLink = Join-Path $badHelperLocal 'Orbtile\Orbtile.HookHelper.exe'
$null = cmd.exe /d /c "mklink `"$badHelperLink`" `"$storeRealCmd`"" 2>&1
$res11c = Invoke-Connect @('claude', 'status') @{
    CLAUDE_CONFIG_DIR = $baseCfg; LOCALAPPDATA = $badHelperLocal; ORBTILE_HOOK_ENDPOINT_FILE = $null; ORBTILE_HOOK_HELPER = $null; ORBTILE_STATE_DIR = $null
}
if ($res11c.code -eq 0 -and $res11c.out -match 'Windows helper: not found') { Ok }
else { Bad "symlink helper outside WindowsApps was NOT rejected: $($res11c.out)" }

# --- 12. Enterprise & Sandbox false exemptions with extraKnownMarketplaces (FINDING-5) ---
foreach ($variant in @(
    @{ name = 'ent'; key = 'orbtile-enterprise@orbtile-enterprise'; dir = 'C:\Users\example\AppData\Local\Orbtile Enterprise\claude-plugin' },
    @{ name = 'sbx'; key = 'orbtile-sandbox@orbtile-sandbox'; dir = 'C:\Users\example\AppData\Local\Orbtile Sandbox\claude-plugin' }
)) {
    $vCfg = Join-Path $tmp ('dedup-' + $variant.name)
    New-Item -ItemType Directory -Force -Path $vCfg | Out-Null
    $vJson = @{
        enabledPlugins = @{ ($variant.key) = $false }
        extraKnownMarketplaces = @{ orbtile = @{ source = @{ source = 'directory'; path = $variant.dir } } }
    } | ConvertTo-Json -Depth 5 -Compress
    Set-Content -LiteralPath (Join-Path $vCfg 'settings.json') -Value $vJson -Encoding ascii
    $vPipe = 'orbtile-hooks-ps1test-' + [guid]::NewGuid().ToString('N').Substring(0, 12)
    $vOut = Join-Path $tmp ('received12-' + $variant.name + '.json')
    Set-Content -LiteralPath $ep1 -Value (@{ Pipe = $vPipe; Secret = $secret } | ConvertTo-Json -Compress) -Encoding ascii
    $vSrv = Start-MockPipeServer $vPipe $secret $vOut
    $vRes = Invoke-Connect @('claude', 'Stop') @{
        CLAUDE_CONFIG_DIR = $vCfg; LOCALAPPDATA = $baseLocal; ORBTILE_HOOK_ENDPOINT_FILE = $null; ORBTILE_HOOK_HELPER = $null; ORBTILE_STATE_DIR = $null; ORBTILE_FORCE_PLUGIN = $null
    } '{"session_id":"exempt-ok"}'
    Stop-MockPipeServer $vSrv
    if ($vRes.code -eq 0 -and (Test-Path -LiteralPath $vOut)) { Ok } else { Bad "dedup false exemption failed for $($variant.key)" }
}

# --- 13. Codex hooks.json invocation with spaces in PLUGIN_ROOT via cmd.exe (FINDING-2) ---
$spacedRoot = Join-Path $tmp 'plugin dir with spaces'
$spacedScripts = Join-Path $spacedRoot 'skills\orbtile-connect\scripts'
New-Item -ItemType Directory -Force -Path $spacedScripts | Out-Null
Copy-Item -LiteralPath (Join-Path $here 'codex\orbtile\skills\orbtile-connect\scripts\orbtile-connect.cmd') -Destination $spacedScripts
Copy-Item -LiteralPath (Join-Path $here 'codex\orbtile\skills\orbtile-connect\scripts\orbtile-connect.ps1') -Destination $spacedScripts
$codexHooks = Get-Content -LiteralPath (Join-Path $here 'codex\orbtile\hooks\hooks.json') -Raw | ConvertFrom-Json
$stopTemplate = [string]$codexHooks.hooks.Stop[0].hooks[0].command
$expandedCmd = $stopTemplate.Replace('${PLUGIN_ROOT}', $spacedRoot)
$pipe13 = 'orbtile-hooks-ps1test-' + [guid]::NewGuid().ToString('N').Substring(0, 12)
$out13 = Join-Path $tmp 'received13.json'
Set-Content -LiteralPath $ep1 -Value (@{ Pipe = $pipe13; Secret = $secret } | ConvertTo-Json -Compress) -Encoding ascii
$srv13 = Start-MockPipeServer $pipe13 $secret $out13
$psi13 = New-Object Diagnostics.ProcessStartInfo
$psi13.FileName = 'cmd.exe'
$psi13.Arguments = '/d /c ' + $expandedCmd
$psi13.UseShellExecute = $false
$psi13.RedirectStandardInput = $true
$psi13.RedirectStandardOutput = $true
$psi13.RedirectStandardError = $true
$psi13.CreateNoWindow = $true
$psi13.EnvironmentVariables['CODEX_HOME'] = $baseCfg
$psi13.EnvironmentVariables['LOCALAPPDATA'] = $baseLocal
$psi13.EnvironmentVariables.Remove('ORBTILE_HOOK_ENDPOINT_FILE')
$psi13.EnvironmentVariables.Remove('ORBTILE_HOOK_HELPER')
$psi13.EnvironmentVariables.Remove('ORBTILE_STATE_DIR')
$p13 = [Diagnostics.Process]::Start($psi13)
$b13 = [Text.Encoding]::UTF8.GetBytes('{"session_id":"win-cx-space"}')
$p13.StandardInput.BaseStream.Write($b13, 0, $b13.Length)
$p13.StandardInput.BaseStream.Flush()
$p13.StandardInput.Close()
$null = $p13.StandardOutput.ReadToEnd()
$err13 = $p13.StandardError.ReadToEnd()
$p13.WaitForExit(10000) | Out-Null
Stop-MockPipeServer $srv13
if ($p13.ExitCode -eq 0 -and (Test-Path -LiteralPath $out13)) {
    $rec13 = Get-Content -LiteralPath $out13 -Raw -Encoding utf8 | ConvertFrom-Json
    if ($rec13.session_id -eq 'win-cx-space' -and $rec13.orbtile_agent -eq 'codex' -and $rec13.hook_event_name -eq 'Stop') { Ok }
    else { Bad "codex-spaces payload wrong: $($rec13 | ConvertTo-Json -Compress)" }
} else {
    Bad "codex-spaces cmd.exe failed (code=$($p13.ExitCode) cmd=$expandedCmd err=$err13)"
}

# --- 14. Plugin script copies match shared sources ---
foreach ($pair in @(
    @('shared\orbtile-connect.sh',  'claude\orbtile\scripts\orbtile-connect.sh'),
    @('shared\orbtile-connect.ps1', 'claude\orbtile\scripts\orbtile-connect.ps1'),
    @('shared\orbtile-connect.sh',  'codex\orbtile\skills\orbtile-connect\scripts\orbtile-connect.sh'),
    @('shared\orbtile-connect.ps1', 'codex\orbtile\skills\orbtile-connect\scripts\orbtile-connect.ps1'),
    @('shared\orbtile-connect.cmd', 'codex\orbtile\skills\orbtile-connect\scripts\orbtile-connect.cmd')
)) {
    $a = Join-Path $here $pair[0]
    $b = Join-Path $here $pair[1]
    if ((Get-FileHash $a).Hash -eq (Get-FileHash $b).Hash) { Ok } else { Bad "$($pair[1]) differs from $($pair[0])" }
}

Remove-Item -Recurse -Force $tmp
Write-Output "passed $($script:pass), failed $($script:fail)"
if ($script:fail -ne 0) { exit 1 }

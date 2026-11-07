param([string]$ResultPath)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$hashName = 'SUPPLIER_SETTLEMENT_ADMIN_HASH'
$statusRoot = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'Teryaq\SupplierSettlement'
if ($ResultPath) {
    $ResultPath = [IO.Path]::GetFullPath($ResultPath)
    if (-not $ResultPath.StartsWith($statusRoot + '\', [StringComparison]::OrdinalIgnoreCase) -or [IO.Path]::GetExtension($ResultPath) -ne '.json') {
        throw 'Invalid setup status path.'
    }
    [void][IO.Directory]::CreateDirectory($statusRoot)
}
$firstSecure = $null
$secondSecure = $null
$firstPointer = [IntPtr]::Zero
$secondPointer = [IntPtr]::Zero
$plain = $null
$confirmation = $null
$plainBytes = $null
$hash = $null
$child = $null
$failureCode = 'AUTHORIZATION_SETUP_INCOMPLETE'
try {
    $existing = [Environment]::GetEnvironmentVariable($hashName, 'User')
    if (-not [string]::IsNullOrWhiteSpace($existing)) {
        throw 'Financial authorization is already configured. It was not changed.'
    }
    Write-Host 'SUPPLIER CASH PAYMENTS - authorization setup only.' -ForegroundColor Cyan
    Write-Host 'Choose a NEW financial secret (12-200 characters). Do NOT use the Stock Check PIN.'
    Write-Host 'Input is hidden. No payment will be recorded and no service will restart.'
    $firstSecure = Read-Host 'New financial authorization secret' -AsSecureString
    $secondSecure = Read-Host 'Confirm the same financial secret' -AsSecureString
    $firstPointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($firstSecure)
    $secondPointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secondSecure)
    $plain = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($firstPointer)
    $confirmation = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($secondPointer)
    $failureCode = 'AUTHORIZATION_CONFIRMATION_MISMATCH'
    if (-not [string]::Equals($plain, $confirmation, [StringComparison]::Ordinal)) { throw 'The entries do not match. Nothing was saved.' }
    $failureCode = 'AUTHORIZATION_LENGTH_OR_FORMAT_INVALID'
    if ($plain.Length -lt 12 -or $plain.Length -gt 200 -or $plain.Contains("`r") -or $plain.Contains("`n")) { throw 'Use 12-200 characters on one line. Nothing was saved.' }
    $failureCode = 'AUTHORIZATION_HASHING_FAILED'
    $info = New-Object Diagnostics.ProcessStartInfo
    $info.FileName = (Get-Command node -ErrorAction Stop).Source
    $helper = Join-Path $root 'scripts\hash-supplier-settlement-secret.js'
    $info.Arguments = '"' + $helper + '" --stdin'
    $info.WorkingDirectory = $root
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.RedirectStandardInput = $true
    $info.RedirectStandardOutput = $true
    $info.RedirectStandardError = $true
    $child = New-Object Diagnostics.Process
    $child.StartInfo = $info
    [void]$child.Start()
    $plainBytes = [Text.Encoding]::UTF8.GetBytes($plain)
    $child.StandardInput.BaseStream.Write($plainBytes, 0, $plainBytes.Length)
    $child.StandardInput.BaseStream.Flush()
    $child.StandardInput.Close()
    [Array]::Clear($plainBytes, 0, $plainBytes.Length)
    $plainBytes = $null
    $plain = $null
    $confirmation = $null
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($firstPointer)
    $firstPointer = [IntPtr]::Zero
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($secondPointer)
    $secondPointer = [IntPtr]::Zero
    $firstSecure.Dispose(); $firstSecure = $null
    $secondSecure.Dispose(); $secondSecure = $null
    $hash = $child.StandardOutput.ReadToEnd().Trim()
    $discardedError = $child.StandardError.ReadToEnd()
    $child.WaitForExit()
    if ($child.ExitCode -ne 0 -or $hash -notmatch '^scrypt:[a-f0-9]{32}:[a-f0-9]{64}$') { throw 'Hashing failed. Nothing was saved.' }
    $failureCode = 'AUTHORIZATION_PERSISTENCE_FAILED'
    [Environment]::SetEnvironmentVariable($hashName, $hash, 'User')
    $hash = $null
    if ($ResultPath) {
        @{ ready = $true; hashPresent = $true; plaintextStored = $false; completedUtc = [DateTime]::UtcNow.ToString('o') } |
            ConvertTo-Json | Set-Content -LiteralPath $ResultPath -Encoding UTF8
    }
    Write-Host 'Authorization hash saved to Windows User Environment. Plaintext was not saved.' -ForegroundColor Green
    Write-Host 'Production payments are NOT enabled yet. Return to the chat and say: done.'
} catch {
    if ($ResultPath) {
        @{ ready = $false; code = $failureCode; completedUtc = [DateTime]::UtcNow.ToString('o') } |
            ConvertTo-Json | Set-Content -LiteralPath $ResultPath -Encoding UTF8
    }
    Write-Host $_.Exception.Message -ForegroundColor Red
} finally {
    $plain = $null; $confirmation = $null; $hash = $null; $existing = $null
    if ($plainBytes) { [Array]::Clear($plainBytes, 0, $plainBytes.Length) }
    if ($firstPointer -ne [IntPtr]::Zero) { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($firstPointer) }
    if ($secondPointer -ne [IntPtr]::Zero) { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($secondPointer) }
    if ($firstSecure) { $firstSecure.Dispose() }
    if ($secondSecure) { $secondSecure.Dispose() }
    if ($child) { $child.Dispose() }
}
[void](Read-Host 'Press Enter to close this setup window')

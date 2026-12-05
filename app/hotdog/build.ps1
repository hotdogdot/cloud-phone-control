param(
    [string]$Sdk = $env:ANDROID_HOME,
    [string]$Jdk = $env:JAVA_HOME
)
$ErrorActionPreference = "Stop"
if (-not $Sdk) { $Sdk = "D:\Android\Sdk" }
if (-not $Jdk) { $Jdk = Join-Path $env:LOCALAPPDATA "Temp\opencode\jdk17\jdk-17.0.21.1+2" }
$env:JAVA_HOME = $Jdk
$env:Path = "$(Join-Path $Jdk 'bin');$env:Path"
$tools = Join-Path $Sdk "build-tools\35.0.0"
$android = Join-Path $Sdk "platforms\android-36\android.jar"
$output = Join-Path $PSScriptRoot "build"
$work = Join-Path $output ("work-" + [Guid]::NewGuid().ToString("N"))
$classes = Join-Path $work "classes"
$unsigned = Join-Path $work "base.apk"
$aligned = Join-Path $work "aligned.apk"
$signed = Join-Path $work "signed.apk"
$keystore = Join-Path $output "debug.keystore"
$apk = Join-Path $output "hotdog.apk"

function Invoke-BuildStep($Program, $ArgumentList) {
    & $Program @ArgumentList
    if ($LASTEXITCODE -ne 0) { throw "$Program exited with $LASTEXITCODE" }
}

New-Item -ItemType Directory -Path $classes -Force | Out-Null
try {
    $sources = @(Get-ChildItem (Join-Path $PSScriptRoot "src") -Recurse -Filter "*.java" |
        Select-Object -ExpandProperty FullName)
    Invoke-BuildStep (Join-Path $Jdk "bin\javac.exe") (@(
        "-encoding", "UTF-8", "-source", "8", "-target", "8", "-classpath", $android, "-d", $classes
    ) + $sources)

    $bytecode = @(Get-ChildItem $classes -Recurse -Filter "*.class" | Select-Object -ExpandProperty FullName)
    Invoke-BuildStep (Join-Path $tools "d8.bat") (@("--min-api", "28", "--lib", $android, "--output", $work) + $bytecode)
    Invoke-BuildStep (Join-Path $tools "aapt.exe") @(
        "package", "-f", "-M", (Join-Path $PSScriptRoot "AndroidManifest.xml"),
        "-S", (Join-Path $PSScriptRoot "res"), "-A", (Join-Path $PSScriptRoot "assets"),
        "-I", $android, "-F", $unsigned
    )
    Push-Location $work
    try { Invoke-BuildStep (Join-Path $tools "aapt.exe") @("add", $unsigned, "classes.dex") }
    finally { Pop-Location }
    Invoke-BuildStep (Join-Path $tools "zipalign.exe") @("-f", "4", $unsigned, $aligned)

    if (-not (Test-Path -LiteralPath $keystore)) {
        Invoke-BuildStep (Join-Path $Jdk "bin\keytool.exe") @(
            "-genkeypair", "-keystore", $keystore, "-storepass", "android", "-keypass", "android",
            "-alias", "androiddebugkey", "-keyalg", "RSA", "-keysize", "2048",
            "-validity", "3650", "-dname", "CN=Android Debug,O=Android,C=US"
        )
    }
    Invoke-BuildStep (Join-Path $tools "apksigner.bat") @(
        "sign", "--ks", $keystore, "--ks-pass", "pass:android", "--key-pass", "pass:android",
        "--out", $signed, $aligned
    )
    Invoke-BuildStep (Join-Path $tools "apksigner.bat") @("verify", "--verbose", $signed)
    Copy-Item -LiteralPath $signed -Destination $apk -Force
    Write-Output "APK: $apk"
} finally {
    # Remove only this invocation's temporary build files.
    Remove-Item -LiteralPath $work -Recurse -Force
}

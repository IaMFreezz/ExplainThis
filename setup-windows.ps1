[CmdletBinding()]
param(
    [ValidatePattern('^[a-p]{32}$')]
    [string]$ExtensionId,
    [ValidateSet('Chrome', 'Edge')]
    [string]$Browser = 'Chrome'
)

$ErrorActionPreference = 'Stop'
if (-not $ExtensionId) {
    $ExtensionId = (Read-Host 'Введіть ID ExplainThis зі сторінки розширень браузера').Trim()
    if ($ExtensionId -cnotmatch '^[a-p]{32}$') { throw 'Потрібен ID розширення з 32 малих літер.' }
}

$nodePath = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
if ((& $nodePath -p 'Number(process.versions.node.split(".")[0])') -lt 22) {
    throw 'Для ExplainThis потрібен Node.js 22 або новіший.'
}

$compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework\v4.0.30319\csc.exe'
if (-not (Test-Path -LiteralPath $compiler)) { throw 'Не знайдено компілятор .NET Framework.' }

$hostName = 'com.explainthis.launcher'
$installation = Join-Path $env:LOCALAPPDATA "ExplainThis\NativeHost\$Browser"
$null = New-Item -ItemType Directory -Force -Path $installation
$executable = Join-Path $installation 'ExplainThisHost.exe'
$source = Join-Path $PSScriptRoot 'launcher\NativeHost.cs'
& $compiler /nologo /target:exe /r:System.Web.Extensions.dll /r:System.Security.dll "/out:$executable" $source
if ($LASTEXITCODE -ne 0) { throw 'Не вдалося зібрати помічник. Якщо він уже запущений, закрийте браузер і повторіть.' }

$origin = "chrome-extension://$ExtensionId"
$utf8 = New-Object System.Text.UTF8Encoding($false)
$configFile = Join-Path $installation 'host-config.json'
$manifestFile = Join-Path $installation 'native-host.json'
$config = @{ origin = $origin; projectDirectory = $PSScriptRoot; nodePath = $nodePath }
$manifest = @{
    name = $hostName
    description = 'ExplainThis local server launcher'
    path = $executable
    type = 'stdio'
    allowed_origins = @("$origin/")
}
[IO.File]::WriteAllText($configFile, ($config | ConvertTo-Json), $utf8)
[IO.File]::WriteAllText($manifestFile, ($manifest | ConvertTo-Json), $utf8)

$registry = if ($Browser -eq 'Chrome') { 'Software\Google\Chrome\NativeMessagingHosts\' }
else { 'Software\Microsoft\Edge\NativeMessagingHosts\' }
$registration = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey($registry + $hostName)
try { $registration.SetValue('', $manifestFile, [Microsoft.Win32.RegistryValueKind]::String) }
finally { $registration.Dispose() }

Write-Host 'Помічник ExplainThis встановлено. Відкрийте налаштування розширення у браузері.'

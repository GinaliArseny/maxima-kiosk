# Проверка установщика на настоящей Windows (GitHub Actions, windows-latest).
# 1) старая версия, программа закрыта → новая поверх должна встать;
# 2) переустановка поверх запущенной программы — установщик сам её закрывает;
# 3) запуск: окно живо, снимок экрана, Ctrl+Alt+Shift+Q закрывает программу.
param(
  [Parameter(Mandatory)] [string] $OldInstaller,
  [Parameter(Mandatory)] [string] $NewInstaller,
  [Parameter(Mandatory)] [string] $NewVersion,
  [string] $IntermediateInstaller,
  [string] $OldVersion = '0.2.2',
  [string] $ShotsDir = "$PWD\shots"
)
$ErrorActionPreference = 'Stop'
$exe = 'C:\Program Files\MaximaKiosk\MaximaKiosk.exe'
$shortcutName = 'Киоск «Максима».lnk'
$desktopLink = Join-Path ([Environment]::GetFolderPath('CommonDesktopDirectory')) $shortcutName
$menuLink = Join-Path ([Environment]::GetFolderPath('CommonPrograms')) $shortcutName
function Assert-Shortcuts {
  $shell = New-Object -ComObject WScript.Shell
  foreach ($path in @($desktopLink, $menuLink)) {
    if (-not (Test-Path -LiteralPath $path)) { throw "Нет ярлыка: $path" }
    $artifactName = if ($path -eq $desktopLink) { 'desktop-shortcut.lnk' } else { 'startmenu-shortcut.lnk' }
    Copy-Item -LiteralPath $path -Destination (Join-Path $ShotsDir $artifactName) -Force
    Write-Host ("Shortcut size={0}; executable exists={1}" -f (Get-Item -LiteralPath $path).Length, (Test-Path -LiteralPath $exe))
    # WScript.Shell uses the legacy code page for the link filename.
    # Read an identical ASCII-named copy; launch the original Unicode path below.
    $link = $shell.CreateShortcut((Join-Path $ShotsDir $artifactName))
    Write-Host ("Shortcut target=[{0}] arguments=[{1}] icon=[{2}] expected=[{3}]" -f $link.TargetPath, $link.Arguments, $link.IconLocation, $exe)
    if ($link.TargetPath -ne $exe -or [string]$link.Arguments -ne '') { throw "Неверная цель или аргументы ярлыка: $path" }
    if (-not (Test-Path -LiteralPath $link.TargetPath)) { throw "Ярлык ведёт в отсутствующий EXE: $path" }
    if ($link.IconLocation -notlike "$exe,*") { throw "Неверная иконка ярлыка: $path" }
    Write-Host "  ярлык проверен: $path -> $($link.TargetPath)"
  }
}

New-Item -ItemType Directory -Force $ShotsDir | Out-Null

function Installed-Version {
  $keys = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*', 'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*'
  (Get-ItemProperty $keys -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -like 'MaximaKiosk*' } | Select-Object -First 1).DisplayVersion
}
function Kiosk-Running { [bool](Get-Process MaximaKiosk -ErrorAction SilentlyContinue) }
function Shot([string] $name) {
  Add-Type -AssemblyName System.Windows.Forms, System.Drawing
  $b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
  $bmp = New-Object System.Drawing.Bitmap $b.Width, $b.Height
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.CopyFromScreen($b.Location, [System.Drawing.Point]::Empty, $b.Size)
  $bmp.Save("$ShotsDir\$name.png")
  $g.Dispose(); $bmp.Dispose()
}
function Install([string] $installer) {
  $p = Start-Process $installer -ArgumentList '/S' -PassThru -Wait
  Write-Host "установщик $(Split-Path $installer -Leaf): код $($p.ExitCode)"
  if ($p.ExitCode -ne 0) { throw "Установщик завершился с ошибкой $($p.ExitCode)" }
}

Write-Host '── 1. Старая версия, программа закрыта → новая поверх'
if ($env:GITHUB_ACTIONS -ne 'true') { throw 'Только одноразовый runner CI' }
Write-Host '── 0. Чистая установка: общие ярлыки рабочего стола и меню Пуск'
Install $NewInstaller
Assert-Shortcuts
if (Kiosk-Running) { throw 'Установщик не должен сам запускать киоск' }
$uninstaller = 'C:\Program Files\MaximaKiosk\Uninstall MaximaKiosk.exe'
$p = Start-Process $uninstaller -ArgumentList '/S','/allusers' -PassThru -Wait
if ($p.ExitCode -ne 0) { throw 'Тестовая деинсталляция не завершилась успешно' }
# NSIS продолжает удаление из временной копии. Ожидаем завершения, а не фиксированную задержку.
$deadline = (Get-Date).AddSeconds(45)
while (((Test-Path $uninstaller) -or (Installed-Version)) -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 500 }
if ((Test-Path $uninstaller) -or (Installed-Version)) { throw 'Тестовая деинсталляция не завершилась за 45 секунд' }
Install $OldInstaller
if ((Installed-Version) -ne $OldVersion) { throw "Не установилась настоящая версия $OldVersion" }
# Состояние пользователя: у старой версии нет ни одного ярлыка.
foreach ($path in @($desktopLink, $menuLink)) { Remove-Item -LiteralPath $path -Force -ErrorAction SilentlyContinue }
node ./ci/seed-config.cjs
if ($LASTEXITCODE -ne 0) { throw 'Не удалось подготовить настройки' }
$config = "$env:ProgramData\MaximaKiosk\config.json"
$original = Get-Content $config -Raw | ConvertFrom-Json
function Assert-Identity {
  $now = Get-Content $config -Raw | ConvertFrom-Json
  if ($now.pinHash -ne $original.pinHash -or $now.kioskUrl -ne $original.kioskUrl -or ($now.jellyfin | ConvertTo-Json -Compress) -ne ($original.jellyfin | ConvertTo-Json -Compress)) { throw 'Изменились PIN, адрес стенда или авторизация Jellyfin' }
}
Write-Host "  стоит: $(Installed-Version)"
if ($IntermediateInstaller) {
  Install $IntermediateInstaller
  if ((Installed-Version) -ne '0.1.5') { throw 'Не установилась 0.1.5 поверх 0.1.3' }
  Assert-Identity
}
Install $NewInstaller
$v = Installed-Version
Write-Host "  стоит: $v"
if ($v -ne $NewVersion) { throw "обновление при закрытой программе не встало: стоит $v, ждали $NewVersion" }
Assert-Shortcuts

Write-Host '── 2. Переустановка поверх ЗАПУЩЕННОЙ программы'
Start-Process $exe
Start-Sleep 15
if (-not (Kiosk-Running)) { throw 'программа не запустилась' }
Shot '1-running-before-reinstall'
# Переустановка должна восстановить потерянные ярлыки и у текущей версии.
foreach ($path in @($desktopLink, $menuLink)) { Remove-Item -LiteralPath $path -Force }
Install $NewInstaller
Assert-Shortcuts
if ((Installed-Version) -ne $NewVersion) { throw 'переустановка поверх запущенной не встала' }
if (Kiosk-Running) { throw 'после переустановки осталась работать старая копия' }

Write-Host '── 3. Запуск через ярлык рабочего стола и аварийная комбинация'
Start-Process -FilePath $desktopLink
Start-Sleep 20
if (-not (Kiosk-Running)) { throw 'программа не запустилась после обновления' }
Shot '2-running'
Add-Type -AssemblyName System.Windows.Forms
[System.Windows.Forms.SendKeys]::SendWait('^%+q')
Start-Sleep 5
Shot '3-after-emergency'
if (Kiosk-Running) { throw 'Ctrl+Alt+Shift+Q не закрыл программу' }
Assert-Identity
$updated = Get-Content $config -Raw | ConvertFrom-Json
if (($updated.screensaver | ConvertTo-Json -Depth 5 -Compress) -ne ($original.screensaver | ConvertTo-Json -Depth 5 -Compress)) { throw 'Local playlist changed during upgrade' }
node ./ci/screensaver-smoke.cjs
if ($LASTEXITCODE -ne 0) { throw 'Проверка диагностики заставки не прошла' }
Assert-Identity
Write-Host "✓ Обновление с $OldVersion, ярлыки, запуск с рабочего стола, сохранение настроек, выход и проверка заставки прошли"

@echo off
setlocal
cd /d "%~dp0"
if errorlevel 1 (
  echo Unable to open the application directory.
  pause
  exit /b 1
)
if /i "%~1"=="--dev" goto developer
rem Only launch packaged builds that match package.json.
set "buildDir="
for /f "delims=" %%D in ('powershell.exe -NoProfile -NonInteractive -Command "$v=(Get-Content -LiteralPath package.json -Raw -Encoding UTF8 | ConvertFrom-Json).version; if ($v -match '^\d+\.\d+\.\d+$') { foreach ($dir in @(('release\v'+$v+'\win-unpacked'), 'release\win-unpacked')) { $exe=Get-Item -LiteralPath ($dir+'\Hextech Agent.exe') -ErrorAction SilentlyContinue; if ($exe -and $exe.VersionInfo.ProductVersion -in @($v, ($v+'.0'))) { $dir; break } } }"') do set "buildDir=%%D"
if not defined buildDir goto source
if /i "%~1"=="--print-target" (
  echo "%~dp0%buildDir%\Hextech Agent.exe"
  exit /b 0
)
start "Hextech Agent" /D "%~dp0%buildDir%" "%~dp0%buildDir%\Hextech Agent.exe"
if errorlevel 1 (
  echo Unable to start the packaged application.
  pause
  exit /b 1
)
exit /b 0

:source
if /i "%~1"=="--print-target" (
  echo source
  exit /b 0
)
if not exist "%~dp0node_modules\electron\dist\electron.exe" (
  echo Dependencies are missing. Run npm ci in this folder first.
  pause
  exit /b 1
)
call npm run build
if errorlevel 1 (
  echo The build failed. See the error above.
  pause
  exit /b 1
)
start "Hextech Agent" /D "%~dp0." "%~dp0node_modules\electron\dist\electron.exe" "%~dp0."
if errorlevel 1 (
  echo Unable to start Electron.
  pause
  exit /b 1
)
exit /b 0

:developer
echo Starting Hextech from local source with console diagnostics...
call npm run build
if errorlevel 1 exit /b 1
call npm start
exit /b %errorlevel%

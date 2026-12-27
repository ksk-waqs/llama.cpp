@echo off
setlocal EnableExtensions DisableDelayedExpansion
pushd "%~dp0..\.." || exit /b 1
if not "%~2"=="" goto usage
where.exe node.exe >nul 2>&1 || goto missing_node
node.exe -e "const [major,minor]=process.versions.node.split('.').map(Number); process.exit(major>22 || (major===22 && minor>=19) ? 0 : 1)" || goto missing_node
if /i "%~1"=="stop" (
    node.exe tools\glimmer-5070ti\run.mjs stop
    if errorlevel 1 goto fail
    goto done
)
if /i "%~1"=="standard" (
    node.exe tools\glimmer-5070ti\run.mjs edition standard
    if errorlevel 1 goto fail
    goto done
)
if /i "%~1"=="uncensored" (
    node.exe tools\glimmer-5070ti\run.mjs edition uncensored
    if errorlevel 1 goto fail
    goto done
)
if /i "%~1"=="edition" (
    node.exe tools\glimmer-5070ti\run.mjs edition
    if errorlevel 1 goto fail
    goto done
)
if /i "%~1"=="verify" (
    node.exe tools\glimmer-5070ti\run.mjs verify
    if errorlevel 1 goto fail
    goto done
)
if not "%~1"=="" if /i not "%~1"=="tune" (
    node.exe --input-type=module -e "import {anyProfile} from './tools/glimmer-5070ti/profiles.mjs'; anyProfile(process.argv[1])" -- "%~1" || goto usage
)
node.exe --input-type=module -e "import {findPi} from './tools/glimmer-5070ti/pi-test.mjs'; findPi()" || goto missing_pi
if /i not "%~1"=="qwen4" if not exist "build-glimmer\bin\llama-server.exe" (
    call "tools\glimmer-5070ti\build.cmd"
    if errorlevel 1 goto fail
)
node.exe tools\glimmer-5070ti\pi.mjs "%~1" || goto fail
if /i "%~1"=="tune" (
    node.exe tools\glimmer-5070ti\run.mjs tune
    if errorlevel 1 goto fail
    goto done
)
if not "%~1"=="" (
    node.exe tools\glimmer-5070ti\run.mjs serve "%~1"
    if errorlevel 1 goto fail
    goto done
)
node.exe tools\glimmer-5070ti\run.mjs serve
if errorlevel 1 goto fail

:done
popd
exit /b 0

:usage
echo Usage: start.cmd [stop ^| verify ^| tune ^| standard ^| uncensored ^| edition ^| profile] 1>&2
goto fail

:missing_node
echo Install Node.js 22.19 or later. Restart the terminal.
goto fail

:missing_pi
echo Run: npm.cmd install --global --ignore-scripts @earendil-works/pi-coding-agent@1.10.0

:fail
popd
exit /b 1

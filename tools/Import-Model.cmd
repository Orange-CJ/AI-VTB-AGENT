@echo off
setlocal
set "ELECTRON_RUN_AS_NODE=1"
pushd "%~dp0data" || exit /b 1
"%~dp0CueTori.exe" "%~dp0resources\app\tools\prepare-assets.mjs" %*
set "rc=%errorlevel%"
popd
exit /b %rc%

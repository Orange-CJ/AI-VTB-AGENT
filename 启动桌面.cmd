@echo off
setlocal DisableDelayedExpansion
chcp 65001 >nul
cd /d "%~dp0"

set "NODE_BIN=node"
if defined NODE_EXE set "NODE_BIN=%NODE_EXE:"=%"
if defined NODE_EXE for %%I in ("%NODE_BIN%") do set "PATH=%%~dpI;%PATH%"
"%NODE_BIN%" --version >nul 2>&1
if errorlevel 1 (
  echo [ERROR] 无法运行 Node.js。需要 Node.js 22.12+ 或 24.x，请核对 PATH 和 NODE_EXE。
  pause
  exit /b 1
)

rem 2026-11-25: TTS is CosyVoice3-only. Fail fast on removed Vox/DSP configuration.
rem The kernel still performs the authoritative validation; this is only an early, readable error.
"%NODE_BIN%" --input-type=module -e "import { parseDesktopArgs } from './desktop/cli.mjs';import { readConfigSource } from './server/config-source.mjs';try{const {noKernel,configPath}=parseDesktopArgs(process.argv.slice(1));if(!noKernel){const c=await readConfigSource(configPath);if(c.ttsEngine!==undefined&&c.ttsEngine!=='cosy')throw new Error('TTS 已收口为 CosyVoice3；请删除 ttsEngine='+c.ttsEngine+'，请参考 config.example.json。');if(c.ttsDspEnabled===true)throw new Error('Vox DSP 入口已移除；请删除 ttsDspEnabled=true。')}}catch(e){console.error('[ERROR] '+e.message);process.exit(20)}" -- %*
if errorlevel 1 (
  pause
  exit /b 1
)

rem The npm Electron shim may download a missing binary. Launch only a local executable.
set "ELECTRON_BIN=node_modules\electron\dist\electron.exe"
if defined ELECTRON_OVERRIDE_DIST_PATH set "ELECTRON_BIN=%ELECTRON_OVERRIDE_DIST_PATH:"=%\electron.exe"
if not exist "%ELECTRON_BIN%" (
  echo [ERROR] 缺少 Electron 桌面程序 "%ELECTRON_BIN%"。请按 docs/USAGE.zh-CN.md 的「环境准备」安装 Electron。
  pause
  exit /b 1
)

set "NEED_BUILD=0"
if not exist "web\dist\index.html" (
  set "NEED_BUILD=1"
  echo [INFO] web\dist missing, running npm run build...
  goto :check_build_done
)

"%NODE_BIN%" -e "const fs=require('fs'),p=require('path');const dist=fs.statSync('web/dist/index.html').mtimeMs;const walk=d=>{if(!fs.existsSync(d))return false;for(const e of fs.readdirSync(d,{withFileTypes:true})){const f=p.join(d,e.name);if(e.isDirectory()){if(walk(f))return true}else if(fs.statSync(f,{throwIfNoEntry:false})?.mtimeMs>dist)return true}return false};const stale=['web/index.html','web/package.json','web/vite.config.ts'].some(f=>fs.existsSync(f)&&fs.statSync(f).mtimeMs>dist)||walk('web/src')||walk('web/public')||walk('contracts');process.exit(stale?10:0)"
if errorlevel 10 if not errorlevel 11 (
  set "NEED_BUILD=1"
  echo [INFO] web source or assets changed, running npm run build...
  goto :check_build_done
)
if errorlevel 1 (
  echo [ERROR] Failed to check web build status. Ensure Node.js is available or set NODE_EXE.
  pause
  exit /b 1
)

:check_build_done
if "%NEED_BUILD%"=="1" (
  call npm run build
  if errorlevel 1 (
    pause
    exit /b 1
  )
)

"%ELECTRON_BIN%" desktop/main.mjs %*
set "DESKTOP_EXIT=%ERRORLEVEL%"
if not "%DESKTOP_EXIT%"=="0" pause
exit /b %DESKTOP_EXIT%

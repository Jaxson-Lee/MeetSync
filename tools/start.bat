@echo off
setlocal
chcp 65001 >nul
pushd "%~dp0" || exit /b 1
if not exist "%~dp0.env" (
  copy /Y "%~dp0.env.example" "%~dp0.env" >nul || exit /b 1
  echo 已创建 tools\.env，请按需填写配置并重启。
)
set "MEETSYNC_OPEN_BROWSER=1"
call pnpm.cmd start
set "result=%errorlevel%"
if errorlevel 1 pause
popd
exit /b %result%

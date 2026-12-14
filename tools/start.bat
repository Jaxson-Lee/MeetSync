@echo off
setlocal
chcp 65001 >nul
if not exist "%~dp0.env" (
  copy /Y "%~dp0.env.example" "%~dp0.env" >nul || exit /b 1
  echo 已创建 tools\.env，请按需填写配置并重启。
)
start "" /b cmd.exe /d /c "timeout /t 3 /nobreak >nul & start http://127.0.0.1:3456"
call pnpm --dir "%~dp0" start
if errorlevel 1 pause

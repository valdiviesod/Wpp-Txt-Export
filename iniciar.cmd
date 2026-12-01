@echo off
rem Arranca el exportador con el Node portatil incluido (o con el instalado en Windows).
cd /d "%~dp0"
if exist "%~dp0runtime\node\node.exe" set "PATH=%~dp0runtime\node;%PATH%"
call npm start -- %*
pause

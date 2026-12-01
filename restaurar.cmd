@echo off
rem Restaura un backup ZIP: analiza por defecto, envia solo con --aplicar --confirmar-envios.
cd /d "%~dp0"
if exist "%~dp0runtime\node\node.exe" set "PATH=%~dp0runtime\node;%PATH%"
call npm run restaurar -- %*
pause

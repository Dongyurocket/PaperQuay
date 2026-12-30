@echo off
setlocal DisableDelayedExpansion

set "PQ_DIR=%~dp0"
set "PQ_EXE=%PQ_DIR%PaperQuay.exe"
set "PQ_CLI=%PQ_DIR%resources\paperquay-mcp\cli.cjs"

if exist "%PQ_EXE%" if exist "%PQ_CLI%" goto :run_electron

set "PQ_EXE=%PQ_DIR%..\..\PaperQuay.exe"
set "PQ_CLI=%PQ_DIR%cli.cjs"
if exist "%PQ_EXE%" if exist "%PQ_CLI%" goto :run_electron

set "PQ_DEV_CLI=%PQ_DIR%..\..\bin\paperquay-cli.cjs"
if exist "%PQ_DEV_CLI%" goto :run_node

>&2 echo PaperQuay CLI runtime not found relative to "%PQ_DIR%".
endlocal & exit /b 1

:run_electron
set "ELECTRON_RUN_AS_NODE=1"
"%PQ_EXE%" "%PQ_CLI%" %*
set "PQ_EXIT=%ERRORLEVEL%"
endlocal & exit /b %PQ_EXIT%

:run_node
node "%PQ_DEV_CLI%" %*
set "PQ_EXIT=%ERRORLEVEL%"
endlocal & exit /b %PQ_EXIT%

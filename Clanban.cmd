@echo off
cd /d "%~dp0"
if not exist node_modules call src\setup
node src/server.mjs --window || pause

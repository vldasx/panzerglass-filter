@echo off
title Panzerglass Filter - Modell herunterladen
echo Panzerglass Filter: Das Modell (ca. 300 MB) wird von Hugging Face geladen.
echo.
"%~dp0panzerglass-dienst.exe" --no-warnings "%~dp0main.mjs" --download-model
echo.
pause

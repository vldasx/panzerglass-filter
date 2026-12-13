@echo off
title PanzerGlas Filter - Modell herunterladen
echo PanzerGlas Filter: Das Modell (ca. 300 MB) wird von Hugging Face geladen.
echo.
"%~dp0panzerglas-dienst.exe" --no-warnings "%~dp0main.mjs" --download-model
echo.
pause

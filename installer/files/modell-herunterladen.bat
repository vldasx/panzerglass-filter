@echo off
title PanzerglassFilter - Modell herunterladen
echo PanzerglassFilter: Das Modell (ca. 300 MB) wird von Hugging Face geladen.
echo.
"%~dp0panzerglass-dienst.exe" --no-warnings "%~dp0main.mjs" --download-model
echo.
pause

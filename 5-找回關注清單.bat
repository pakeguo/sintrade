@echo off
chcp 65001 >nul
title 找回關注清單
cd /d "%~dp0"
REM 在 Chrome／Edge 的儲存檔裡搜尋看盤 App 存過的自選清單（只讀取，不修改），結果存到桌面
echo 請先關閉 Chrome／Edge（儲存檔才讀得到最新內容），然後按任意鍵開始搜尋...
pause >nul
powershell -NoProfile -ExecutionPolicy Bypass -File "tools\find-watchlist.ps1"
echo.
pause

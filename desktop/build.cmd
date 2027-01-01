@echo off
cd /d "%~dp0"
"%WINDIR%\Microsoft.NET\Framework64\v4.0.30319\csc.exe" /nologo /target:winexe /optimize+ /win32icon:Lantern.ico /out:Lantern-Reader-Windows.exe /reference:System.Windows.Forms.dll Lantern.cs
exit /b %errorlevel%

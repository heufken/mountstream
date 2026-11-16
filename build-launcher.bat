@echo off
rem Archive · build-launcher.bat · added in M1
rem Compiles Archive.cs into Archive.exe with the C# compiler that ships with Windows.
setlocal
cd /d "%~dp0"

set "CSC=%WINDIR%\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
if not exist "%CSC%" set "CSC=%WINDIR%\Microsoft.NET\Framework\v4.0.30319\csc.exe"
if not exist "%CSC%" goto nocsc

rem Optional: drop an archive.ico next to this file to give the exe an icon.
set "ICON="
if exist "archive.ico" set "ICON=/win32icon:archive.ico"

echo Compiling Archive.cs ...
"%CSC%" /nologo /target:winexe /optimize+ /out:Archive.exe %ICON% /r:System.Windows.Forms.dll /r:System.Web.Extensions.dll Archive.cs
if errorlevel 1 goto failed

echo.
echo Built: %~dp0Archive.exe
echo Tip: right-click Archive.exe, Send to, Desktop (create shortcut), or pin it to the taskbar.
pause
exit /b 0

:nocsc
echo Could not find csc.exe under %WINDIR%\Microsoft.NET\Framework64\v4.0.30319
echo The .NET Framework 4.x developer tools are normally part of Windows.
pause
exit /b 1

:failed
echo.
echo Build failed. If Archive.exe is currently running, close it and try again.
pause
exit /b 1
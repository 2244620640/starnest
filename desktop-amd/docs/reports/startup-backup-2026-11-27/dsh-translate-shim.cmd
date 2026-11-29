@echo off
rem DSH reasoning-translation shim: Google-translate protocol -> Microsoft Edge free endpoint.
rem Installed here (Startup folder) so it runs at every logon. No local model required.
rem Stop it with: taskkill /f /im pythonw.exe   (or end that pythonw in Task Manager)
start "" "%USERPROFILE%\AppData\Local\Programs\Python\Python311\pythonw.exe" "C:\DSH_prj\dsh-translate\bing_shim.py" --port 8765

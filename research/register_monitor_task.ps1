# 註冊「模擬交易盤中監看」：週一至週五 08:55 起每 5 分鐘一次，共 4 小時 45 分（到 13:40）。
# 只讀轉接站行情、寫 projectdocs\模擬回報\盤中監看，不下單。
#   powershell -ExecutionPolicy Bypass -File "G:\sintrade\research\register_monitor_task.ps1"
$ErrorActionPreference = 'Stop'
$py = Join-Path $PSScriptRoot '.venv\Scripts\pythonw.exe'
$script = Join-Path $PSScriptRoot 'monitor.py'
$action  = New-ScheduledTaskAction -Execute $py -Argument ('"{0}"' -f $script) -WorkingDirectory $PSScriptRoot
$trigger = New-ScheduledTaskTrigger -Weekly -DaysOfWeek Monday,Tuesday,Wednesday,Thursday,Friday -At '08:55'
$trigger.Repetition = (New-ScheduledTaskTrigger -Once -At '08:55' -RepetitionInterval (New-TimeSpan -Minutes 5) -RepetitionDuration (New-TimeSpan -Hours 4 -Minutes 45)).Repetition
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Minutes 3) -MultipleInstances IgnoreNew
Register-ScheduledTask -TaskName 'sim-monitor' -TaskPath '\sintrade\' -Action $action -Trigger $trigger -Settings $settings -User "$env:USERDOMAIN\$env:USERNAME" -RunLevel Limited -Force | Out-Null
Write-Output '已註冊 \sintrade\sim-monitor'

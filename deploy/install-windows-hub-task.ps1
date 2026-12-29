<#
.SYNOPSIS
    将 Equaxis Primary Hub 注册为当前 Windows 用户的登录自启后台任务（无需管理员权限，用于家用常开主机 / 迷你主机全天候运行 Reminder、WatcherPool 与双向 IM 网关）。
.EXAMPLE
    .\deploy\install-windows-hub-task.ps1 -Action install -Port 30142
    .\deploy\install-windows-hub-task.ps1 -Action uninstall
#>
param(
    [ValidateSet("install", "uninstall", "status")]
    [string]$Action = "install",
    [string]$TaskName = "EquaxisPrimaryHub",
    [int]$Port = 30142,
    [string]$NodePath = (Get-Command node -ErrorAction SilentlyContinue).Source
)

$ErrorActionPreference = "Stop"
$RepoRoot = Resolve-Path (Join-Path $PSScriptRoot "..")
$HubScript = Join-Path $RepoRoot "scripts\hub-daemon.mjs"

if ($Action -eq "status") {
    $existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if ($null -eq $existing) {
        Write-Output "Task '$TaskName' is not installed."
        exit 0
    }
    $existing | Format-Table TaskName, State -AutoSize
    exit 0
}

if ($Action -eq "uninstall") {
    $existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if ($null -ne $existing) {
        Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
        Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
        Write-Output "Uninstalled scheduled task '$TaskName'."
    } else {
        Write-Output "Task '$TaskName' does not exist."
    }
    exit 0
}

if (-not $NodePath -or -not (Test-Path $NodePath)) {
    throw "Node.js executable not found. Pass -NodePath explicitly."
}
if (-not (Test-Path $HubScript)) {
    throw "Hub script not found at $HubScript"
}

$Arguments = "`"$HubScript`" start --foreground --port $Port"
$TaskAction = New-ScheduledTaskAction -Execute $NodePath -Argument $Arguments -WorkingDirectory $RepoRoot.Path
$TaskTrigger = New-ScheduledTaskTrigger -AtLogOn
$TaskSettings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -ExecutionTimeLimit ([TimeSpan]::Zero) `
    -RestartCount 3 `
    -RestartInterval (New-TimeSpan -Minutes 1)

Register-ScheduledTask `
    -TaskName $TaskName `
    -Action $TaskAction `
    -Trigger $TaskTrigger `
    -Settings $TaskSettings `
    -Description "Equaxis Primary Hub Daemon (ReminderDispatcher + WatcherPool + Channel Gateway)" `
    -Force | Out-Null

Write-Output "Installed scheduled task '$TaskName' (port $Port, repo $($RepoRoot.Path))."

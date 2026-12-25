# Makes the Clanban shortcut, which starts the board without a console window.
$folder = Split-Path $PSScriptRoot
$link = (New-Object -ComObject WScript.Shell).CreateShortcut("$folder\Clanban.lnk")
$link.TargetPath = "$env:SystemRoot\System32\conhost.exe"
$link.Arguments = "--headless cmd.exe /c `"`"$folder\Clanban.cmd`" <nul`""
$link.WorkingDirectory = $folder
$link.IconLocation = "$folder\public\icon.ico"
$link.Description = 'Kanban board where every ticket is a Claude Code session'
$link.Save()

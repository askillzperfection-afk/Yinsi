# Collects what Windows recorded about a crash or freeze, to find out what happened.
# It only reads logs; it changes nothing. The report is saved on your Desktop as
# yinsi-app-crash-report.txt: read it before sending it, and remove anything you'd rather not share.
#
# Run:  powershell -ExecutionPolicy Bypass -File .\Yinsi-crash-report.ps1

$since = (Get-Date).AddDays(-1)
$out = Join-Path ([Environment]::GetFolderPath('Desktop')) 'yinsi-app-crash-report.txt'
$r = New-Object System.Collections.Generic.List[string]
function Add-Line($t) { $r.Add([string]$t) }
function Short($m) { $l = ($m -split "`r?`n")[0]; if ($l.Length -gt 220) { $l.Substring(0, 220) } else { $l } }

Add-Line "Yinsi crash report, $(Get-Date -Format 'yyyy-MM-dd HH:mm')"
$os = Get-CimInstance Win32_OperatingSystem
Add-Line "Windows: $($os.Caption) $($os.Version). Last start: $($os.LastBootUpTime). Memory: $([int]($os.TotalVisibleMemorySize/1MB)) GB"
Add-Line ''

Add-Line '== Shutdowns, restarts and crashes (last 24 h) =='
Add-Line '   41 = PC lost power or froze and was forced off; 6008 = unexpected shutdown; 1001 = blue screen (bug check); 1074 = normal restart'
Get-WinEvent -FilterHashtable @{ LogName = 'System'; Id = 41, 1001, 6008, 1074, 6005, 6006; StartTime = $since } -ErrorAction SilentlyContinue |
  ForEach-Object { Add-Line ("{0}  {1,5}  {2}  {3}" -f $_.TimeCreated, $_.Id, $_.ProviderName, (Short $_.Message)) }
Add-Line ''

Add-Line '== Hardware errors (WHEA) =='
Get-WinEvent -FilterHashtable @{ LogName = 'System'; ProviderName = 'Microsoft-Windows-WHEA-Logger'; StartTime = $since } -ErrorAction SilentlyContinue |
  ForEach-Object { Add-Line ("{0}  {1}  {2}" -f $_.TimeCreated, $_.Id, (Short $_.Message)) }
Add-Line ''

Add-Line '== System errors (last 24 h, newest first, up to 40) =='
Get-WinEvent -FilterHashtable @{ LogName = 'System'; Level = 1, 2; StartTime = $since } -ErrorAction SilentlyContinue | Select-Object -First 40 |
  ForEach-Object { Add-Line ("{0}  {1,5}  {2}  {3}" -f $_.TimeCreated, $_.Id, $_.ProviderName, (Short $_.Message)) }
Add-Line ''

Add-Line '== Program crashes and hangs (last 24 h) =='
Get-WinEvent -FilterHashtable @{ LogName = 'Application'; Id = 1000, 1002, 1026; StartTime = $since } -ErrorAction SilentlyContinue |
  ForEach-Object { Add-Line ("{0}  {1,5}  {2}" -f $_.TimeCreated, $_.Id, (Short $_.Message)) }
Add-Line ''

Add-Line '== Crash dump files =='
foreach ($d in @("$env:SystemRoot\Minidump", "$env:SystemRoot\MEMORY.DMP")) {
  Get-ChildItem $d -ErrorAction SilentlyContinue | ForEach-Object { Add-Line ("{0}  {1} KB  {2}" -f $_.LastWriteTime, [int]($_.Length / 1KB), $_.Name) }
}
Add-Line ''

Add-Line '== Yinsi copies running or installed =='
Get-Process -Name YinsiApp -ErrorAction SilentlyContinue | ForEach-Object { Add-Line ("running: {0} (pid {1}, {2} MB)" -f $_.Path, $_.Id, [int]($_.PrivateMemorySize64 / 1MB)) }
Get-ChildItem "$env:APPDATA\Yinsi App\yinsi" -ErrorAction SilentlyContinue | ForEach-Object { Add-Line ("data: {0}  {1}" -f $_.Name, $_.LastWriteTime) }
Add-Line ''

Add-Line '== Network adapters =='
Get-NetAdapter -ErrorAction SilentlyContinue | Where-Object Status -eq 'Up' | ForEach-Object {
  Add-Line ("{0}: {1}, driver {2} ({3})" -f $_.Name, $_.InterfaceDescription, $_.DriverVersion, $_.DriverDate)
}
Get-NetAdapterStatistics -ErrorAction SilentlyContinue | ForEach-Object {
  Add-Line ("{0}: received errors {1}, discarded {2}; sent errors {3}, discarded {4}" -f $_.Name, $_.ReceivedPacketErrors, $_.ReceivedDiscardedPackets, $_.OutboundPacketErrors, $_.OutboundDiscardedPackets)
}

$r | Set-Content -Path $out -Encoding UTF8
Write-Host "Saved: $out"

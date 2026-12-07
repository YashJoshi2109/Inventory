# Samples the VM once a second while the e2e suite runs: machine counters and
# the top CPU consumers, so a stall can be attributed to a process.
param([string]$Out = "$env:RUNNER_TEMP\sample")
New-Item -ItemType Directory -Force -Path $Out | Out-Null
$cs = Get-CimInstance Win32_ComputerSystem
"cpus=$([Environment]::ProcessorCount) logical=$($cs.NumberOfLogicalProcessors) memGB=$([math]::Round($cs.TotalPhysicalMemory/1GB,1))" | Out-File "$Out\machine.txt"
try { Get-MpComputerStatus | Select-Object AMServiceEnabled,AntivirusEnabled,RealTimeProtectionEnabled,OnAccessProtectionEnabled,BehaviorMonitorEnabled,IoavProtectionEnabled | Format-List | Out-File -Append "$Out\machine.txt" } catch { "no Get-MpComputerStatus: $_" | Out-File -Append "$Out\machine.txt" }
try { (Get-MpPreference).ExclusionPath | Out-File -Append "$Out\machine.txt" } catch {}
$prev = @{}
$n = [Environment]::ProcessorCount
while ($true) {
  $t = Get-Date
  $procs = Get-Process | Select-Object Id, ProcessName, CPU, WorkingSet64
  $rows = foreach ($p in $procs) {
    $c = if ($p.CPU) { $p.CPU } else { 0 }
    $d = if ($prev.ContainsKey($p.Id)) { $c - $prev[$p.Id] } else { 0 }
    $prev[$p.Id] = $c
    [pscustomobject]@{ n = $p.ProcessName; id = $p.Id; d = $d; ws = [math]::Round($p.WorkingSet64 / 1MB) }
  }
  $top = $rows | Sort-Object d -Descending | Select-Object -First 6 | ForEach-Object { "$($_.n)#$($_.id):$([math]::Round($_.d,2))s/$($_.ws)MB" }
  $os = Get-CimInstance Win32_OperatingSystem -Property FreePhysicalMemory
  $tot = ($rows | Measure-Object d -Sum).Sum
  "$($t.ToString('HH:mm:ss.fff')) busy=$([math]::Round($tot,2))/$n free=$([math]::Round($os.FreePhysicalMemory/1KB))MB top=$($top -join ' ')" | Out-File -Append "$Out\top.log"
  Start-Sleep -Milliseconds (1000 - [math]::Min(900, ((Get-Date) - $t).TotalMilliseconds))
}

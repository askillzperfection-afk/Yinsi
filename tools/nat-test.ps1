# Yinsi NAT test: can this connection do direct peer-to-peer "hole punching"?
#
# What it does (nothing is installed, no admin needed):
#   1. Opens ONE UDP socket and sends a tiny STUN "what's my address?" request to
#      three independent public STUN servers. They reply with the public IP:port
#      they saw. They learn your public IP, nothing else.
#   2. Compares the answers. Same IP:port everywhere = "easy" NAT (hole punching works).
#      A different port per server = "hard" NAT.
#   3. Traces the first few network hops to spot carrier-grade NAT (100.64.0.0/10).
#
# Usage:  powershell -ExecutionPolicy Bypass -File .\nat-test.ps1

$servers = @(
  @{ Name = 'Google';     Host = 'stun.l.google.com';    Port = 19302 },
  @{ Name = 'Cloudflare'; Host = 'stun.cloudflare.com';  Port = 3478  },
  @{ Name = 'Nextcloud';  Host = 'stun.nextcloud.com';   Port = 3478  }
)

function New-StunRequest {
  $tx = New-Object byte[] 12
  [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($tx)
  # Binding Request, length 0, magic cookie 0x2112A442, transaction id
  $hdr = [byte[]](0x00, 0x01, 0x00, 0x00, 0x21, 0x12, 0xA4, 0x42)
  return , ([byte[]]($hdr + $tx))
}

function Read-MappedAddress([byte[]]$r) {
  if ($r.Length -lt 20) { return $null }
  $i = 20
  $plain = $null
  while ($i + 4 -le $r.Length) {
    $type = ($r[$i] -shl 8) -bor $r[$i + 1]
    $len = ($r[$i + 2] -shl 8) -bor $r[$i + 3]
    $v = $i + 4
    if ($r[$v + 1] -eq 0x01) {
      # IPv4 only
      $port = ($r[$v + 2] -shl 8) -bor $r[$v + 3]
      $ip = $r[($v + 4)..($v + 7)]
      if ($type -eq 0x0020) {
        # XOR-MAPPED-ADDRESS
        $port = $port -bxor 0x2112
        $ip = @(($ip[0] -bxor 0x21), ($ip[1] -bxor 0x12), ($ip[2] -bxor 0xA4), ($ip[3] -bxor 0x42))
        return @{ IP = ($ip -join '.'); Port = $port }
      }
      if ($type -eq 0x0001) { $plain = @{ IP = ($ip -join '.'); Port = $port } }
    }
    $i = $v + $len + ((4 - ($len % 4)) % 4)
  }
  return $plain
}

$udp = New-Object System.Net.Sockets.UdpClient([System.Net.Sockets.AddressFamily]::InterNetwork)
$udp.Client.Bind((New-Object System.Net.IPEndPoint([System.Net.IPAddress]::Any, 0)))
$udp.Client.ReceiveTimeout = 2500
$localPort = ([System.Net.IPEndPoint]$udp.Client.LocalEndPoint).Port

$results = @()
foreach ($s in $servers) {
  $answer = $null
  try {
    $addr = [System.Net.Dns]::GetHostAddresses($s.Host) | Where-Object { $_.AddressFamily -eq 'InterNetwork' } | Select-Object -First 1
    if ($addr) {
      $req = New-StunRequest
      for ($try = 0; $try -lt 3 -and -not $answer; $try++) {
        [void]$udp.Send($req, $req.Length, (New-Object System.Net.IPEndPoint($addr, $s.Port)))
        try {
          $from = New-Object System.Net.IPEndPoint([System.Net.IPAddress]::Any, 0)
          $resp = $udp.Receive([ref]$from)
          if ($resp.Length -ge 20 -and [System.Linq.Enumerable]::SequenceEqual([byte[]]$resp[8..19], [byte[]]$req[8..19])) {
            $answer = Read-MappedAddress $resp
          }
        } catch {}
      }
    }
  } catch {}
  $results += [pscustomobject]@{
    Server  = $s.Name
    Address = if ($addr) { "$addr`:$($s.Port)" } else { 'DNS failed' }
    Mapped  = if ($answer) { "$($answer.IP):$($answer.Port)" } else { 'no reply' }
  }
}
$udp.Close()

Write-Host ''
Write-Host "Local UDP port used: $localPort"
$results | Format-Table -AutoSize | Out-String | Write-Host

$ok = @($results | Where-Object { $_.Mapped -ne 'no reply' })
$mapped = @($ok | Select-Object -ExpandProperty Mapped -Unique)
$ips = @($ok | ForEach-Object { $_.Mapped.Split(':')[0] } | Select-Object -Unique)

# Carrier-grade NAT check: any of the first hops in 100.64.0.0/10?
$cgnat = $false
try {
  $hops = (Test-NetConnection 1.1.1.1 -TraceRoute -Hops 5 -WarningAction SilentlyContinue).TraceRoute
  foreach ($h in $hops) { if ($h -match '^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.') { $cgnat = $true } }
} catch {}

Write-Host '--- Verdict ---'
if ($ok.Count -lt 2) {
  Write-Host 'UNKNOWN: fewer than two STUN servers answered. UDP may be blocked on this network.'
} elseif ($ips.Count -gt 1) {
  Write-Host 'HARD NAT: different public IPs per server (carrier pool). Direct connections are unlikely without a relay.'
} elseif ($mapped.Count -eq 1) {
  Write-Host "EASY NAT: every server saw the same public address ($($mapped[0]))."
  Write-Host 'Hole punching should work from this side.'
  if ([int]$mapped[0].Split(':')[1] -eq $localPort) { Write-Host '(Bonus: your router keeps the same port number, which makes punching even more reliable.)' }
} else {
  Write-Host 'HARD NAT: your router picks a new port for each destination.'
  Write-Host 'Direct connection works only if the OTHER side has an easy NAT.'
}
if ($cgnat) { Write-Host 'Note: carrier-grade NAT detected in the first hops (your ISP shares IPs between customers).' }
else { Write-Host 'No carrier-grade NAT seen in the first hops.' }

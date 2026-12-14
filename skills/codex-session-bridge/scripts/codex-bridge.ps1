# codex-bridge.ps1 - talk to a local OpenAI Codex session from Claude Code.
#
#   list                      show Codex sessions (title, folder, whether one is open now)
#   read  -Thread <id>        print the conversation of a session (last -Last messages)
#   send  -Thread <id> -Message <text> -From <claude session name> [-Type fyi|result|request] [-Re <id>]
#                             queue a message and return at once (use -Type result -Re <their id> to answer Codex)
#   ask   -Thread <id> -Message <text> -From <claude session name> [-TimeoutSec 600]
#                             queue a request, wait for Codex to finish its turn, print its answer
#
# -Thread accepts a full session id or any unique part of it.
# Works on Windows PowerShell 5.1 and PowerShell 7.

param(
  [Parameter(Mandatory = $true, Position = 0)]
  [ValidateSet('list', 'read', 'send', 'ask')]
  [string]$Command,
  [string]$Thread,
  [string]$Message,
  [string]$From,
  [ValidateSet('request', 'result', 'fyi')]
  [string]$Type,
  [string]$Re,
  [int]$Last = 12,
  [int]$TimeoutSec = 600,
  [int]$MaxChars = 4000,
  [switch]$All
)

$ErrorActionPreference = 'Stop'
$codexHome = if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $env:USERPROFILE '.codex' }
$utf8 = New-Object System.Text.UTF8Encoding($false)
try { [Console]::OutputEncoding = $utf8 } catch {}

function Get-CodexExe {
  $found = Get-ChildItem (Join-Path $env:USERPROFILE '.vscode\extensions\openai.chatgpt-*\bin\*\codex.exe') -ErrorAction SilentlyContinue |
    Sort-Object LastWriteTime -Descending | Select-Object -First 1
  if ($found) { return $found.FullName }
  $onPath = Get-Command codex -ErrorAction SilentlyContinue
  if ($onPath) { return $onPath.Source }
  throw 'Codex program not found (looked in the VS Code extension folder and on PATH).'
}

# Read lines from a file Codex may be writing to right now, starting at a byte offset.
# Returns the complete lines and the offset just after the last complete line.
function Read-LinesFrom([string]$Path, [long]$Offset) {
  $fs = [IO.File]::Open($Path, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete)
  try {
    $len = $fs.Length
    if ($Offset -gt $len) { $Offset = 0 }
    $count = [int]($len - $Offset)
    $buf = New-Object byte[] $count
    $null = $fs.Seek($Offset, [IO.SeekOrigin]::Begin)
    $read = 0
    while ($read -lt $count) {
      $n = $fs.Read($buf, $read, $count - $read)
      if ($n -le 0) { break }
      $read += $n
    }
  } finally { $fs.Dispose() }
  if ($read -eq 0) { return @{ Lines = @(); Offset = $Offset } }
  $lastNewline = [Array]::LastIndexOf($buf, [byte]10, $read - 1)
  if ($lastNewline -lt 0) { return @{ Lines = @(); Offset = $Offset } }
  $text = $utf8.GetString($buf, 0, $lastNewline + 1)
  $lines = $text.Split("`n") | ForEach-Object { $_.TrimEnd("`r") } | Where-Object { $_ }
  return @{ Lines = @($lines); Offset = $Offset + $lastNewline + 1 }
}

function Get-RolloutFile([string]$Id) {
  $hit = @(Get-ChildItem (Join-Path $codexHome 'sessions') -Recurse -File -Filter "*$Id*.jsonl" -ErrorAction SilentlyContinue)
  if ($hit.Count -eq 0) { throw "No Codex session file matches '$Id'. Run 'list' to see the sessions." }
  if ($hit.Count -gt 1) { throw "'$Id' matches $($hit.Count) sessions. Give more of the id." }
  return $hit[0].FullName
}

function Get-ThreadId([string]$RolloutPath) {
  if ([IO.Path]::GetFileName($RolloutPath) -match '([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$') { return $Matches[1] }
  throw "Cannot read a session id from $RolloutPath"
}

function Get-SessionCwd([string]$RolloutPath) {
  $sr = New-Object IO.StreamReader((New-Object IO.FileStream($RolloutPath, [IO.FileMode]::Open, [IO.FileAccess]::Read, ([IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete))), $utf8)
  try { $first = $sr.ReadLine() } finally { $sr.Dispose() }
  if ($first -match '"cwd":"((?:[^"\\]|\\.)*)"') { return ($Matches[1] -replace '\\\\', '\') }
  return ''
}

# Turn rollout lines into simple events: user / assistant messages and turn start / end.
function ConvertTo-Events($Lines) {
  foreach ($line in $Lines) {
    if ($line -notmatch '"type":"(message|task_complete|task_started)"') { continue }
    try { $o = $line | ConvertFrom-Json } catch { continue }
    $p = $o.payload
    if ($o.type -eq 'response_item' -and $p.type -eq 'message' -and ($p.role -eq 'user' -or $p.role -eq 'assistant')) {
      $text = (@($p.content) | ForEach-Object { $_.text }) -join "`n"
      if ($p.role -eq 'user' -and $text.TrimStart().StartsWith('<environment_context>')) { continue }
      [pscustomobject]@{ Kind = $p.role; Time = $o.timestamp; Text = $text }
    } elseif ($o.type -eq 'event_msg' -and ($p.type -eq 'task_complete' -or $p.type -eq 'task_started')) {
      [pscustomobject]@{ Kind = $p.type; Time = $o.timestamp; Text = '' }
    }
  }
}

function Format-Text([string]$Text) {
  if ($MaxChars -gt 0 -and $Text.Length -gt $MaxChars) { return $Text.Substring(0, $MaxChars) + "`n...[cut, $($Text.Length) characters in total; raise -MaxChars to see more]" }
  return $Text
}

function Send-Queued([string]$ThreadId, [string]$Cwd, [string]$Text) {
  $exe = Get-CodexExe
  $cmdArgs = @('queue', '--thread', $ThreadId, '--message', $Text, '--resume')
  if ($Cwd -and (Test-Path -LiteralPath $Cwd)) { $cmdArgs += @('-C', $Cwd) }
  $prev = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try { $out = (& $exe @cmdArgs 2>&1 | ForEach-Object { "$_" }) -join "`n" } finally { $ErrorActionPreference = $prev }
  if ($out -notmatch 'Queued message') { throw "Codex did not accept the message:`n$out" }
}

# First line of every bridge message. return=inline: the sender is waiting and reads the
# answer from the transcript. return=bridge: send the result back through the bridge, once.
function New-Envelope([string]$Kind, [string]$Return) {
  if (-not $From) { throw 'Give -From <this Claude session name> (the first line of ListAgents output), so Codex knows where a reply goes.' }
  $id = 'c-' + ([Guid]::NewGuid().ToString('N').Substring(0, 6))
  $line = "[bridge v1] from=claude reply-to=$From id=$id type=$Kind"
  if ($Re) { $line += " re=$Re" }
  if ($Return) { $line += " return=$Return" }
  return @{ Id = $id; Line = $line }
}

switch ($Command) {

  'list' {
    $here = (Get-Location).Path
    $index = Join-Path $codexHome 'session_index.jsonl'
    if (-not (Test-Path -LiteralPath $index)) { throw "No Codex session index at $index" }
    $running = @(Get-Process -Name codex -ErrorAction SilentlyContinue).Count -gt 0
    $rows = foreach ($line in [IO.File]::ReadAllLines($index, $utf8)) {
      if (-not $line.Trim()) { continue }
      try { $s = $line | ConvertFrom-Json } catch { continue }
      try { $file = Get-RolloutFile $s.id } catch { continue }
      $cwd = Get-SessionCwd $file
      [pscustomobject]@{
        Id      = $s.id
        Title   = $s.thread_name
        Folder  = $cwd
        Open    = $running -and (Test-Path -LiteralPath (Join-Path $codexHome "thread-writer-locks\$($s.id).lock"))
        Here    = ($cwd.TrimEnd('\') -ieq $here.TrimEnd('\'))
        Updated = $s.updated_at
      }
    }
    if (-not $All) { $rows = @($rows | Sort-Object Updated -Descending | Select-Object -First 20) }
    "Codex running: $running"
    $rows | Sort-Object @{e = 'Here'; Descending = $true }, @{e = 'Updated'; Descending = $true } | Format-List Id, Title, Folder, Open, Here, Updated
  }

  'read' {
    if (-not $Thread) { throw 'read needs -Thread <id>' }
    $file = Get-RolloutFile $Thread
    $events = @(ConvertTo-Events (Read-LinesFrom $file 0).Lines)
    $msgs = @($events | Where-Object { $_.Kind -eq 'user' -or $_.Kind -eq 'assistant' })
    $tail = if ($Last -gt 0) { @($msgs | Select-Object -Last $Last) } else { $msgs }
    foreach ($m in $tail) { "[$($m.Time)] $($m.Kind):"; Format-Text $m.Text; '' }
    $lastTurn = $events | Where-Object { $_.Kind -like 'task_*' } | Select-Object -Last 1
    $state = if ($lastTurn -and $lastTurn.Kind -eq 'task_started') { 'BUSY (a turn is running)' } else { 'IDLE (last turn finished)' }
    "Session state: $state"
  }

  'send' {
    if (-not $Thread -or -not $Message) { throw 'send needs -Thread <id> and -Message <text>' }
    $file = Get-RolloutFile $Thread
    $kind = if ($Type) { $Type } else { 'fyi' }
    if ($kind -eq 'result' -and -not $Re) { throw 'A result must name the request it answers: add -Re <request id>.' }
    $ret = if ($kind -eq 'request') { 'bridge' } else { '' }
    $env = New-Envelope $kind $ret
    Send-Queued (Get-ThreadId $file) (Get-SessionCwd $file) ($env.Line + "`n`n" + $Message)
    "Queued $($env.Id) (type=$kind) to Codex session $(Get-ThreadId $file). Not waiting for an answer."
  }

  'ask' {
    if (-not $Thread -or -not $Message) { throw 'ask needs -Thread <id> and -Message <text>' }
    $file = Get-RolloutFile $Thread
    $env = New-Envelope 'request' 'inline'
    $offset = (Get-Item -LiteralPath $file).Length
    $marker = "[re:$($env.Id)]"
    $body = $env.Line + "`n`n" + $Message + "`n`nStart your final message with $marker so the answer can be matched to this request. Answer in your conversation; do not send anything back through the bridge."
    Send-Queued (Get-ThreadId $file) (Get-SessionCwd $file) $body
    $deadline = (Get-Date).AddSeconds($TimeoutSec)
    $delivered = $false
    $answers = New-Object System.Collections.Generic.List[string]
    $done = $false
    while (-not $done -and (Get-Date) -lt $deadline) {
      Start-Sleep -Seconds 2
      $chunk = Read-LinesFrom $file $offset
      $offset = $chunk.Offset
      foreach ($e in @(ConvertTo-Events $chunk.Lines)) {
        if (-not $delivered) {
          if ($e.Kind -eq 'user' -and $e.Text.Contains("id=$($env.Id)")) { $delivered = $true }
          continue
        }
        if ($e.Kind -eq 'assistant') { $answers.Add($e.Text) }
        elseif ($e.Kind -eq 'task_complete') { $done = $true; break }
      }
    }
    if ($done) {
      $marked = @($answers | Where-Object { $_.TrimStart().StartsWith($marker) })
      if ($marked.Count -gt 0) {
        "ANSWERED $($env.Id)"
        ''
        Format-Text $marked[$marked.Count - 1]
      } else {
        "UNCONFIRMED $($env.Id): Codex finished the turn that received the request, but no message started with $marker."
        'Treat what follows as a possible answer, not a confirmed one.'
        ''
        if ($answers.Count -gt 0) { Format-Text $answers[$answers.Count - 1] } else { '(The turn ended without a text message.)' }
      }
    } elseif ($delivered) {
      "STILL WORKING $($env.Id): Codex received the request but had not finished after $TimeoutSec seconds."
      "Check later with: read -Thread $(Get-ThreadId $file)"
      if ($answers.Count -gt 0) { ''; 'Latest progress note:'; Format-Text $answers[$answers.Count - 1] }
    } else {
      "NOT DELIVERED YET $($env.Id): queued, but Codex had not picked it up after $TimeoutSec seconds."
      'Codex may be closed, busy with another turn, or waiting on an approval prompt in VS Code. Do not send it again; it is still in the queue.'
    }
  }
}

# By hand: where Codex keeps things and how to reach it without the script

Use this when `scripts/codex-bridge.ps1` fails, when the Codex version has changed its layout, or when you need something the script does not expose (tool calls, permissions, raw events).

## Where things are

Everything is under `~/.codex` (`C:\Users\<user>\.codex` on Windows, or `$env:CODEX_HOME`).

| Path | What it is |
|---|---|
| `session_index.jsonl` | One line per session: `id`, `thread_name` (the title), `updated_at`. |
| `sessions\YYYY\MM\DD\rollout-<timestamp>-<id>.jsonl` | The full record of one session. |
| `thread-writer-locks\<id>.lock` | Present for sessions Codex has open. Stale locks can remain, so also check that a `codex` process is running. |
| `skills\claude-session-bridge\` | Codex's mirror skill for its side of the bridge. Codex owns it; do not edit it. |
| `auth.json`, `.sandbox-secrets` | Credentials. Never read or print these. |

## The session file

One JSON record per line. The file is large (hundreds of KB) because it holds system instructions, token counts, and tool output, so filter instead of reading it whole.

| Record | Meaning |
|---|---|
| line 1, `type = session_meta` | `payload.cwd` is the folder the session was started in. |
| `type = response_item`, `payload.type = message`, `payload.role = user` or `assistant` | The conversation. Text is in `payload.content[].text`. |
| first `user` message starting `<environment_context>` | Injected by Codex, not typed by the user. Lists the folder permissions (which paths are `read`, which `write`). |
| `payload.type = custom_tool_call` / `function_call` (+ `_output`) | Commands Codex ran and what they returned. |
| `type = event_msg`, `payload.type = task_started` / `task_complete` | Start and end of a turn. A `task_started` with no later `task_complete` means Codex is busy. |

Notes:

- Timestamps are UTC.
- Text is UTF-8. Read it as UTF-8 (`Get-Content -Encoding UTF8`), or Windows PowerShell 5.1 shows curly quotes as `â€™`.
- The file's last-modified time does not update reliably while Codex is writing. Go by its size or its content.
- Open it with shared read access; Codex is writing to it.

```powershell
$f = Get-ChildItem "$env:USERPROFILE\.codex\sessions" -Recurse -Filter "*<session-id>*.jsonl"
Get-Content $f.FullName -Encoding UTF8 | ForEach-Object {
  try { $o = $_ | ConvertFrom-Json } catch { $o = $null }
  if ($o -and $o.type -eq 'response_item' -and $o.payload.type -eq 'message' -and $o.payload.role -in 'user','assistant') {
    "[$($o.timestamp)] $($o.payload.role): " + (($o.payload.content | ForEach-Object { $_.text }) -join "`n")
  }
}
```

## Sending by hand

The VS Code extension bundles the Codex program in a versioned folder:

```powershell
$c = (Get-ChildItem "$env:USERPROFILE\.vscode\extensions\openai.chatgpt-*\bin\*\codex.exe" |
  Sort-Object LastWriteTime -Descending | Select-Object -First 1).FullName
if (-not $c) { $c = (Get-Command codex -ErrorAction SilentlyContinue).Source }
& $c queue --thread <session-id> --message "<text>" --resume -C "<session folder>"
```

This output is success:

```
Warning: message was queued, but could not resume thread <id>: start a local daemon or specify a server with --remote
Queued message <message-id> for thread <id>.
```

The warning only means the command could not wake the session itself. Codex running in VS Code picks the message up on its own when it is idle.

A delivered message appears in the session file as a new `user` message with your text, followed by assistant messages and a `task_complete` event.

## How Codex reaches Claude

Codex has no built-in channel. It starts a short Claude CLI run whose only job is to relay one message with SendMessage:

```
claude -p --no-session-persistence --tools 'SendMessage,ListAgents' --allowedTools 'SendMessage,ListAgents' --effort low -- 'Use SendMessage to deliver exactly one message to the local Claude session named <name>. The message is: <text>'
```

- It arrives here as a cross-session message from a new Claude session name (the relay), not from "Codex".
- Inside Codex's sandbox the relay stalls; Codex has to request escalated permission and the user has to approve it in VS Code.
- Each one starts a Claude run, so it spends a little Claude usage.
- Codex finds this session with `claude agents --json --cwd <folder>` and reads this session's transcript under `~/.claude/projects/<folder-slug>/<session-uuid>.jsonl`, which is how it can see an answer without anything being sent.

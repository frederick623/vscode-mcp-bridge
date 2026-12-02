import { spawn } from 'child_process';

const PRELUDE = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
function Out-Result($value) { [Console]::Out.Write((ConvertTo-Json -InputObject $value -Depth 6 -Compress)) }
function Limit([string]$text, [int]$max) {
  if ($null -eq $text) { return '' }
  if ($text.Length -gt $max) { return $text.Substring(0, $max) + ' [truncated]' }
  return $text
}
try {
  $a = $env:MCP_BRIDGE_ARGS | ConvertFrom-Json
`;

const EPILOGUE = String.raw`
} catch {
  Out-Result @{ error = $_.Exception.Message }
}
`;

// Attaches to the Outlook the user already has open; never starts one.
const OUTLOOK = String.raw`
  if (-not (Get-Process -Name OUTLOOK -ErrorAction SilentlyContinue)) {
    throw 'Classic Outlook is not running. Start it and retry (the new Outlook has no automation interface).'
  }
  try { $ol = [Runtime.InteropServices.Marshal]::GetActiveObject('Outlook.Application') }
  catch { $ol = New-Object -ComObject Outlook.Application }
  $ns = $ol.GetNamespace('MAPI')
`;

export const SEARCH_OUTLOOK_SCRIPT =
  PRELUDE +
  OUTLOOK +
  String.raw`
  $path = [string]$a.folder
  $parts = @($path -split '[\\/]+' | Where-Object { $_ })
  try {
    if ($path.StartsWith('\\')) {
      $folder = $ns.Folders.Item($parts[0])
      $parts = @($parts | Select-Object -Skip 1)
    } else {
      $folder = $ns.GetDefaultFolder(6).Parent
      if (-not $parts.Count) { $parts = @($ns.GetDefaultFolder(6).Name) }
    }
    foreach ($p in $parts) { $folder = $folder.Folders.Item($p) }
  } catch {
    $stores = @($ns.Folders | ForEach-Object { $_.Name }) -join ', '
    throw "Outlook folder '$path' was not found. Mailboxes: $stores"
  }

  $since = (Get-Date).AddDays(-[double]$a.days)
  $max = [int]$a.maxResults
  $filter = $null
  if ($a.query) {
    $q = ([string]$a.query).Replace("'", "''")
    $fields = 'urn:schemas:httpmail:subject', 'urn:schemas:httpmail:textdescription', 'urn:schemas:httpmail:fromname'
    $filter = '@SQL=' + (($fields | ForEach-Object { '"' + $_ + '" LIKE ''%' + $q + '%''' }) -join ' OR ')
  }
  $found = New-Object System.Collections.ArrayList

  function Search-Folder($f) {
    try {
      $items = $f.Items
      if ($filter) { $items = $items.Restrict($filter) }
      $items.Sort('[ReceivedTime]', $true)
      $taken = 0
      foreach ($m in $items) {
        if ($m.Class -ne 43) { continue }
        if ($m.ReceivedTime -lt $since -or $taken -ge $max) { break }
        $taken++
        [void]$found.Add([ordered]@{
          entryId = $m.EntryID
          received = $m.ReceivedTime.ToString('s')
          from = $m.SenderName
          subject = $m.Subject
          folder = $f.FolderPath
          unread = [bool]$m.UnRead
          attachments = $m.Attachments.Count
          preview = Limit (([string]$m.Body) -replace '\s+', ' ').Trim() 300
        })
      }
    } catch { }
    if ($a.includeSubfolders) { foreach ($sub in $f.Folders) { Search-Folder $sub } }
  }
  Search-Folder $folder
  Out-Result @{ result = @($found | Sort-Object { $_.received } -Descending | Select-Object -First $max) }
` +
  EPILOGUE;

export const READ_OUTLOOK_SCRIPT =
  PRELUDE +
  OUTLOOK +
  String.raw`
  try { $m = $ns.GetItemFromID([string]$a.entryId) } catch { throw 'No Outlook item has that entryId; search again to get a current one.' }
  Out-Result @{ result = [ordered]@{
    received = $m.ReceivedTime.ToString('s')
    from = $m.SenderName
    to = $m.To
    cc = $m.CC
    subject = $m.Subject
    attachments = @($m.Attachments | ForEach-Object { $_.FileName })
    body = Limit ([string]$m.Body) ([int]$a.maxChars)
  } }
` +
  EPILOGUE;

// Teams has no automation interface, so this reads what its windows expose to screen readers.
export const READ_TEAMS_SCRIPT =
  PRELUDE +
  String.raw`
  Add-Type -AssemblyName UIAutomationClient
  Add-Type -AssemblyName UIAutomationTypes
  $procs = @(Get-Process -Name 'ms-teams', 'Teams' -ErrorAction SilentlyContinue)
  if (-not $procs.Count) { throw 'Microsoft Teams is not running.' }
  $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
  $children = [System.Windows.Automation.TreeScope]::Children
  $windows = New-Object System.Collections.ArrayList
  foreach ($p in $procs) {
    $cond = New-Object System.Windows.Automation.PropertyCondition ([System.Windows.Automation.AutomationElement]::ProcessIdProperty), $p.Id
    foreach ($w in [System.Windows.Automation.AutomationElement]::RootElement.FindAll($children, $cond)) {
      $lines = New-Object System.Collections.Generic.List[string]
      $seen = New-Object System.Collections.Generic.HashSet[string]
      $stack = New-Object System.Collections.Stack
      $stack.Push($w)
      $visited = 0
      while ($stack.Count -gt 0 -and $visited -lt [int]$a.maxNodes) {
        $e = $stack.Pop()
        $visited++
        try {
          $name = ([string]$e.Current.Name).Trim()
          if ($name -and $seen.Add($name)) { $lines.Add((Limit $name 2000)) }
          $kids = New-Object System.Collections.ArrayList
          $c = $walker.GetFirstChild($e)
          while ($null -ne $c) { [void]$kids.Add($c); $c = $walker.GetNextSibling($c) }
          for ($i = $kids.Count - 1; $i -ge 0; $i--) { $stack.Push($kids[$i]) }
        } catch { }
      }
      if ($lines.Count -gt 1) { [void]$windows.Add(@{ title = $w.Current.Name; lines = $lines.ToArray() }) }
    }
  }
  if (-not $windows.Count) { throw 'Teams is running but has no readable window. Open (un-minimise) the Teams window showing the chat or channel and retry.' }
  Out-Result @{ result = @($windows) }
` +
  EPILOGUE;

/** Runs a script in Windows PowerShell and returns the `result` it printed as JSON. */
export function runPowerShell(script: string, args: Record<string, unknown>, timeoutMs = 90_000, exe = 'powershell.exe'): Promise<any> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      exe,
      ['-NoProfile', '-NonInteractive', '-NoLogo', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
      { env: { ...process.env, MCP_BRIDGE_ARGS: JSON.stringify(args) }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`PowerShell did not finish within ${timeoutMs / 1000} s.`));
    }, timeoutMs);
    child.stdout.setEncoding('utf8').on('data', (d) => (stdout += d));
    child.stderr.setEncoding('utf8').on('data', (d) => (stderr += d));
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(new Error(`Could not start PowerShell: ${err.message}`));
    });
    child.on('close', () => {
      clearTimeout(timer);
      let parsed: { result?: unknown; error?: string };
      try {
        parsed = JSON.parse(stdout.replace(/^\uFEFF/, ''));
      } catch {
        return reject(new Error(`PowerShell failed: ${(stderr || stdout).trim().slice(0, 1000) || 'no output'}`));
      }
      if (parsed.error) reject(new Error(parsed.error));
      else resolve(parsed.result);
    });
  });
}

/** Keeps the lines containing `query` plus `context` lines around each, with "…" between separate groups. */
export function filterLines(lines: string[], query: string, context = 2): string[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return lines;
  const keep = new Set<number>();
  lines.forEach((line, i) => {
    if (!line.toLowerCase().includes(needle)) return;
    for (let j = Math.max(0, i - context); j <= Math.min(lines.length - 1, i + context); j++) keep.add(j);
  });
  const out: string[] = [];
  let previous = -1;
  for (const i of [...keep].sort((x, y) => x - y)) {
    if (previous !== -1 && i > previous + 1) out.push('…');
    out.push(lines[i]);
    previous = i;
  }
  return out;
}

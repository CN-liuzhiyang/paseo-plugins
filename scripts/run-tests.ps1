# Runs every test file of one package in its own process, several at a time. Long files are also split by test name.
# Usage: pwsh -NoProfile -File scripts/run-tests.ps1 -Dir <package directory>  (its tests are test/*.test.mjs or *.test.ts)
# A split group that runs fewer tests than it names counts as failed. Tests without a plain top-level name (made in a loop)
# run together in a group of their own, so none is left out.
# A test with a tight time limit can fail on a loaded machine: run it alone, or lower -Throttle, before calling it broken.
param(
  [Parameter(Mandatory)][string]$Dir,
  # A file with more tests than this is split into groups of this many.
  [int]$GroupSize = 6,
  # Files whose single tests take a minute each: one test per group.
  [string[]]$OneByOne = @("gate-input.test.mjs"),
  [int]$Throttle = [Math]::Max(2, [int]([Environment]::ProcessorCount / 2))
)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new()
$clock = [Diagnostics.Stopwatch]::StartNew()
$jobs = foreach ($file in Get-ChildItem "$Dir/test/*" -Include *.test.mjs, *.test.ts) {
  $names = @([regex]::Matches([IO.File]::ReadAllText($file.FullName), '(?m)^test\("((?:[^"\\]|\\.)*)"') | ForEach-Object { $_.Groups[1].Value -replace '\\(["\\])', '$1' })
  $size = $OneByOne -contains $file.Name ? 1 : $GroupSize
  if ($names.Count -gt $size) {
    [pscustomobject]@{ file = $file.Name; names = $null; skip = $names } # what has no plain name
    for ($i = 0; $i -lt $names.Count; $i += $size) {
      [pscustomobject]@{ file = $file.Name; names = @($names[$i..([Math]::Min($i + $size, $names.Count) - 1)]) }
    }
  } else { [pscustomobject]@{ file = $file.Name; names = $null } }
}
$results = $jobs | Sort-Object { $null -eq $_.names } | ForEach-Object -ThrottleLimit $throttle -Parallel {
  [Console]::OutputEncoding = [Text.UTF8Encoding]::new()
  Set-Location $using:Dir
  $t = [Diagnostics.Stopwatch]::StartNew()
  $nodeArgs = @()
  if ($_.file -like "*.ts") { $nodeArgs += "--import", "tsx" }
  $nodeArgs += "--test"
  foreach ($name in $_.names) { $nodeArgs += "--test-name-pattern=^$([regex]::Escape($name).Replace('\ ', ' ').Replace('\#', '#'))$" }
  foreach ($name in $_.skip) { $nodeArgs += "--test-skip-pattern=^$([regex]::Escape($name).Replace('\ ', ' ').Replace('\#', '#'))$" }
  $out = & node @nodeArgs "test/$($_.file)" 2>&1 | Out-String
  $code = $LASTEXITCODE
  $count = { param($k) [int][regex]::Match($out, "(?m)^\S+ $k (\d+)").Groups[1].Value }
  $pass = & $count "pass"; $fail = & $count "fail"
  # Nothing was left over: node then reports the file itself as one test (and its cleanup may fail, as no test ran).
  if ($_.skip -and $pass + $fail -eq 1 -and $out -match "(?m)^(not )?ok 1 - .*$([regex]::Escape($_.file))\s*$") { $pass = $fail = $code = 0 }
  [pscustomobject]@{ file = $_.file; first = $_.names ? $_.names[0] : $null; want = $_.names ? $_.names.Count : $pass; sec = [math]::Round($t.Elapsed.TotalSeconds, 1); pass = $pass; fail = $fail; code = $code; out = $out }
}
$bad = @($results | Where-Object { $_.fail -or $_.code -or $_.pass -lt $_.want }) # subtests can make it more than want
foreach ($r in $bad) { "== $($r.file) $($r.first) (pass $($r.pass)/$($r.want), fail $($r.fail), exit $($r.code))"; ($r.out -split "`r?`n" | Select-String '^\s*not ok' -Context 0, 20 | Out-String) }
$results | Sort-Object sec -Descending | Select-Object -First 8 sec, file, first | Format-Table -AutoSize
"pass $(($results | Measure-Object pass -Sum).Sum), fail $(($results | Measure-Object fail -Sum).Sum), bad jobs $($bad.Count), $([math]::Round($clock.Elapsed.TotalSeconds, 1))s"
exit [int]($bad.Count -gt 0)

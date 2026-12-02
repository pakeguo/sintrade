# 找回關注清單：在 Chrome／Edge 的 localStorage 檔案裡搜尋看盤 App 存過的自選清單（mw.store）
# 只讀取、不修改任何檔案；結果存到桌面「找回的關注清單.txt」
# 用法：先關閉 Chrome／Edge，再雙擊 5-找回關注清單.bat
$ErrorActionPreference = 'SilentlyContinue'
$roots = @(
  "$env:LOCALAPPDATA\Google\Chrome\User Data",
  "$env:LOCALAPPDATA\Microsoft\Edge\User Data"
)
$found = @{}
$rx = [regex]'\{"groups":\[\{"id":"[^"]{1,40}","name":"[^"]{0,60}","codes":\[[^\]]*\]\}(,\{"id":"[^"]{1,40}","name":"[^"]{0,60}","codes":\[[^\]]*\]\})*\]'
foreach ($root in $roots) {
  if (-not (Test-Path $root)) { continue }
  Get-ChildItem -Path $root -Recurse -Include *.log, *.ldb -File | Where-Object { $_.FullName -like '*Local Storage\leveldb*' } | ForEach-Object {
    $file = $_
    $bytes = [System.IO.File]::ReadAllBytes($file.FullName)
    $texts = @(
      [System.Text.Encoding]::Unicode.GetString($bytes),
      [System.Text.Encoding]::Unicode.GetString($bytes, 1, [Math]::Max(0, $bytes.Length - 1)),
      [System.Text.Encoding]::UTF8.GetString($bytes)
    )
    foreach ($t in $texts) {
      foreach ($m in $rx.Matches($t)) {
        $v = $m.Value + '}'
        if (-not $found.ContainsKey($v)) { $found[$v] = $file.LastWriteTime }
      }
    }
  }
}
$out = Join-Path ([Environment]::GetFolderPath('Desktop')) '找回的關注清單.txt'
$lines = @()
$i = 0
foreach ($kv in ($found.GetEnumerator() | Sort-Object Value -Descending)) {
  $i++
  try { $g = ($kv.Key | ConvertFrom-Json).groups } catch { continue }
  $sum = ($g | ForEach-Object { "$($_.name)($($_.codes.Count))" }) -join '、'
  $lines += "===== 第 $i 份　檔案時間 $($kv.Value)　$sum"
  $lines += $kv.Key
  $lines += ''
}
if ($lines.Count -eq 0) { $lines = @('沒有找到關注清單。可能瀏覽器已整理過儲存檔，請告訴 Claude。') }
$lines | Out-File -FilePath $out -Encoding utf8
Write-Host ''
Write-Host "找到 $i 份，已存到：$out"
Write-Host '打開那個檔案，找股票最多、最像你原本清單的那一份，複製「{"groups":」開頭的整行，'
Write-Host '到看盤 App 報價頁按「↺ 還原清單」→「貼上文字還原」貼上。'

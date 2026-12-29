# Rebuilds Folio and its downloads from the source code. Needs the .tools folder.
$t = "$PSScriptRoot\.tools"
$env:RUSTUP_HOME = "$t\rustup"; $env:CARGO_HOME = "$t\cargo"
$env:PATH = "$t\w64devkit\bin;$t\cargo\bin;$env:PATH"
Set-Location $PSScriptRoot
cargo test --release; if ($LASTEXITCODE) { exit 1 }
cargo build --release; if ($LASTEXITCODE) { exit 1 }
New-Item -ItemType Directory -Force Folio, dist | Out-Null
Copy-Item target\release\folio.exe Folio\Folio.exe -Force
# Both downloads are the same program; the name "Folio-Setup" makes it offer to install.
Copy-Item target\release\folio.exe dist\Folio-Setup.exe -Force
Copy-Item target\release\folio.exe dist\Folio-Portable.exe -Force

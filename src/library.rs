//! Finding Markdown files and searching inside them.
use crate::access::is_md;
use ignore::{WalkBuilder, WalkState};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    os::windows::fs::MetadataExt,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicUsize, Ordering::Relaxed},
        Mutex,
    },
    time::UNIX_EPOCH,
};

#[derive(Serialize, Deserialize, Clone)]
pub struct Entry {
    pub p: String,
    pub t: u64,
    pub s: u64,
}

/// Folders that only ever hold program files, never someone's documents.
const SKIP: [&str; 10] = [
    "node_modules", "$recycle.bin", "system volume information", "appdata", "site-packages", "__pycache__",
    "windowsapps", "$windows.~bt", "windows.old", "anaconda3",
];
const SKIP_AT_ROOT: [&str; 6] = ["windows", "program files", "program files (x86)", "programdata", "recovery", "perflogs"];

pub fn threads() -> usize {
    std::thread::available_parallelism().map_or(4, |n| n.get()).clamp(2, 8)
}

pub fn scan(roots: &[PathBuf], hidden: bool, found: &AtomicUsize) -> Vec<Entry> {
    let Some(first) = roots.first() else { return vec![] };
    let mut w = WalkBuilder::new(first);
    for r in &roots[1..] {
        w.add(r);
    }
    w.standard_filters(false).follow_links(false).threads(threads()).filter_entry(move |e| {
        if e.depth() == 0 || !e.file_type().is_some_and(|t| t.is_dir()) {
            return true;
        }
        let n = e.file_name().to_string_lossy().to_lowercase();
        let at_drive_root = e.path().parent().is_some_and(|p| p.parent().is_none());
        !(SKIP.contains(&n.as_str())
            || (at_drive_root && SKIP_AT_ROOT.contains(&n.as_str()))
            || (!hidden && n.starts_with('.')))
    });
    let out = Mutex::new(Vec::new());
    w.build_parallel().run(|| {
        Box::new(|e| {
            if let Ok(e) = e {
                if e.file_type().is_some_and(|t| t.is_file()) && is_md(e.path()) {
                    if let Ok(m) = e.metadata() {
                        let t = m.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map_or(0, |d| d.as_secs());
                        out.lock().unwrap().push(Entry { p: e.path().to_string_lossy().into_owned(), t, s: m.len() });
                        found.fetch_add(1, Relaxed);
                    }
                }
            }
            WalkState::Continue
        })
    });
    let mut v = out.into_inner().unwrap();
    v.sort_by(|a, b| a.p.cmp(&b.p));
    v.dedup_by(|a, b| a.p == b.p); // overlapping folders
    v
}

#[derive(Serialize)]
pub struct Hit {
    p: String,
    n: usize,
    lines: Vec<String>,
}

fn search_one(p: &Path, q: &str) -> Option<Hit> {
    let m = fs::metadata(p).ok()?;
    // 0x400000 / 0x1000: online-only cloud files. Reading them would download them.
    if m.len() > 4 << 20 || m.file_attributes() & 0x0040_1000 != 0 {
        return None;
    }
    let text = crate::text::decode(&fs::read(p).ok()?).ok()?.text;
    let mut hit = Hit { p: p.to_string_lossy().into_owned(), n: 0, lines: vec![] };
    for line in text.lines() {
        let low = line.to_lowercase();
        let Some(at) = low.find(q) else { continue };
        hit.n += low.matches(q).count();
        if hit.lines.len() < 2 {
            let before = low[..at].chars().count().saturating_sub(40);
            let part: String = line.chars().skip(before).take(160).collect();
            hit.lines.push(format!("{}{}", if before > 0 { "…" } else { "" }, part.trim()));
        }
    }
    (hit.n > 0).then_some(hit)
}

pub fn search(files: &[PathBuf], query: &str) -> Vec<Hit> {
    let q = query.trim().to_lowercase();
    if q.is_empty() {
        return vec![];
    }
    let next = AtomicUsize::new(0);
    let out = Mutex::new(Vec::new());
    std::thread::scope(|s| {
        for _ in 0..threads() {
            s.spawn(|| {
                while let Some(p) = files.get(next.fetch_add(1, Relaxed)) {
                    if let Some(h) = search_one(p, &q) {
                        out.lock().unwrap().push(h);
                    }
                }
            });
        }
    });
    let mut v = out.into_inner().unwrap();
    v.sort_by(|a, b| b.n.cmp(&a.n).then_with(|| a.p.cmp(&b.p)));
    v.truncate(100);
    v
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn scans_and_searches() {
        let base = std::env::temp_dir().join(format!("folio-scan-{}", std::process::id()));
        for d in ["docs/deep", "node_modules/x", ".hidden"] {
            fs::create_dir_all(base.join(d)).unwrap();
        }
        fs::write(base.join("a.md"), "Hello World\nworld again").unwrap();
        fs::write(base.join("docs/deep/B.MARKDOWN"), "nothing").unwrap();
        fs::write(base.join("docs/c.txt"), "world").unwrap();
        fs::write(base.join("node_modules/x/readme.md"), "world").unwrap();
        fs::write(base.join(".hidden/h.md"), "world").unwrap();
        let n = AtomicUsize::new(0);
        // The nested root must not produce duplicates.
        let roots = [base.clone(), base.join("docs")];
        assert_eq!(scan(&roots, false, &n).len(), 2);
        assert_eq!(scan(&roots, true, &n).len(), 3);
        let hits = search(&[base.join("a.md"), base.join("docs/deep/B.MARKDOWN")], "WORLD");
        assert_eq!((hits.len(), hits[0].n), (1, 2));
        fs::remove_dir_all(base).ok();
    }
}

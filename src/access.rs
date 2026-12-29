//! What the app is allowed to read. Every file request goes through `Access`.
use std::path::{Path, PathBuf};

pub const MD_EXT: [&str; 5] = ["md", "markdown", "mdown", "mkd", "mdx"];
const IMG_EXT: [&str; 10] = ["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "ico", "avif", "apng"];

pub fn ext(p: &Path) -> String {
    p.extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_default()
}
pub fn is_md(p: &Path) -> bool {
    MD_EXT.contains(&ext(p).as_str())
}
pub fn is_doc(p: &Path) -> bool {
    is_md(p) || ext(p) == "txt"
}
pub fn is_img(p: &Path) -> bool {
    IMG_EXT.contains(&ext(p).as_str())
}

#[derive(Default)]
pub struct Access {
    pub roots: Vec<PathBuf>,
    /// Files the user opened by hand, and the folders they sit in (for images and sibling links).
    pub files: Vec<PathBuf>,
    pub folders: Vec<PathBuf>,
}

fn is_network(p: &Path) -> bool {
    let s = p.to_string_lossy().replace('/', "\\");
    s.starts_with("\\\\") && !s.starts_with("\\\\?\\") || s.to_lowercase().starts_with("\\\\?\\unc\\")
}

impl Access {
    /// Resolves `p` and returns it only if it lies inside something the user allowed.
    pub fn check(&self, p: &Path) -> Option<PathBuf> {
        // Never touch a network share a document points at, unless it was allowed:
        // merely looking at one can send Windows sign-in data to that server.
        let known = |q: &Path| {
            self.roots.iter().chain(&self.folders).any(|r| q.starts_with(r)) || self.files.iter().any(|f| f == q)
        };
        if !p.is_absolute() || (is_network(p) && !known(p)) {
            return None;
        }
        let real = dunce::canonicalize(p).ok()?;
        known(&real).then_some(real)
    }
    pub fn allow_file(&mut self, p: &Path) {
        if let Ok(real) = dunce::canonicalize(p) {
            if let Some(dir) = real.parent() {
                if !self.folders.iter().any(|f| f == dir) {
                    self.folders.push(dir.to_path_buf());
                }
            }
            if !self.files.contains(&real) {
                self.files.push(real);
            }
        }
    }
    pub fn set_roots(&mut self, roots: &[String]) {
        self.roots = roots.iter().filter_map(|r| dunce::canonicalize(r).ok()).collect();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    #[test]
    fn stays_inside_allowed_folders() {
        let base = std::env::temp_dir().join(format!("folio-access-{}", std::process::id()));
        fs::create_dir_all(base.join("in")).unwrap();
        fs::create_dir_all(base.join("inside-not")).unwrap();
        for f in ["in/a.md", "inside-not/b.md", "c.md"] {
            fs::write(base.join(f), "x").unwrap();
        }
        let mut a = Access::default();
        a.set_roots(&[base.join("in").to_string_lossy().into_owned()]);
        assert!(a.check(&base.join("in/a.md")).is_some());
        assert!(a.check(&base.join("in/../c.md")).is_none());
        assert!(a.check(&base.join("inside-not/b.md")).is_none());
        assert!(a.check(Path::new("\\\\server\\share\\x.png")).is_none());
        assert!(a.check(Path::new("//server/share/x.png")).is_none());
        assert!(a.check(Path::new("a.md")).is_none());
        a.allow_file(&base.join("c.md"));
        assert!(a.check(&base.join("c.md")).is_some());
        fs::remove_dir_all(base).ok();
    }
}

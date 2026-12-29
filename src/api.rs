//! The commands the interface can call.
use crate::{access, access::Access, library, text};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    fs,
    os::windows::process::CommandExt,
    path::{Path, PathBuf},
    process::Command,
    sync::{
        atomic::{AtomicBool, AtomicIsize, AtomicUsize, Ordering::SeqCst},
        mpsc, Arc, Mutex,
    },
    time::Duration,
};
use tao::event_loop::EventLoopProxy;

pub enum UserEvent {
    Ready,
    Title(String),
    Edge(bool, [u8; 3]),
    Window(String),
    Focus,
    Js(String),
    Link(String),
    Dropped(Vec<PathBuf>),
    Print,
    Pdf { path: String, letter: bool, done: mpsc::Sender<Result<(), String>> },
}

#[derive(Serialize, Debug)]
pub struct Fail {
    pub code: &'static str,
    pub error: String,
}
fn fail<T>(code: &'static str, error: impl Into<String>) -> Result<T, Fail> {
    Err(Fail { code, error: error.into() })
}
impl From<std::io::Error> for Fail {
    fn from(e: std::io::Error) -> Self {
        let error = match e.kind() {
            std::io::ErrorKind::NotFound => "This file no longer exists. It may have been moved or renamed.".into(),
            std::io::ErrorKind::PermissionDenied => "Windows won't allow access to this file. It may be read-only.".into(),
            _ => format!("Something went wrong with this file: {e}"),
        };
        Fail { code: "io", error }
    }
}

#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(default)]
pub struct Settings {
    /// "" (not asked yet), "all", "folders" or "none"
    pub mode: String,
    pub folders: Vec<String>,
    pub hidden: bool,
    /// Also look on the Windows drive (C:), which is left out unless asked for.
    pub system: bool,
    pub recent: Vec<String>,
    pub ui: serde_json::Map<String, Value>,
    pub window: Option<[i32; 4]>,
    pub maximized: bool,
}

pub struct App {
    pub data: PathBuf,
    set: Mutex<Settings>,
    access: Mutex<Access>,
    index: Mutex<Arc<Vec<library::Entry>>>,
    version: AtomicUsize,
    scanning: AtomicBool,
    rescan: AtomicBool,
    found: AtomicUsize,
    hwnd: AtomicIsize,
    quit: AtomicBool,
    first: Mutex<Option<PathBuf>>,
    to: Mutex<EventLoopProxy<UserEvent>>,
}

/// Lets a file dialog attach to the main window from another thread.
struct Owner(isize);
impl raw_window_handle::HasWindowHandle for Owner {
    fn window_handle(&self) -> Result<raw_window_handle::WindowHandle<'_>, raw_window_handle::HandleError> {
        let h = std::num::NonZeroIsize::new(self.0).ok_or(raw_window_handle::HandleError::Unavailable)?;
        let raw = raw_window_handle::RawWindowHandle::Win32(raw_window_handle::Win32WindowHandle::new(h));
        // The main window outlives every dialog.
        Ok(unsafe { raw_window_handle::WindowHandle::borrow_raw(raw) })
    }
}
impl raw_window_handle::HasDisplayHandle for Owner {
    fn display_handle(&self) -> Result<raw_window_handle::DisplayHandle<'_>, raw_window_handle::HandleError> {
        Ok(raw_window_handle::DisplayHandle::windows())
    }
}

fn drives() -> Vec<String> {
    use windows::{core::HSTRING, Win32::Storage::FileSystem::GetDriveTypeW};
    const FIXED: u32 = 3;
    ('A'..='Z').map(|c| format!("{c}:\\")).filter(|d| unsafe { GetDriveTypeW(&HSTRING::from(d.as_str())) } == FIXED).collect()
}

fn system_drive() -> String {
    std::env::var("SystemDrive").unwrap_or_else(|_| "C:".into()).to_uppercase() + "\\"
}

/// Where "my drives" looks. People rarely keep documents on the Windows drive, so it is opt-in;
/// on a PC with no other drive, the user's own folder is used instead.
fn places(system: bool) -> Vec<String> {
    let mut d = drives();
    if !system {
        d.retain(|d| *d != system_drive());
        if d.is_empty() {
            d.extend(std::env::var("USERPROFILE"));
        }
    }
    d
}

/// The folder for settings, backups and the browser engine's own files.
pub fn data_dir() -> PathBuf {
    std::env::var_os("FOLIO_DATA").map(PathBuf::from).unwrap_or_else(|| {
        PathBuf::from(std::env::var_os("LOCALAPPDATA").unwrap_or_else(|| ".".into())).join("Folio")
    })
}

pub fn open_link(url: &str) {
    if external(url) {
        let _ = open::that_detached(url);
    }
}

/// Web and mail links only, and never Folio's own address, which means nothing to a browser.
fn external(url: &str) -> bool {
    let u = url.to_lowercase();
    let own = u.split_once("://").is_some_and(|(_, r)| r.split(['/', ':', '?', '#']).next() == Some("folio.localhost"));
    !own && ["https://", "http://", "mailto:"].iter().any(|p| u.starts_with(p))
}

pub fn render(md: &str) -> String {
    let mut o = comrak::Options::default();
    let e = &mut o.extension;
    e.strikethrough = true;
    e.table = true;
    e.autolink = true;
    e.tasklist = true;
    e.footnotes = true;
    e.alerts = true;
    e.math_dollars = true;
    e.math_code = true;
    e.front_matter_delimiter = Some("---".into());
    o.render.sourcepos = true;
    o.render.r#unsafe = true; // the page sanitises this HTML before showing it
    comrak::markdown_to_html(md, &o)
}

fn percent(s: &str) -> String {
    let (b, mut out, mut i) = (s.as_bytes(), Vec::new(), 0);
    while i < b.len() {
        let code = (b[i] == b'%').then(|| b.get(i + 1..i + 3)).flatten();
        match code.and_then(|h| std::str::from_utf8(h).ok()).and_then(|h| u8::from_str_radix(h, 16).ok()) {
            Some(v) => {
                out.push(v);
                i += 3;
            }
            None => {
                out.push(b[i]);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

impl App {
    pub fn new(to: EventLoopProxy<UserEvent>, file: Option<PathBuf>) -> Self {
        let data = data_dir();
        let _ = fs::create_dir_all(&data);
        let read = |n: &str| fs::read(data.join(n)).ok();
        let set: Settings = read("settings.json").and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
        let index: Vec<library::Entry> = read("index.json").and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
        let mut acc = Access { files: set.recent.iter().map(PathBuf::from).collect(), ..Default::default() };
        let first = file.and_then(|f| dunce::canonicalize(f).ok()).filter(|f| access::is_doc(f));
        if let Some(f) = &first {
            acc.allow_file(f);
        }
        let app = App {
            data,
            set: Mutex::new(set),
            access: Mutex::new(acc),
            index: Mutex::new(Arc::new(index)),
            version: 1.into(),
            scanning: false.into(),
            rescan: false.into(),
            found: 0.into(),
            hwnd: 0.into(),
            quit: false.into(),
            first: Mutex::new(first),
            to: Mutex::new(to),
        };
        app.apply_roots();
        app
    }
    pub fn settings(&self) -> Settings {
        self.set.lock().unwrap().clone()
    }
    pub fn set_hwnd(&self, h: isize) {
        self.hwnd.store(h, SeqCst)
    }
    pub fn quitting(&self) -> bool {
        self.quit.load(SeqCst)
    }
    fn send(&self, e: UserEvent) {
        let _ = self.to.lock().unwrap().send_event(e);
    }
    /// Writes to a temporary file first, so a crash can't leave a half-written one.
    fn store(&self, name: &str, v: &impl Serialize) {
        let tmp = self.data.join(format!("{name}.{}.tmp", std::process::id()));
        if fs::write(&tmp, serde_json::to_vec(v).unwrap()).is_ok() {
            let _ = fs::rename(tmp, self.data.join(name));
        }
    }
    fn change(&self, f: impl FnOnce(&mut Settings)) {
        let mut s = self.set.lock().unwrap();
        f(&mut s);
        self.store("settings.json", &*s);
    }
    pub fn remember_window(&self, rect: Option<[i32; 4]>, maximized: bool) {
        self.change(|s| {
            s.window = rect.or(s.window);
            s.maximized = maximized;
        });
    }
    fn roots(&self) -> Vec<String> {
        let s = self.set.lock().unwrap();
        match s.mode.as_str() {
            "all" => places(s.system).into_iter().chain(s.folders.clone()).collect(),
            "folders" => s.folders.clone(),
            _ => vec![],
        }
    }
    fn apply_roots(&self) {
        let r = self.roots();
        let mut access = self.access.lock().unwrap();
        access.set_roots(&r);
        // Stop listing files from places that are no longer allowed, without waiting for a scan.
        let mut index = self.index.lock().unwrap();
        let kept: Vec<_> = index.iter().filter(|e| access.roots.iter().any(|r| Path::new(&e.p).starts_with(r))).cloned().collect();
        if kept.len() != index.len() {
            *index = Arc::new(kept);
            self.version.fetch_add(1, SeqCst);
        }
    }
    fn allowed(&self, p: &Path) -> Result<PathBuf, Fail> {
        if let Some(q) = self.access.lock().unwrap().check(p) {
            return Ok(q);
        }
        let s = p.to_string_lossy();
        if !s.starts_with("\\\\") && !s.starts_with("//") && !p.exists() {
            return fail("missing", "This file no longer exists. It may have been moved or renamed.");
        }
        fail("denied", "This file is outside the folders you've allowed Folio to read.")
    }
    fn dialog(&self) -> rfd::FileDialog {
        rfd::FileDialog::new().set_parent(&Owner(self.hwnd.load(SeqCst)))
    }

    fn scan(self: &App) {
        // One scan at a time; a request during a scan runs another right after.
        self.rescan.store(true, SeqCst);
        if self.scanning.swap(true, SeqCst) {
            return;
        }
        while self.rescan.swap(false, SeqCst) {
            self.found.store(0, SeqCst);
            let roots = self.access.lock().unwrap().roots.clone();
            let hidden = self.settings().hidden;
            let v = library::scan(&roots, hidden, &self.found);
            self.store("index.json", &v);
            *self.index.lock().unwrap() = Arc::new(v);
            self.version.fetch_add(1, SeqCst);
        }
        self.scanning.store(false, SeqCst);
    }

    pub fn dropped(&self, paths: &[PathBuf]) -> String {
        let docs: Vec<_> = paths.iter().filter(|p| access::is_doc(p)).filter_map(|p| dunce::canonicalize(p).ok()).collect();
        let mut access = self.access.lock().unwrap();
        docs.iter().for_each(|p| access.allow_file(p));
        if docs.is_empty() {
            return "Folio.dragging(false);Folio.toast('Folio opens Markdown (.md) and text files.')".into();
        }
        format!("Folio.dragging(false);Folio.open({})", json!(docs))
    }

    /// Another launch of Folio passed its file here.
    pub fn handed(&self, file: &str) {
        if !file.is_empty() {
            self.send(UserEvent::Js(self.dropped(&[PathBuf::from(file)])));
        }
        self.send(UserEvent::Focus);
    }

    /// `/img?base=<document>&src=<path written in the document>`
    pub fn image(&self, query: &str) -> Option<(String, Vec<u8>)> {
        let get = |k: &str| query.split('&').find_map(|kv| kv.strip_prefix(k)?.strip_prefix('=')).map(percent);
        let p = Path::new(&get("base")?).parent()?.join(get("src")?);
        if !access::is_img(&p) {
            return None;
        }
        let p = self.access.lock().unwrap().check(&p).filter(|p| access::is_img(p))?;
        Some((p.to_string_lossy().into_owned(), fs::read(p).ok()?))
    }

    fn load(&self, p: &Path) -> Result<Value, Fail> {
        if fs::metadata(p)?.len() > 30 << 20 {
            return fail("big", "This file is over 30 MB, which is too large to show comfortably.");
        }
        let stamp = text::stamp(p)?;
        let doc = text::decode(&fs::read(p)?).map_err(|error| Fail { code: "binary", error })?;
        Ok(json!({ "path": p, "text": doc.text, "html": render(&doc.text), "stamp": stamp,
            "readonly": fs::metadata(p)?.permissions().readonly() }))
    }

    pub fn call(&self, cmd: &str, a: &Value) -> Result<Value, Fail> {
        let s = |k: &str| a[k].as_str().unwrap_or("").to_owned();
        let path = || PathBuf::from(a["path"].as_str().unwrap_or(""));
        match cmd {
            "boot" => {
                let set = self.settings();
                Ok(json!({ "mode": set.mode, "folders": set.folders, "hidden": set.hidden, "recent": set.recent,
                    "ui": set.ui, "system": set.system, "places": places(false), "sys": &system_drive()[..2], "home": std::env::var("USERPROFILE").unwrap_or_default(),
                    "first": self.first.lock().unwrap().take() }))
            }
            "ready" => {
                self.send(UserEvent::Ready);
                Ok(Value::Null)
            }
            "title" => {
                self.send(UserEvent::Title(s("title")));
                Ok(Value::Null)
            }
            "window" => {
                self.send(UserEvent::Window(s("do")));
                Ok(Value::Null)
            }
            "edge" => {
                self.send(UserEvent::Edge(a["dark"] == true, serde_json::from_value(a["rgb"].clone()).unwrap_or_default()));
                Ok(Value::Null)
            }
            "quit" => {
                self.quit.store(true, SeqCst);
                self.send(UserEvent::Js(String::new())); // wakes the main loop
                Ok(Value::Null)
            }
            "ui" => {
                if let Value::Object(m) = a {
                    self.change(|s| s.ui.extend(m.clone()));
                }
                Ok(Value::Null)
            }
            "index" => {
                let v = self.index.lock().unwrap().clone();
                Ok(json!({ "version": self.version.load(SeqCst), "files": *v }))
            }
            "status" => Ok(json!({ "scanning": self.scanning.load(SeqCst), "found": self.found.load(SeqCst),
                "version": self.version.load(SeqCst) })),
            "scan" => {
                self.scan();
                Ok(Value::Null)
            }
            "grant" => {
                let mode = s("mode");
                if !["all", "folders", "none"].contains(&mode.as_str()) {
                    return fail("bad", "Unknown choice.");
                }
                let folders: Vec<String> = serde_json::from_value(a["folders"].clone()).unwrap_or_default();
                self.change(|s| {
                    s.mode = mode;
                    s.folders = folders;
                    s.hidden = a["hidden"] == true;
                    s.system = a["system"] == true;
                });
                self.apply_roots();
                Ok(Value::Null)
            }
            "pick_folder" => Ok(json!(self.dialog().set_title("Choose a folder Folio may read").pick_folder())),
            "pick_file" => {
                let p = self
                    .dialog()
                    .set_title("Open Markdown files")
                    .add_filter("Markdown and text", &["md", "markdown", "mdown", "mkd", "mdx", "txt"])
                    .pick_files()
                    .unwrap_or_default();
                let mut access = self.access.lock().unwrap();
                p.iter().for_each(|p| access.allow_file(p));
                Ok(json!(p))
            }
            "new_file" => {
                let mut d = self.dialog().set_title("Create a new note").set_file_name("New note.md").add_filter("Markdown", &["md"]);
                if let Some(dir) = path().parent().filter(|d| d.is_dir()) {
                    d = d.set_directory(dir);
                }
                let Some(p) = d.save_file() else { return Ok(Value::Null) };
                let p = if access::is_doc(&p) { p } else { PathBuf::from(format!("{}.md", p.display())) };
                let title = p.file_stem().unwrap_or_default().to_string_lossy().into_owned();
                // create_new: an existing file is opened, never emptied.
                match fs::OpenOptions::new().write(true).create_new(true).open(&p) {
                    Ok(mut f) => std::io::Write::write_all(&mut f, format!("# {title}\n\n").as_bytes())?,
                    Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
                    Err(e) => return Err(e.into()),
                }
                self.access.lock().unwrap().allow_file(&p);
                Ok(json!(p))
            }
            "open" => {
                let mut p = path();
                if let Some(link) = a["link"].as_str() {
                    // A link inside a document, relative to that document.
                    p = p.parent().unwrap_or(Path::new("")).join(link);
                }
                let p = self.allowed(&p)?;
                if !access::is_doc(&p) {
                    return fail("type", "Folio only opens Markdown and text files.");
                }
                let v = self.load(&p)?;
                self.access.lock().unwrap().allow_file(&p);
                let name = p.to_string_lossy().into_owned();
                self.change(|s| {
                    s.recent.retain(|r| *r != name);
                    s.recent.insert(0, name);
                    s.recent.truncate(30);
                });
                Ok(v)
            }
            "forget" => {
                let name = s("path");
                self.change(|s| s.recent.retain(|r| *r != name));
                Ok(Value::Null)
            }
            "stamp" => Ok(json!(text::stamp(&self.allowed(&path())?)?)),
            "render" => Ok(json!(render(&s("text")))),
            "save" => {
                let p = self.allowed(&path())?;
                if !access::is_doc(&p) {
                    return fail("type", "Folio only edits Markdown and text files.");
                }
                let Some(new) = a["text"].as_str() else { return fail("bad", "Nothing to save.") };
                if a["force"] != true && text::stamp(&p)? != s("stamp") {
                    return fail("conflict", "Another program changed this file while you were editing.");
                }
                let old = fs::read(&p)?;
                let was = text::decode(&old).map_err(|error| Fail { code: "binary", error })?;
                // Keep the previous version, in case the write is interrupted.
                let dir = self.data.join("backups");
                fs::create_dir_all(&dir)?;
                let mut id = std::hash::DefaultHasher::new();
                std::hash::Hash::hash(&p, &mut id);
                let name = p.file_name().unwrap_or_default().to_string_lossy().into_owned();
                fs::write(dir.join(format!("{:016x}-{name}", std::hash::Hasher::finish(&id))), &old)?;
                fs::write(&p, text::encode(new, was.enc, was.crlf))?;
                self.load(&p)
            }
            "search" => {
                let files: Vec<PathBuf> = self.index.lock().unwrap().iter().map(|e| PathBuf::from(&e.p)).collect();
                Ok(json!(library::search(&files, &s("q"))))
            }
            "link" => {
                self.send(UserEvent::Link(s("url")));
                Ok(Value::Null)
            }
            "reveal" => {
                let p = self.allowed(&path())?;
                Command::new("explorer.exe").raw_arg(format!("/select,\"{}\"", p.display())).spawn()?;
                Ok(Value::Null)
            }
            "print" => {
                self.send(UserEvent::Print);
                Ok(Value::Null)
            }
            "pdf" => {
                let doc = path();
                let name = format!("{}.pdf", doc.file_stem().unwrap_or_default().to_string_lossy());
                let mut d = self.dialog().set_title("Save as PDF").set_file_name(name).add_filter("PDF", &["pdf"]);
                if let Some(dir) = doc.parent().filter(|d| d.is_dir()) {
                    d = d.set_directory(dir);
                }
                let Some(out) = d.save_file() else { return Ok(Value::Null) };
                self.pdf(out, a["letter"] == true)
            }
            // Automated tests can't click through a Save dialog.
            "pdf_test" if std::env::var_os("FOLIO_TEST").is_some() => self.pdf(path(), a["letter"] == true),
            "show_pdf" => {
                let p = path();
                if access::ext(&p) == "pdf" && p.is_absolute() && p.is_file() {
                    let _ = open::that_detached(p);
                }
                Ok(Value::Null)
            }
            "register" => {
                std::env::current_exe().and_then(|e| register(&e)).map_err(|e| Fail { code: "reg", error: format!("Windows refused the change: {e}") })?;
                let _ = open::that_detached("ms-settings:defaultapps?registeredAppUser=Folio");
                Ok(Value::Null)
            }
            _ => fail("bad", format!("Unknown command {cmd}")),
        }
    }

    fn pdf(&self, out: PathBuf, letter: bool) -> Result<Value, Fail> {
        let (tx, rx) = mpsc::channel();
        self.send(UserEvent::Pdf { path: out.to_string_lossy().into_owned(), letter, done: tx });
        match rx.recv_timeout(Duration::from_secs(120)) {
            Ok(Ok(())) => Ok(json!(out)),
            Ok(Err(e)) => fail("pdf", e),
            Err(_) => fail("pdf", "Making the PDF took too long."),
        }
    }
}

/// Adds Folio to Windows' list of apps that can open .md files (this user only).
/// Windows itself then asks the user to confirm the default.
pub fn register(exe: &Path) -> std::io::Result<()> {
    let hkcu = winreg::RegKey::predef(winreg::enums::HKEY_CURRENT_USER);
    let exe = exe.display().to_string();
    let set = |key: &str, name: &str, val: &str| hkcu.create_subkey(crate::setup::key(key))?.0.set_value(name, &val);
    set("Software\\Classes\\Folio.Markdown", "", "Markdown document")?;
    set("Software\\Classes\\Folio.Markdown\\DefaultIcon", "", &format!("\"{exe}\",0"))?;
    set(OPEN_COMMAND, "", &format!("\"{exe}\" \"%1\""))?;
    set("Software\\Folio\\Capabilities", "ApplicationName", "Folio")?;
    set("Software\\Folio\\Capabilities", "ApplicationDescription", "A fast, friendly Markdown reader")?;
    for e in access::MD_EXT {
        set(&format!("Software\\Classes\\.{e}\\OpenWithProgids"), "Folio.Markdown", "")?;
        set("Software\\Folio\\Capabilities\\FileAssociations", &format!(".{e}"), "Folio.Markdown")?;
    }
    set("Software\\RegisteredApplications", "Folio", "Software\\Folio\\Capabilities")
}

const OPEN_COMMAND: &str = "Software\\Classes\\Folio.Markdown\\shell\\open\\command";

/// Undoes `register`, unless the entries belong to another copy of Folio.
pub fn unregister(exe: &Path) {
    use crate::setup::key;
    use winreg::enums::{HKEY_CURRENT_USER, KEY_SET_VALUE};
    let hkcu = winreg::RegKey::predef(HKEY_CURRENT_USER);
    let cmd = hkcu.open_subkey(key(OPEN_COMMAND)).and_then(|k| k.get_value::<String, _>("")).unwrap_or_default();
    if !cmd.to_lowercase().starts_with(&format!("\"{}\"", exe.display()).to_lowercase()) {
        return;
    }
    let drop_value = |k: &str, name: &str| {
        let _ = hkcu.open_subkey_with_flags(key(k), KEY_SET_VALUE).and_then(|k| k.delete_value(name));
    };
    for e in access::MD_EXT {
        drop_value(&format!("Software\\Classes\\.{e}\\OpenWithProgids"), "Folio.Markdown");
    }
    drop_value("Software\\RegisteredApplications", "Folio");
    let _ = hkcu.delete_subkey_all(key("Software\\Classes\\Folio.Markdown"));
    let _ = hkcu.delete_subkey_all(key("Software\\Folio"));
}

#[cfg(test)]
mod tests {
    #[test]
    fn renders_with_line_numbers_after_front_matter() {
        let h = super::render("---\ntitle: x\n---\n\n# Hi\n\n- [ ] task\n\n$a+b$\n");
        assert!(h.contains("data-sourcepos=\"5:1-5:4\""), "{h}");
        assert!(h.contains("type=\"checkbox\"") && h.contains("data-math-style"), "{h}");
        assert!(!h.contains("title: x"), "{h}");
    }
    #[test]
    fn only_real_web_links_leave_the_app() {
        for ok in ["https://example.com/a", "HTTP://example.com", "mailto:a@b.c", "https://x.com/?u=http://folio.localhost/"] {
            assert!(super::external(ok), "{ok}");
        }
        for no in ["http://folio.localhost/", "http://Folio.localhost/Notes.md", "http://folio.localhost", "file:///c:/x", "javascript:1"] {
            assert!(!super::external(no), "{no}");
        }
    }
    #[test]
    fn percent_decoding() {
        assert_eq!(super::percent("a%20b%zz%E0%A6%AC%"), "a b%zzব%");
    }
}

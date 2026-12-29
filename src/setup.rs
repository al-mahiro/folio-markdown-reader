//! Installing and removing Folio for the current user, without admin rights.
//! The installer is Folio itself: a copy named "Folio-Setup.exe" offers to install.
use rfd::{MessageButtons, MessageDialog, MessageDialogResult, MessageLevel};
use std::{ffi::c_void, fs, io, os::windows::process::CommandExt, path::{Path, PathBuf}, process::Command, sync::OnceLock};
use windows::{
    core::{Interface, GUID, HRESULT, HSTRING, PCWSTR},
    Win32::{
        Foundation::E_FAIL,
        System::{Com::*, LibraryLoader::*},
        UI::Shell::*,
    },
};
use winreg::{enums::HKEY_CURRENT_USER, RegKey};

const UNINSTALL: &str = "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Folio";

/// Tests set this, so they never touch the real Start menu, desktop or registry entries.
fn test_root() -> Option<PathBuf> {
    std::env::var_os("FOLIO_SETUP_ROOT").map(PathBuf::from)
}

/// A key under HKEY_CURRENT_USER.
pub fn key(path: &str) -> String {
    if test_root().is_some() { format!("Software\\FolioTest\\{path}") } else { path.into() }
}

fn folder(id: &GUID, name: &str) -> io::Result<PathBuf> {
    if let Some(root) = test_root() {
        let p = root.join(name);
        fs::create_dir_all(&p)?;
        return Ok(p);
    }
    unsafe {
        let p = SHGetKnownFolderPath(id, KF_FLAG_CREATE, None)?;
        let s = p.to_string().map_err(io::Error::other);
        CoTaskMemFree(Some(p.0 as _));
        Ok(s?.into())
    }
}

fn home() -> io::Result<PathBuf> {
    Ok(folder(&FOLDERID_UserProgramFiles, "Programs")?.join("Folio"))
}

fn shortcuts() -> io::Result<[PathBuf; 2]> {
    Ok([folder(&FOLDERID_Programs, "Start")?.join("Folio.lnk"), folder(&FOLDERID_Desktop, "Desktop")?.join("Folio.lnk")])
}

fn link() -> windows::core::Result<IShellLinkW> {
    unsafe {
        let _ = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
        CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER)
    }
}

fn write_shortcut(at: &Path, exe: &Path) -> windows::core::Result<()> {
    unsafe {
        let l = link()?;
        l.SetPath(&HSTRING::from(exe))?;
        l.SetWorkingDirectory(&HSTRING::from(exe.parent().unwrap_or(exe)))?;
        l.SetDescription(&HSTRING::from("Read Markdown files"))?;
        l.cast::<IPersistFile>()?.Save(&HSTRING::from(at), true)
    }
}

fn shortcut_target(at: &Path) -> windows::core::Result<PathBuf> {
    unsafe {
        let l = link()?;
        l.cast::<IPersistFile>()?.Load(&HSTRING::from(at), STGM_READ)?;
        let mut buf = [0u16; 1024];
        l.GetPath(&mut buf, std::ptr::null_mut(), 0)?;
        let n = buf.iter().position(|c| *c == 0).unwrap_or(0);
        Ok(String::from_utf16_lossy(&buf[..n]).into())
    }
}

fn same(a: &Path, b: &Path) -> bool {
    a.to_string_lossy().eq_ignore_ascii_case(&b.to_string_lossy())
}

fn install(exe: &Path) -> io::Result<()> {
    let me = std::env::current_exe()?;
    let size = fs::metadata(&me)?.len();
    for at in shortcuts()? {
        write_shortcut(&at, exe)?;
    }
    let (k, _) = RegKey::predef(HKEY_CURRENT_USER).create_subkey(key(UNINSTALL))?;
    for (name, val) in [
        ("DisplayName", "Folio".into()),
        ("DisplayVersion", env!("CARGO_PKG_VERSION").into()),
        ("Publisher", "al-mahiro".into()),
        ("DisplayIcon", exe.display().to_string()),
        ("InstallLocation", exe.parent().unwrap_or(exe).display().to_string()),
        ("UninstallString", format!("\"{}\" --uninstall", exe.display())),
        ("QuietUninstallString", format!("\"{}\" --uninstall --quiet", exe.display())),
    ] as [(&str, String); 7]
    {
        k.set_value(name, &val)?;
    }
    for (name, val) in [("EstimatedSize", (size / 1024) as u32), ("NoModify", 1), ("NoRepair", 1)] {
        k.set_value(name, &val)?;
    }
    crate::api::register(exe)
}

/// Puts the exe in place. Writes beside it first, so a failure never leaves half a file.
fn copy(exe: &Path) -> io::Result<()> {
    fs::create_dir_all(exe.parent().unwrap_or(exe))?;
    let new = exe.with_extension("new");
    fs::copy(std::env::current_exe()?, &new)?;
    fs::rename(&new, exe).inspect_err(|_| drop(fs::remove_file(&new)))
}

fn uninstall(exe: &Path) -> io::Result<()> {
    // Moving the exe comes first: if it can't be removed, everything else stays usable.
    // A running program can't delete itself, but it can move to the temporary folder, which Windows tidies.
    if exe.exists() {
        fs::rename(exe, std::env::temp_dir().join(format!("Folio-removed-{}.exe", std::process::id())))?;
    }
    let _ = fs::remove_dir(exe.parent().unwrap_or(exe)); // only if nothing else is in it
    for at in shortcuts()? {
        if shortcut_target(&at).is_ok_and(|t| same(&t, exe)) {
            let _ = fs::remove_file(at);
        }
    }
    crate::api::unregister(exe);
    let _ = RegKey::predef(HKEY_CURRENT_USER).delete_subkey_all(key(UNINSTALL));
    Ok(())
}

fn ask(text: &str, yes: &str) -> bool {
    let r = MessageDialog::new()
        .set_title("Folio")
        .set_description(text)
        .set_buttons(MessageButtons::OkCancelCustom(yes.into(), "Cancel".into()))
        .show();
    matches!(r, MessageDialogResult::Ok) || matches!(r, MessageDialogResult::Custom(c) if c == yes)
}

fn tell(level: MessageLevel, text: &str) {
    MessageDialog::new().set_title("Folio").set_level(level).set_description(text).show();
}

/// Handles installing and removing. Returns an exit code when that is what this launch was for.
pub fn run() -> Option<i32> {
    let args: Vec<String> = std::env::args_os().skip(1).map(|a| a.to_string_lossy().into_owned()).collect();
    let has = |f: &str| args.iter().any(|a| a == f);
    let me = std::env::current_exe().ok()?;
    let named = me.file_name()?.to_string_lossy().to_lowercase().starts_with("folio-setup");
    let (quiet, remove) = (has("--quiet"), has("--uninstall"));
    if !remove && !named && !has("--install") {
        return None;
    }
    let exe = match home() {
        Ok(h) => h.join("Folio.exe"),
        Err(e) => {
            if !quiet {
                tell(MessageLevel::Error, &format!("Folio couldn't find your programs folder.\n\n{e}"));
            }
            return Some(1);
        }
    };
    let question = if remove {
        "Remove Folio from this PC?\n\nYour Markdown files and Folio's settings are kept."
    } else if exe.exists() {
        "Update Folio?\n\nYour settings and open tabs are kept."
    } else {
        "Install Folio?\n\nIt's added to your Start menu and desktop, for you only. You can remove it any time in Windows Settings, under Apps."
    };
    if !quiet && !ask(question, if remove { "Remove" } else { "Install" }) {
        return Some(2);
    }
    loop {
        let r = if remove { uninstall(&exe) } else { copy(&exe).and_then(|_| install(&exe)) };
        let Err(e) = r else { break };
        // 5 and 32: Windows won't replace a program while it is running.
        let open = matches!(e.raw_os_error(), Some(5 | 32));
        if quiet {
            return Some(1);
        }
        if open && ask("Folio is still open.\n\nClose it, then try again.", "Try again") {
            continue;
        }
        if !open {
            tell(MessageLevel::Error, &format!("That didn't work.\n\n{e}"));
        }
        return Some(1);
    }
    if !quiet {
        if remove {
            tell(MessageLevel::Info, "Folio has been removed.");
        } else {
            const DETACHED_PROCESS: u32 = 8;
            let _ = Command::new(&exe).creation_flags(DETACHED_PROCESS).spawn();
        }
    }
    Some(0)
}

static LOADER: &[u8] = include_bytes!("../assets/WebView2Loader.dll");
type Create = unsafe extern "system" fn(PCWSTR, PCWSTR, *mut c_void, *mut c_void) -> HRESULT;

fn loader() -> Option<Create> {
    let dir = crate::api::data_dir().join("runtime");
    let dll = dir.join("WebView2Loader.dll");
    if fs::read(&dll).ok().as_deref() != Some(LOADER) {
        fs::create_dir_all(&dir).ok()?;
        fs::write(&dll, LOADER).ok()?;
    }
    unsafe {
        let m = LoadLibraryExW(&HSTRING::from(dll.as_path()), None, LOAD_WITH_ALTERED_SEARCH_PATH).ok()?;
        let f = GetProcAddress(m, windows::core::s!("CreateCoreWebView2EnvironmentWithOptions"))?;
        Some(std::mem::transmute::<unsafe extern "system" fn() -> isize, Create>(f))
    }
}

/// Stands in for the function normally imported from WebView2Loader.dll, so that Folio is a
/// single file: Microsoft's loader travels inside the exe and is unpacked when first needed.
#[no_mangle]
unsafe extern "system" fn CreateCoreWebView2EnvironmentWithOptions(folder: PCWSTR, data: PCWSTR, options: *mut c_void, done: *mut c_void) -> HRESULT {
    static F: OnceLock<Option<Create>> = OnceLock::new();
    match F.get_or_init(loader) {
        Some(f) => f(folder, data, options, done),
        None => E_FAIL,
    }
}

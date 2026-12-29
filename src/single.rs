//! One Folio window at a time: a second launch hands its file to the first, which opens it in a tab.
use std::{
    fs::File,
    io::{Read, Write},
    os::windows::io::FromRawHandle,
    path::Path,
    time::Duration,
};
use windows::{
    core::HSTRING,
    Win32::{
        Foundation::HANDLE,
        Storage::FileSystem::{FILE_FLAGS_AND_ATTRIBUTES, FILE_FLAG_FIRST_PIPE_INSTANCE, PIPE_ACCESS_INBOUND},
        System::Pipes::*,
        UI::WindowsAndMessaging::{AllowSetForegroundWindow, ASFW_ANY},
    },
};

pub struct First {
    name: String,
    pipe: HANDLE,
}
// The handle is only ever used by the one thread that owns `First`.
unsafe impl Send for First {}

fn pipe(name: &str, first: bool) -> Option<HANDLE> {
    let mode = PIPE_ACCESS_INBOUND.0 | if first { FILE_FLAG_FIRST_PIPE_INSTANCE.0 } else { 0 };
    let kind = PIPE_TYPE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS;
    let h = unsafe { CreateNamedPipeW(&HSTRING::from(name), FILE_FLAGS_AND_ATTRIBUTES(mode), kind, PIPE_UNLIMITED_INSTANCES, 0, 65536, 0, None) };
    (!h.is_invalid()).then_some(h)
}

/// Returns `None` when another window took the file, so this process should end.
pub fn claim(data: &Path, file: Option<&Path>) -> Option<Option<First>> {
    let mut id = std::hash::DefaultHasher::new();
    std::hash::Hash::hash(&data.to_string_lossy().to_lowercase(), &mut id);
    let name = format!("\\\\.\\pipe\\folio-{:016x}", std::hash::Hasher::finish(&id));
    if let Some(pipe) = pipe(&name, true) {
        return Some(Some(First { name, pipe }));
    }
    for _ in 0..40 {
        if let Ok(mut f) = File::options().write(true).open(&name) {
            let _ = unsafe { AllowSetForegroundWindow(ASFW_ANY) };
            let msg = file.map(|p| p.to_string_lossy().into_owned()).unwrap_or_default();
            if f.write_all(msg.as_bytes()).is_ok() {
                return None;
            }
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    Some(None) // the other window isn't answering; carry on as a separate one
}

impl First {
    pub fn listen(self, got: impl Fn(String) + Send + 'static) {
        std::thread::spawn(move || {
            let First { name, pipe: mut current } = { self };
            loop {
                // An error here can also mean the caller connected first, which is fine.
                let _ = unsafe { ConnectNamedPipe(current, None) };
                let mut f = unsafe { File::from_raw_handle(current.0 as _) };
                let next = pipe(&name, false);
                let mut msg = Vec::new();
                if (&mut f).take(65536).read_to_end(&mut msg).is_ok() {
                    got(String::from_utf8_lossy(&msg).into_owned());
                }
                match next {
                    Some(p) => current = p,
                    None => return,
                }
            }
        });
    }
}

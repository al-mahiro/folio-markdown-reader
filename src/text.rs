//! Reading and writing text without changing a file's encoding or line endings.
use std::{fs, io, path::Path, time::UNIX_EPOCH};

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Enc {
    Utf8,
    Utf8Bom,
    Utf16Le,
    Utf16Be,
    Ansi,
}
pub struct Doc {
    pub text: String, // always uses \n
    pub enc: Enc,
    pub crlf: bool,
}

pub fn decode(b: &[u8]) -> Result<Doc, String> {
    let (s, enc) = if let Some(r) = b.strip_prefix(&[0xEF, 0xBB, 0xBF]) {
        (String::from_utf8_lossy(r).into_owned(), Enc::Utf8Bom)
    } else if let Some(r) = b.strip_prefix(&[0xFF, 0xFE]) {
        (encoding_rs::UTF_16LE.decode_without_bom_handling(r).0.into_owned(), Enc::Utf16Le)
    } else if let Some(r) = b.strip_prefix(&[0xFE, 0xFF]) {
        (encoding_rs::UTF_16BE.decode_without_bom_handling(r).0.into_owned(), Enc::Utf16Be)
    } else if b.contains(&0) {
        return Err("This doesn't look like a text file.".into());
    } else {
        match std::str::from_utf8(b) {
            Ok(s) => (s.to_owned(), Enc::Utf8),
            Err(_) => (encoding_rs::WINDOWS_1252.decode_without_bom_handling(b).0.into_owned(), Enc::Ansi),
        }
    };
    let crlf = s.matches("\r\n").count() * 2 > s.matches('\n').count();
    let text = s.replace("\r\n", "\n").replace('\r', "\n");
    Ok(Doc { text, enc, crlf })
}

pub fn encode(text: &str, enc: Enc, crlf: bool) -> Vec<u8> {
    let mut s = text.replace("\r\n", "\n");
    if crlf {
        s = s.replace('\n', "\r\n");
    }
    match enc {
        // Old single-byte files are upgraded to UTF-8, which can hold anything typed.
        Enc::Utf8 | Enc::Ansi => s.into_bytes(),
        Enc::Utf8Bom => [&[0xEF, 0xBB, 0xBF], s.as_bytes()].concat(),
        Enc::Utf16Le => [0xFF, 0xFE].into_iter().chain(s.encode_utf16().flat_map(u16::to_le_bytes)).collect(),
        Enc::Utf16Be => [0xFE, 0xFF].into_iter().chain(s.encode_utf16().flat_map(u16::to_be_bytes)).collect(),
    }
}

/// Changes whenever the file on disk changes.
pub fn stamp(p: &Path) -> io::Result<String> {
    let m = fs::metadata(p)?;
    let t = m.modified()?.duration_since(UNIX_EPOCH).unwrap_or_default().as_nanos();
    Ok(format!("{t}-{}", m.len()))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn round_trips() {
        for enc in [Enc::Utf8, Enc::Utf8Bom, Enc::Utf16Le, Enc::Utf16Be] {
            for crlf in [false, true] {
                let bytes = encode("# Hi বাংলা\nline — two\n", enc, crlf);
                let d = decode(&bytes).unwrap();
                assert_eq!((d.enc, d.crlf, d.text.as_str()), (enc, crlf, "# Hi বাংলা\nline — two\n"));
                assert_eq!(encode(&d.text, d.enc, d.crlf), bytes);
            }
        }
        assert_eq!(decode(b"caf\xe9 \x93q\x94").unwrap().text, "café “q”");
        assert!(decode(b"PK\0\x01").is_err());
    }
}

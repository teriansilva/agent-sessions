//! The PE overlay contains exactly two files. Lengths and digests are part
//! of the compiled stub. In dev builds they protect against corruption only.
use sha2::{Digest, Sha256};
use std::io::{self, Read, Seek, SeekFrom, Write};

pub const APP: &str = "BattleLabApp.exe";
pub const IMAGE: &str = "BattleLab.tar.gz";

fn extract<R: Read, W: Write>(
    reader: &mut R,
    dest: &mut W,
    size: u64,
    digest: &str,
) -> io::Result<()> {
    let mut sha = Sha256::new();
    let mut buffer = [0; 65536];
    let mut left = size;
    while left > 0 {
        let n = left.min(buffer.len() as u64) as usize;
        reader.read_exact(&mut buffer[..n])?;
        sha.update(&buffer[..n]);
        dest.write_all(&buffer[..n])?;
        left -= n as u64;
    }
    let hex = sha
        .finalize()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect::<String>();
    if hex != digest {
        return Err(io::Error::other("Payload verification failed"));
    }
    Ok(())
}
pub fn unpack(dir: &std::path::Path) -> io::Result<()> {
    let sizes = option_env!("BL_SIZES")
        .unwrap_or("")
        .split(',')
        .map(str::parse::<u64>)
        .collect::<Result<Vec<_>, _>>()
        .map_err(io::Error::other)?;
    if sizes.len() != 2 || sizes.iter().any(|&v| v == 0 || v > 3_000_000_000) {
        return Err(io::Error::other("Missing payload"));
    }
    let mut input = std::fs::File::open(std::env::current_exe()?)?;
    input.seek(SeekFrom::End(-((sizes[0] + sizes[1]) as i64)))?;
    for (name, size, digest) in [
        (APP, sizes[0], option_env!("BL_APP_SHA")),
        (IMAGE, sizes[1], option_env!("BL_IMAGE_SHA")),
    ] {
        let mut dest = std::fs::File::create_new(dir.join(name))?;
        extract(&mut input, &mut dest, size, digest.unwrap_or(""))?;
        dest.sync_all()?;
        drop(dest);
        let key = battlelab_verify::PUBLIC_KEY.trim();
        let sig = if name == APP {
            option_env!("BL_APP_SIG")
        } else {
            option_env!("BL_IMAGE_SIG")
        };
        if !key.is_empty() || sig.is_some() || option_env!("BL_SIGNED_CUT").is_some() {
            let bytes = std::fs::read(dir.join(name))?;
            battlelab_verify::verify(
                key,
                sig.unwrap_or(""),
                &bytes,
                name,
                env!("CARGO_PKG_VERSION"),
                None,
            )
            .map_err(io::Error::other)?;
        }
    }
    Ok(())
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn exact_bytes_only() {
        let hash = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
        for (src, ok) in [("abc", true), ("abd", false), ("ab", false)] {
            let mut out = vec![];
            assert_eq!(extract(&mut src.as_bytes(), &mut out, 3, hash).is_ok(), ok);
        }
    }
}

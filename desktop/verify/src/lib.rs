//! Use the same signatures as Tauri's updater. Bind each file to its role as
//! well as its version so an authenticated image can never replace an EXE.
use base64::{engine::general_purpose::STANDARD, Engine};
use minisign_verify::{PublicKey, Signature};
use semver::Version;
// An empty trust root is a dev build. A publishable cut must provide a
// reviewed public key in this file, never a key supplied by the feed.
pub const PUBLIC_KEY: &str = include_str!("../../update.pub");
fn decode(s: &str) -> Option<String> {
    String::from_utf8(STANDARD.decode(s.trim()).ok()?).ok()
}
pub fn verify(
    key: &str,
    encoded: &str,
    bytes: &[u8],
    name: &str,
    version: &str,
    installed: Option<&str>,
) -> Result<(), &'static str> {
    let target = Version::parse(version).map_err(|_| "invalid version")?;
    if !target.pre.is_empty() || !target.build.is_empty() {
        return Err("only stable versions are allowed");
    }
    if let Some(old) = installed {
        if target <= Version::parse(old).map_err(|_| "invalid installed version")? {
            return Err("version must increase");
        }
    }
    let public = PublicKey::decode(&decode(key).ok_or("missing trust root")?)
        .map_err(|_| "invalid trust root")?;
    let signature = Signature::decode(&decode(encoded).ok_or("missing signature")?)
        .map_err(|_| "invalid signature")?;
    public
        .verify(bytes, &signature, false)
        .map_err(|_| "authentication failed")?;
    let comment = signature.trusted_comment();
    let exact = |prefix: &str, value: &str| {
        comment
            .split('\t')
            .filter_map(|s| s.strip_prefix(prefix))
            .eq([value])
    };
    if !exact("version:", version) || !exact("file:", name) {
        return Err("wrong or unsigned version or role");
    }
    Ok(())
}
#[cfg(test)]
mod tests {
    use super::*;
    use minisign::{sign, KeyPair};
    const APP: &str = "BattleLabApp.exe";
    const BYTES: &[u8] = b"installer";
    fn keys() -> (KeyPair, String) {
        let key = KeyPair::generate_unencrypted_keypair().unwrap();
        let public = STANDARD.encode(key.pk.to_box().unwrap().to_bytes());
        (key, public)
    }
    fn signed(key: &KeyPair, extra: &str) -> String {
        let comment = format!("timestamp:1234\tfile:{APP}{extra}");
        let signature = sign(Some(&key.pk), &key.sk, BYTES, Some(&comment), None).unwrap();
        STANDARD.encode(signature.to_bytes())
    }
    #[test]
    fn current_to_next() {
        let (key, pk) = keys();
        let sig = signed(&key, "\tversion:1.0.1");
        verify(&pk, &sig, BYTES, APP, "1.0.1", Some("1.0.0")).unwrap();
        verify(&pk, &sig, BYTES, APP, "1.0.1", None).unwrap();
    }
    #[test]
    fn tampered_wrong_key_and_wrong_role() {
        let (key, pk) = keys();
        let (_, wrong) = keys();
        let sig = signed(&key, "\tversion:1.0.1");
        for (root, data, name) in [
            (&pk, &b"changed"[..], APP),
            (&wrong, BYTES, APP),
            (&pk, BYTES, "BattleLab.tar.gz"),
        ] {
            assert!(verify(root, &sig, data, name, "1.0.1", None).is_err());
        }
    }
    #[test]
    fn old_equal_inflated_and_unversioned() {
        let (key, pk) = keys();
        for (suffix, feed) in [
            ("\tversion:0.9.9", "0.9.9"),
            ("\tversion:1.0.0", "1.0.0"),
            ("\tversion:0.9.9", "9.0.0"),
            ("", "1.0.1"),
            ("\tversion:1.0.1\tversion:0.9.9", "1.0.1"),
        ] {
            assert!(verify(&pk, &signed(&key, suffix), BYTES, APP, feed, Some("1.0.0")).is_err());
        }
    }
}

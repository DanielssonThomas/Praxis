use std::{env, fs, path::PathBuf};
use minisign_verify::{PublicKey, Signature};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut args = env::args_os().skip(1);
    let key = PathBuf::from(args.next().ok_or("public key path required")?);
    let signature = PathBuf::from(args.next().ok_or("signature path required")?);
    let artifact = PathBuf::from(args.next().ok_or("installer path required")?);
    let expected = args.next().ok_or("expected version required")?;
    let expected = expected.to_str().ok_or("version is not Unicode")?;
    let key = PublicKey::decode(&fs::read_to_string(key)?)?;
    let signature = Signature::decode(&fs::read_to_string(signature)?)?;
    key.verify(&fs::read(artifact)?, &signature, true)?;
    let signed = signature.trusted_comment().split('\t').find_map(|field| field.strip_prefix("version:"));
    if signed != Some(expected) {
        return Err("The verified updater signature did not bind the offered version".into());
    }
    Ok(())
}

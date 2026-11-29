use sha2::{Digest, Sha256};
use std::fs::{self, File};
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use tempfile::NamedTempFile;

pub(crate) fn stage_node(source: &Path, directory: &Path) -> io::Result<PathBuf> {
    let expected = checksum(source)?;
    let target = directory.join(format!("node-{expected}.exe"));
    match checksum(&target) {
        Ok(actual) if actual == expected => return Ok(target),
        Ok(_) => return Err(invalid_runtime()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) => return Err(error),
    }

    fs::create_dir_all(directory)?;
    let mut staging = NamedTempFile::new_in(directory)?;
    io::copy(&mut File::open(source)?, staging.as_file_mut())?;
    if checksum(staging.path())? != expected {
        return Err(invalid_runtime());
    }
    if let Err(error) = staging.persist_noclobber(&target) {
        if error.error.kind() != io::ErrorKind::AlreadyExists {
            return Err(error.error);
        }
        if checksum(&target)? != expected {
            return Err(invalid_runtime());
        }
    }
    Ok(target)
}

fn checksum(path: &Path) -> io::Result<String> {
    let mut file = File::open(path)?;
    let mut digest = Sha256::new();
    let mut buffer = [0; 64 * 1024];
    loop {
        let read = file.read(&mut buffer)?;
        if read == 0 {
            return Ok(format!("{:x}", digest.finalize()));
        }
        digest.update(&buffer[..read]);
    }
}

fn invalid_runtime() -> io::Error {
    io::Error::new(
        io::ErrorKind::InvalidData,
        "The staged Node.js runtime does not match the bundle.",
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stage_node_preserves_previous_versions_and_reuses_matching_bytes() {
        let root = tempfile::tempdir().unwrap();
        let source = root.path().join("node.exe");
        let directory = root.path().join("runtime");
        fs::write(&source, "first bundled runtime").unwrap();
        let first = stage_node(&source, &directory).unwrap();
        assert_eq!(stage_node(&source, &directory).unwrap(), first);

        fs::write(&source, "next bundled runtime").unwrap();
        let next = stage_node(&source, &directory).unwrap();
        assert_ne!(next, first);
        assert_eq!(fs::read_to_string(first).unwrap(), "first bundled runtime");
        fs::write(next, "changed copy").unwrap();
        assert_eq!(
            stage_node(&source, &directory).unwrap_err().kind(),
            io::ErrorKind::InvalidData
        );
    }
}

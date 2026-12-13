//! A permission preflight only. Never launch a process, create a file, or change a descriptor.
use super::ffi::{
    FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT,
    READ_CONTROL, WRITE_DAC, WRITE_OWNER,
};
use serde::Deserialize;
use std::fs::{self, OpenOptions};
use std::io::ErrorKind;
use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Component, Path, PathBuf, Prefix};

#[derive(Deserialize)]
pub(crate) struct ProbeParams {
    cwd: PathBuf,
}

#[link(name = "kernel32")]
extern "system" {
    fn GetDriveTypeW(root: *const u16) -> u32;
}

fn local_directory(path: &Path) -> bool {
    let mut components = path.components();
    let Some(Component::Prefix(prefix)) = components.next() else {
        return false;
    };
    let Prefix::Disk(letter) = prefix.kind() else {
        return false;
    };
    if components.next() != Some(Component::RootDir) {
        return false;
    }
    const DRIVE_FIXED: u32 = 3;
    let root = [letter as u16, b':' as u16, b'\\' as u16, 0];
    if unsafe { GetDriveTypeW(root.as_ptr()) } != DRIVE_FIXED {
        return false;
    }
    // Stop at links and mount points before inspecting their children.
    let mut dir = PathBuf::from(prefix.as_os_str());
    dir.push(r"\");
    for component in components {
        let Component::Normal(name) = component else {
            return false;
        };
        dir.push(name);
        let Ok(meta) = fs::symlink_metadata(&dir) else {
            return false;
        };
        if !meta.is_dir() || meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return false;
        }
    }
    dir.parent().is_some()
}

pub(crate) fn probe(params: ProbeParams) -> &'static str {
    if !local_directory(&params.cwd) {
        return "unknown";
    }
    // Same rights as the two directory handles in acl.rs. Success cannot
    // establish that labels can be applied or that a child file is writable.
    match OpenOptions::new()
        .access_mode(READ_CONTROL | WRITE_DAC | WRITE_OWNER)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(params.cwd)
    {
        Ok(handle) => match handle.metadata() {
            Ok(meta)
                if meta.is_dir() && meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT == 0 =>
            {
                "ready"
            }
            _ => "unknown",
        },
        Err(err) if err.kind() == ErrorKind::PermissionDenied => "limited",
        Err(_) => "unknown",
    }
}

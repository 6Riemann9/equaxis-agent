use super::ffi::{CloseHandle, CopySid, FreeSid, GetLastError, GetLengthSid, IsValidSid};
use std::ffi::{c_void, OsStr};
use std::os::windows::ffi::OsStrExt;
use std::ptr;

pub(super) fn to_wide_z(text: &str) -> Vec<u16> {
    OsStr::new(text).encode_wide().chain(Some(0)).collect()
}

pub(super) struct OwnedHandle(pub(super) *mut c_void);

// Win32 kernel HANDLE ownership transfer across threads is safe when protected by Drop/mutex
unsafe impl Send for OwnedHandle {}

impl OwnedHandle {
    pub(super) fn raw(&self) -> *mut c_void {
        self.0
    }

    pub(super) fn is_valid(&self) -> bool {
        !self.0.is_null() && self.0 != (-1isize as *mut c_void)
    }
}

impl Drop for OwnedHandle {
    fn drop(&mut self) {
        if self.is_valid() {
            unsafe {
                CloseHandle(self.0);
            }
            self.0 = ptr::null_mut();
        }
    }
}

pub(super) struct OwnedSid(pub(super) *mut c_void);

impl OwnedSid {
    pub(super) fn raw(&self) -> *mut c_void {
        self.0
    }
}

impl Drop for OwnedSid {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                FreeSid(self.0);
            }
            self.0 = ptr::null_mut();
        }
    }
}

pub(super) struct AlignedSid(Vec<u32>);

impl AlignedSid {
    pub(super) fn from_raw(sid: *mut c_void) -> Result<Self, String> {
        if sid.is_null() || unsafe { IsValidSid(sid) } == 0 {
            return Err("Invalid SID".to_string());
        }
        let len = unsafe { GetLengthSid(sid) } as usize;
        let mut words = vec![0u32; len.div_ceil(4)];
        let ok = unsafe { CopySid(len as u32, words.as_mut_ptr() as *mut c_void, sid) };
        if ok == 0 {
            return Err(format!("CopySid failed (win32={})", unsafe {
                GetLastError()
            }));
        }
        Ok(Self(words))
    }

    pub(super) fn as_ptr(&self) -> *mut c_void {
        self.0.as_ptr() as *mut c_void
    }
}

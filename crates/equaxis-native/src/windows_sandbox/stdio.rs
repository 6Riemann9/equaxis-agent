use super::ffi::{
    CreateFileW, CreatePipe, DeleteProcThreadAttributeList, GetLastError,
    InitializeProcThreadAttributeList, MultiByteToWideChar, ReadFile, SecurityAttributes,
    SecurityCapabilities, SetHandleInformation, UpdateProcThreadAttribute, CP_OEMCP,
    FILE_SHARE_READ, FILE_SHARE_WRITE, GENERIC_READ, HANDLE_FLAG_INHERIT, MAX_CAPTURE_BYTES,
    OPEN_EXISTING, PROC_THREAD_ATTRIBUTE_HANDLE_LIST, PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES,
};
use super::handles::{to_wide_z, OwnedHandle};
use super::types::{truncate_utf8_boundary, SandboxDataPayload, SandboxEvent, SandboxEventSink};
use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use std::collections::{BTreeMap, HashMap};
use std::ffi::{c_void, OsStr};
use std::os::windows::ffi::OsStrExt;
use std::ptr;

fn quote_win_arg(arg: &str) -> String {
    if !arg.is_empty() && !arg.chars().any(|c| c == ' ' || c == '\t' || c == '"') {
        return arg.to_string();
    }
    let mut out = String::from("\"");
    let mut backslashes: usize = 0;
    for ch in arg.chars() {
        if ch == '\\' {
            backslashes += 1;
        } else if ch == '"' {
            out.push_str(&"\\".repeat(backslashes * 2 + 1));
            out.push('"');
            backslashes = 0;
        } else {
            if backslashes > 0 {
                out.push_str(&"\\".repeat(backslashes));
                backslashes = 0;
            }
            out.push(ch);
        }
    }
    if backslashes > 0 {
        out.push_str(&"\\".repeat(backslashes * 2));
    }
    out.push('"');
    out
}

pub(super) fn build_command_line(command: &str, args: &[String]) -> Vec<u16> {
    let mut parts = Vec::with_capacity(1 + args.len());
    parts.push(quote_win_arg(command));
    for a in args {
        parts.push(quote_win_arg(a));
    }
    to_wide_z(&parts.join(" "))
}

pub(super) fn build_env_block(env_map: &HashMap<String, String>) -> Vec<u16> {
    let mut sorted: BTreeMap<String, (String, String)> = BTreeMap::new();
    for (k, v) in env_map {
        if k.is_empty() || k.contains('=') || k.contains('\0') || v.contains('\0') {
            continue;
        }
        sorted.insert(k.to_ascii_uppercase(), (k.clone(), v.clone()));
    }
    if !sorted.contains_key("SYSTEMROOT") {
        if let Ok(sr) = std::env::var("SystemRoot") {
            sorted.insert("SYSTEMROOT".to_string(), ("SystemRoot".to_string(), sr));
        }
    }
    let mut block: Vec<u16> = Vec::new();
    for (_, (k, v)) in sorted {
        block.extend(OsStr::new(&k).encode_wide());
        block.push('=' as u16);
        block.extend(OsStr::new(&v).encode_wide());
        block.push(0);
    }
    block.push(0);
    block
}

/// 解码 Windows 子进程标准输出/错误流：优先保留合法 UTF-8，否则按系统 OEM 代码页（如 CP936/CP437）转换为 UTF-16 后再编码为 UTF-8，避免中文报错（如"拒绝访问"）变成 U+FFFD。
pub(super) fn decode_windows_output(bytes: &[u8]) -> String {
    if bytes.is_empty() {
        return String::new();
    }
    if let Ok(text) = std::str::from_utf8(bytes) {
        return text.to_string();
    }
    if let Ok(len) = i32::try_from(bytes.len()) {
        let needed =
            unsafe { MultiByteToWideChar(CP_OEMCP, 0, bytes.as_ptr(), len, ptr::null_mut(), 0) };
        if needed > 0 {
            let mut wide = vec![0u16; needed as usize];
            let written = unsafe {
                MultiByteToWideChar(CP_OEMCP, 0, bytes.as_ptr(), len, wide.as_mut_ptr(), needed)
            };
            if written > 0 {
                return String::from_utf16_lossy(&wide[..written as usize]);
            }
        }
    }
    String::from_utf8_lossy(bytes).to_string()
}

pub(super) fn read_pipe_to_sink(
    pipe: OwnedHandle,
    run_id: String,
    stream_name: &'static str,
    sink: SandboxEventSink,
) -> String {
    let mut buf = [0u8; 8192];
    let mut captured = Vec::<u8>::new();
    loop {
        let mut bytes_read: u32 = 0;
        let ok = unsafe {
            ReadFile(
                pipe.raw(),
                buf.as_mut_ptr(),
                buf.len() as u32,
                &mut bytes_read,
                ptr::null_mut(),
            )
        };
        if ok == 0 || bytes_read == 0 {
            break;
        }
        let slice = &buf[..bytes_read as usize];
        if captured.len() < MAX_CAPTURE_BYTES {
            let remaining = MAX_CAPTURE_BYTES - captured.len();
            captured.extend_from_slice(&slice[..slice.len().min(remaining)]);
        }
        sink(SandboxEvent::Data(SandboxDataPayload {
            run_id: run_id.clone(),
            stream: stream_name.to_string(),
            data_base64: BASE64.encode(slice),
        }));
    }
    decode_windows_output(truncate_utf8_boundary(&captured, MAX_CAPTURE_BYTES))
}

pub(super) struct ProcThreadAttrList {
    buf: Vec<u8>,
    pub(super) initialized: bool,
}

impl ProcThreadAttrList {
    pub(super) fn new(
        inherit_handles: &[*mut c_void],
        security_caps: Option<&SecurityCapabilities>,
    ) -> Self {
        let attr_count: u32 = if security_caps.is_some() { 2 } else { 1 };
        let mut attr_size: usize = 0;
        unsafe {
            InitializeProcThreadAttributeList(ptr::null_mut(), attr_count, 0, &mut attr_size);
        }
        if attr_size == 0 {
            return Self {
                buf: Vec::new(),
                initialized: false,
            };
        }
        let mut buf = vec![0u8; attr_size];
        let attr_ptr = buf.as_mut_ptr() as *mut c_void;
        if unsafe { InitializeProcThreadAttributeList(attr_ptr, attr_count, 0, &mut attr_size) }
            == 0
        {
            return Self {
                buf: Vec::new(),
                initialized: false,
            };
        }
        if unsafe {
            UpdateProcThreadAttribute(
                attr_ptr,
                0,
                PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
                inherit_handles.as_ptr() as *const c_void,
                std::mem::size_of_val(inherit_handles),
                ptr::null_mut(),
                ptr::null_mut(),
            )
        } == 0
        {
            unsafe {
                DeleteProcThreadAttributeList(attr_ptr);
            }
            return Self {
                buf: Vec::new(),
                initialized: false,
            };
        }
        if let Some(caps) = security_caps {
            if unsafe {
                UpdateProcThreadAttribute(
                    attr_ptr,
                    0,
                    PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES,
                    caps as *const SecurityCapabilities as *const c_void,
                    std::mem::size_of::<SecurityCapabilities>(),
                    ptr::null_mut(),
                    ptr::null_mut(),
                )
            } == 0
            {
                unsafe {
                    DeleteProcThreadAttributeList(attr_ptr);
                }
                return Self {
                    buf: Vec::new(),
                    initialized: false,
                };
            }
        }
        Self {
            buf,
            initialized: true,
        }
    }

    pub(super) fn as_ptr(&mut self) -> *mut c_void {
        if self.initialized {
            self.buf.as_mut_ptr() as *mut c_void
        } else {
            ptr::null_mut()
        }
    }
}

impl Drop for ProcThreadAttrList {
    fn drop(&mut self) {
        if self.initialized && !self.buf.is_empty() {
            unsafe {
                DeleteProcThreadAttributeList(self.buf.as_mut_ptr() as *mut c_void);
            }
            self.initialized = false;
        }
    }
}

pub(super) struct StdioPipes {
    pub(super) stdout_read: OwnedHandle,
    pub(super) stdout_write: OwnedHandle,
    pub(super) stderr_read: OwnedHandle,
    pub(super) stderr_write: OwnedHandle,
    pub(super) nul_handle: OwnedHandle,
}

pub(super) fn create_stdio_pipes() -> Result<StdioPipes, String> {
    let sa_inherit = SecurityAttributes {
        n_length: std::mem::size_of::<SecurityAttributes>() as u32,
        lp_security_descriptor: ptr::null_mut(),
        b_inherit_handle: 1,
    };
    let (mut out_r, mut out_w) = (ptr::null_mut(), ptr::null_mut());
    let (mut err_r, mut err_w) = (ptr::null_mut(), ptr::null_mut());
    if unsafe { CreatePipe(&mut out_r, &mut out_w, &sa_inherit, 0) } == 0
        || unsafe { CreatePipe(&mut err_r, &mut err_w, &sa_inherit, 0) } == 0
    {
        return Err(format!("CreatePipe failed (win32={})", unsafe {
            GetLastError()
        }));
    }
    let stdout_read = OwnedHandle(out_r);
    let stdout_write = OwnedHandle(out_w);
    let stderr_read = OwnedHandle(err_r);
    let stderr_write = OwnedHandle(err_w);

    unsafe {
        SetHandleInformation(stdout_read.raw(), HANDLE_FLAG_INHERIT, 0);
        SetHandleInformation(stderr_read.raw(), HANDLE_FLAG_INHERIT, 0);
    }

    let nul_name = to_wide_z("NUL");
    let nul_raw = unsafe {
        CreateFileW(
            nul_name.as_ptr(),
            GENERIC_READ,
            FILE_SHARE_READ | FILE_SHARE_WRITE,
            &sa_inherit,
            OPEN_EXISTING,
            0,
            ptr::null_mut(),
        )
    };
    Ok(StdioPipes {
        stdout_read,
        stdout_write,
        stderr_read,
        stderr_write,
        nul_handle: OwnedHandle(nul_raw),
    })
}

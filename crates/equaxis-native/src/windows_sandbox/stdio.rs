use super::ffi::{
    CreateFileW, CreatePipe, DeleteProcThreadAttributeList, GetLastError,
    InitializeProcThreadAttributeList, IsDBCSLeadByteEx, MultiByteToWideChar, ReadFile,
    SecurityAttributes, SecurityCapabilities, SetHandleInformation, UpdateProcThreadAttribute,
    CP_OEMCP, FILE_SHARE_READ, FILE_SHARE_WRITE, GENERIC_READ, HANDLE_FLAG_INHERIT,
    MAX_CAPTURE_BYTES, OPEN_EXISTING, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
    PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES,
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

fn oem_bytes_to_string(bytes: &[u8]) -> String {
    if bytes.is_empty() {
        return String::new();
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

/// 解码 Windows 子进程标准输出/错误流：优先保留合法 UTF-8，否则按系统 OEM 代码页（如 CP936/CP437）转换为 UTF-16 后再编码为 UTF-8，避免中文报错（如"拒绝访问"）变成 U+FFFD。
pub(super) fn decode_windows_output(bytes: &[u8]) -> String {
    if bytes.is_empty() {
        return String::new();
    }
    if let Ok(text) = std::str::from_utf8(bytes) {
        return text.to_string();
    }
    oem_bytes_to_string(bytes)
}

/// 增量流式解码器：按行与编码边界实时把子进程 stdout/stderr 转为合法 UTF-8，
/// 妥善缓存跨 ReadFile 缓冲区边界截断的不完整 UTF-8 与 GBK/DBCS 多字节字符，避免实时流产生 U+FFFD 或错解（如 `位` 误作 `λ`、`效` 误作 `Ч`）。
pub(super) struct StreamingOutputDecoder {
    pending: Vec<u8>,
    seen_oem: bool,
    line_is_oem: bool,
}

fn contains_only_ascii_or_2byte_utf8(bytes: &[u8]) -> bool {
    let mut has_non_ascii = false;
    let mut has_3_or_4_byte = false;
    for &b in bytes {
        if b >= 0x80 {
            has_non_ascii = true;
            if b >= 0xE0 {
                has_3_or_4_byte = true;
                break;
            }
        }
    }
    has_non_ascii && !has_3_or_4_byte
}

impl StreamingOutputDecoder {
    pub(super) fn new() -> Self {
        Self {
            pending: Vec::new(),
            seen_oem: false,
            line_is_oem: false,
        }
    }

    fn drain_oem_prefix(&mut self) -> String {
        let mut i = 0usize;
        while i < self.pending.len() {
            let b = self.pending[i];
            if b < 0x80 {
                i += 1;
                continue;
            }
            let is_lead = unsafe { IsDBCSLeadByteEx(CP_OEMCP, b) } != 0;
            if is_lead {
                if i + 1 < self.pending.len() {
                    i += 2;
                } else {
                    // 末尾悬停的 DBCS 首字节留待下一个 chunk 补全尾字节
                    break;
                }
            } else {
                i += 1;
            }
        }
        if i == 0 {
            return String::new();
        }
        let text = oem_bytes_to_string(&self.pending[..i]);
        self.pending.drain(..i);
        text
    }

    pub(super) fn push(&mut self, chunk: &[u8]) -> String {
        if !chunk.is_empty() {
            self.pending.extend_from_slice(chunk);
        }
        let mut out = String::new();

        // 1. 先按明确行边界 `\n`（0x0A 绝不会作为 UTF-8 续字节或 DBCS 尾字节）逐行判定 UTF-8 vs OEM
        while let Some(nl_pos) = self.pending.iter().position(|&b| b == b'\n') {
            let decoded_line = {
                let line = &self.pending[..=nl_pos];
                if self.line_is_oem {
                    self.seen_oem = true;
                    oem_bytes_to_string(line)
                } else {
                    match std::str::from_utf8(line) {
                        Ok(text) if !(self.seen_oem && contains_only_ascii_or_2byte_utf8(line)) => {
                            if line.iter().any(|&b| b >= 0xE0) {
                                self.seen_oem = false;
                            }
                            text.to_string()
                        }
                        _ => {
                            if line.iter().any(|&b| b >= 0x80) {
                                self.seen_oem = true;
                            }
                            oem_bytes_to_string(line)
                        }
                    }
                }
            };
            self.line_is_oem = false;
            out.push_str(&decoded_line);
            self.pending.drain(..=nl_pos);
        }

        // 2. 处理当前未换行尾片：兼顾跨 chunk 截断的 UTF-8（包含 OEM 行之后的 UTF-8 续行）与 2 字节 GBK/UTF-8 歧义
        if !self.pending.is_empty() {
            if self.line_is_oem {
                out.push_str(&self.drain_oem_prefix());
            } else {
                match std::str::from_utf8(&self.pending) {
                    Ok(text) => {
                        if !self.pending.iter().any(|&b| b >= 0x80) {
                            // 纯 ASCII 在 UTF-8 与 CP936/OEM 下编码一致，可立即释放
                            out.push_str(text);
                            self.pending.clear();
                        } else if contains_only_ascii_or_2byte_utf8(&self.pending) {
                            if self.seen_oem {
                                // 已处于 OEM 流时，纯 2 字节合法 UTF-8 形式多为 GBK（如 `位`=CE BB），直接走 DBCS 消费
                                self.line_is_oem = true;
                                out.push_str(&self.drain_oem_prefix());
                            } else if self.pending.len() >= 128 {
                                out.push_str(text);
                                self.pending.clear();
                            } else {
                                // 先释放前导纯 ASCII，把可疑 2 字节非 ASCII 暂留等待同行后续字节消歧（防 GBK `位`/`效` 误作 UTF-8 `λ`/`Ч`）
                                let first_non_ascii = self
                                    .pending
                                    .iter()
                                    .position(|&b| b >= 0x80)
                                    .unwrap_or(self.pending.len());
                                if first_non_ascii > 0 {
                                    if let Ok(ascii) =
                                        std::str::from_utf8(&self.pending[..first_non_ascii])
                                    {
                                        out.push_str(ascii);
                                    }
                                    self.pending.drain(..first_non_ascii);
                                }
                            }
                        } else {
                            // 含完整 3/4 字节 UTF-8，无歧义释放并切换回 UTF-8 状态
                            if self.pending.iter().any(|&b| b >= 0xE0) {
                                self.seen_oem = false;
                            }
                            out.push_str(text);
                            self.pending.clear();
                        }
                    }
                    Err(err) if err.error_len().is_none() => {
                        let valid = err.valid_up_to();
                        if valid > 0 {
                            let prefix = &self.pending[..valid];
                            if !prefix.iter().any(|&b| b >= 0x80) {
                                if let Ok(ascii) = std::str::from_utf8(prefix) {
                                    out.push_str(ascii);
                                }
                                self.pending.drain(..valid);
                            } else if contains_only_ascii_or_2byte_utf8(prefix) {
                                if self.seen_oem {
                                    self.line_is_oem = true;
                                    let prefix_text = oem_bytes_to_string(prefix);
                                    out.push_str(&prefix_text);
                                    self.pending.drain(..valid);
                                } else if self.pending.len() < 128 {
                                    let first_non_ascii =
                                        prefix.iter().position(|&b| b >= 0x80).unwrap_or(valid);
                                    if first_non_ascii > 0 {
                                        if let Ok(ascii) =
                                            std::str::from_utf8(&self.pending[..first_non_ascii])
                                        {
                                            out.push_str(ascii);
                                        }
                                        self.pending.drain(..first_non_ascii);
                                    }
                                } else {
                                    if let Ok(text) = std::str::from_utf8(prefix) {
                                        out.push_str(text);
                                    }
                                    self.pending.drain(..valid);
                                }
                            } else {
                                if prefix.iter().any(|&b| b >= 0xE0) {
                                    self.seen_oem = false;
                                }
                                if let Ok(text) = std::str::from_utf8(prefix) {
                                    out.push_str(text);
                                }
                                self.pending.drain(..valid);
                            }
                        }
                        // 若 valid == 0 或余下截断尾部：暂留 self.pending 等下一 chunk（若实为 GBK 会在下一字节落入 Err(_) 并走 drain_oem_prefix）
                    }
                    Err(_) => {
                        self.seen_oem = true;
                        self.line_is_oem = true;
                        out.push_str(&self.drain_oem_prefix());
                    }
                }
            }
        }

        out
    }

    pub(super) fn finish(&mut self) -> String {
        if self.pending.is_empty() {
            self.line_is_oem = false;
            return String::new();
        }
        let tail = if self.line_is_oem
            || (self.seen_oem && contains_only_ascii_or_2byte_utf8(&self.pending))
        {
            oem_bytes_to_string(&self.pending)
        } else {
            decode_windows_output(&self.pending)
        };
        self.pending.clear();
        self.line_is_oem = false;
        tail
    }
}

fn append_captured_utf8(captured: &mut Vec<u8>, text: &str) {
    if text.is_empty() || captured.len() >= MAX_CAPTURE_BYTES {
        return;
    }
    let bytes = text.as_bytes();
    let remaining = MAX_CAPTURE_BYTES - captured.len();
    if bytes.len() <= remaining {
        captured.extend_from_slice(bytes);
    } else {
        let safe = truncate_utf8_boundary(bytes, remaining);
        captured.extend_from_slice(safe);
    }
}

pub(super) fn read_pipe_to_sink(
    pipe: OwnedHandle,
    run_id: String,
    stream_name: &'static str,
    sink: SandboxEventSink,
) -> String {
    let mut buf = [0u8; 8192];
    let mut captured = Vec::<u8>::new();
    let mut decoder = StreamingOutputDecoder::new();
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
        let decoded = decoder.push(slice);
        if !decoded.is_empty() {
            append_captured_utf8(&mut captured, &decoded);
            sink(SandboxEvent::Data(SandboxDataPayload {
                run_id: run_id.clone(),
                stream: stream_name.to_string(),
                data_base64: BASE64.encode(decoded.as_bytes()),
            }));
        }
    }
    let tail = decoder.finish();
    if !tail.is_empty() {
        append_captured_utf8(&mut captured, &tail);
        sink(SandboxEvent::Data(SandboxDataPayload {
            run_id,
            stream: stream_name.to_string(),
            data_base64: BASE64.encode(tail.as_bytes()),
        }));
    }
    String::from_utf8_lossy(truncate_utf8_boundary(&captured, MAX_CAPTURE_BYTES)).into_owned()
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

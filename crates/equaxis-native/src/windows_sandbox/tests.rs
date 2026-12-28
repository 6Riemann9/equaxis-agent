#[cfg(test)]
mod suite {
    use super::super::truncate_utf8_boundary;

    #[test]
    fn truncate_utf8_boundary_preserves_multibyte_chars_and_oem_bytes() {
        const MAX_CAPTURE: usize = 4 * 1024 * 1024;
        // 构造跨越上限把 3 字节中文 "中" 切半（1 字节 / 2 字节残片）的缓冲区
        let prefix = "前置中文-";
        let full = format!("{}中后继", prefix);
        let full_bytes = full.as_bytes();
        let prefix_len = prefix.len();

        // 切在 "中" 第 1 字节后与第 2 字节后，均应安全回退到 prefix 结尾并完美解码
        for cut in [prefix_len + 1, prefix_len + 2] {
            let safe_slice = truncate_utf8_boundary(full_bytes, cut);
            assert_eq!(safe_slice.len(), prefix_len);
            assert_eq!(std::str::from_utf8(safe_slice).unwrap(), prefix);
            #[cfg(windows)]
            {
                let decoded = super::super::stdio::decode_windows_output(safe_slice);
                assert_eq!(decoded, prefix);
                assert!(!decoded.contains('\u{FFFD}'));
            }
        }

        // 模拟达到 MAX_CAPTURE_BYTES 上限时尾部刚好把 "中" 切半的 4MB 缓冲区
        let mut large_buf = vec![b'a'; MAX_CAPTURE - 5];
        large_buf.extend_from_slice("中".as_bytes()); // +3 bytes -> MAX_CAPTURE - 2
        large_buf.extend_from_slice(&"中".as_bytes()[..2]); // +2 bytes -> exact MAX_CAPTURE
        assert_eq!(large_buf.len(), MAX_CAPTURE);
        let large_safe = truncate_utf8_boundary(&large_buf, MAX_CAPTURE);
        assert_eq!(large_safe.len(), MAX_CAPTURE - 2);
        let large_text = std::str::from_utf8(large_safe).unwrap();
        assert!(large_text.ends_with('中'));

        // 未超上限或纯 OEM 非 UTF-8 短文本绝不被误伤
        let oem = b"\xbe\xdc\xbe\xf8\xb7\xc3\xce\xca";
        assert_eq!(truncate_utf8_boundary(oem, MAX_CAPTURE), oem);
        assert_eq!(truncate_utf8_boundary(oem, oem.len()), oem);
    }

    #[cfg(not(windows))]
    #[test]
    fn non_windows_stub_reports_unsupported_cleanly() {
        use super::super::{
            evaluate_wfp_app_container_support, SandboxExecParams, SandboxKillParams,
            SandboxManager, SandboxProbeParams,
        };
        use std::sync::Arc;

        let eval = evaluate_wfp_app_container_support();
        assert!(!eval.supported);
        assert_eq!(eval.mode, "unrestricted");

        let mgr = SandboxManager::new(Arc::new(|_| {}));
        let probe = mgr.probe(SandboxProbeParams::default());
        assert!(!probe.supported);
        assert_eq!(probe.engine, "unsupported");

        let err = mgr
            .exec(SandboxExecParams {
                run_id: None,
                command: "echo".to_string(),
                args: vec![],
                cwd: ".".to_string(),
                writable_paths: vec![],
                read_only_paths: vec![],
                protected_paths: vec![],
                isolated_temp_dir: None,
                env: Vec::new(),
                network_mode: None,
                windows_mode: None,
                timeout_ms: None,
                cleanup_acl_on_exit: None,
                max_processes: None,
                max_memory_mb: None,
            })
            .unwrap_err();
        assert!(err.contains("only supported on Windows"));

        let kill = mgr
            .kill(SandboxKillParams {
                run_id: "r1".to_string(),
            })
            .unwrap();
        assert!(!kill.ok);
        mgr.kill_all();
    }

    #[test]
    fn ordered_env_deserialization_isolated_temp_exit_code_and_path_dedup() {
        use super::super::{
            insert_unique_path, merge_env_entries_ordered, normalize_sandbox_exit_code,
            normalize_win_path_key, SandboxExecParams,
        };
        use std::collections::HashSet;
        use std::path::{Path, PathBuf};

        let raw_json = r#"{
            "command": "cmd.exe",
            "cwd": "C:\\ws",
            "isolatedTempDir": "C:\\iso-tmp",
            "env": {
                "PATH": "first",
                "path": "second",
                "Temp": "user-temp",
                "tmp": "user-tmp",
                "TMPDIR": "user-tmpdir",
                "CUSTOM": "ok"
            }
        }"#;
        let params: SandboxExecParams = serde_json::from_str(raw_json).expect("deserialize params");
        assert_eq!(
            params.env,
            vec![
                ("PATH".to_string(), "first".to_string()),
                ("path".to_string(), "second".to_string()),
                ("Temp".to_string(), "user-temp".to_string()),
                ("tmp".to_string(), "user-tmp".to_string()),
                ("TMPDIR".to_string(), "user-tmpdir".to_string()),
                ("CUSTOM".to_string(), "ok".to_string()),
            ]
        );

        let merged = merge_env_entries_ordered(
            &params.env,
            params.isolated_temp_dir.as_deref(),
            Some(r"C:\Windows"),
        );
        assert_eq!(
            merged.get("PATH").map(|(k, v)| (k.as_str(), v.as_str())),
            Some(("path", "second"))
        );
        assert_eq!(
            merged.get("TEMP").map(|(k, v)| (k.as_str(), v.as_str())),
            Some(("TEMP", r"C:\iso-tmp"))
        );
        assert_eq!(
            merged.get("TMP").map(|(k, v)| (k.as_str(), v.as_str())),
            Some(("TMP", r"C:\iso-tmp"))
        );
        assert_eq!(
            merged.get("TMPDIR").map(|(k, v)| (k.as_str(), v.as_str())),
            Some(("TMPDIR", r"C:\iso-tmp"))
        );
        assert_eq!(
            merged.get("SYSTEMROOT").map(|(_, v)| v.as_str()),
            Some(r"C:\Windows")
        );

        assert_eq!(normalize_sandbox_exit_code(false, true, 259), 137);
        assert_eq!(normalize_sandbox_exit_code(true, true, 259), 137);
        assert_eq!(normalize_sandbox_exit_code(true, false, 259), 124);
        assert_eq!(normalize_sandbox_exit_code(false, true, 137), 137);
        assert_eq!(normalize_sandbox_exit_code(false, false, 0), 0);
        assert_eq!(normalize_sandbox_exit_code(false, false, 7), 7);

        // O(1) path dedup matching Windows normalization semantics (case-insensitive, slashes, \\?\ prefix, trailing \)
        assert_eq!(
            normalize_win_path_key(Path::new(r"\\?\C:/Work/Sub\")),
            r"c:\work\sub"
        );
        let mut paths = Vec::<PathBuf>::new();
        let mut keys = HashSet::<String>::new();
        assert!(insert_unique_path(
            &mut paths,
            &mut keys,
            Path::new(r"C:\Work\Sub")
        ));
        assert!(!insert_unique_path(
            &mut paths,
            &mut keys,
            Path::new(r"c:/work/sub/")
        ));
        assert!(!insert_unique_path(
            &mut paths,
            &mut keys,
            Path::new(r"\\?\C:\WORK\SUB\")
        ));
        assert_eq!(paths.len(), 1);
        assert_eq!(keys.len(), 1);
        for i in 0..2_000 {
            let p = PathBuf::from(format!(r"C:\Work\item_{}", i));
            assert!(insert_unique_path(&mut paths, &mut keys, &p));
            assert!(!insert_unique_path(
                &mut paths,
                &mut keys,
                Path::new(&format!(r"c:/work/ITEM_{}\", i))
            ));
        }
        assert_eq!(paths.len(), 2_001);
        assert_eq!(keys.len(), 2_001);
    }

    #[cfg(windows)]
    mod win_tests {
        use super::super::super::acl::{apply_ace_for_cap_sid, dacl_contains_sid};
        use super::super::super::ffi::{
            FILE_WRITE_RIGHTS_RWX_DELETE, FWPM_CONDITION_ALE_PACKAGE_ID_GUID, GRANT_ACCESS,
        };
        use super::super::super::stdio::{decode_windows_output, StreamingOutputDecoder};
        use super::super::super::token::allocate_capability_sid;
        use super::super::super::{
            evaluate_wfp_app_container_support, SandboxEvent, SandboxExecParams, SandboxKillParams,
            SandboxManager, SandboxProbeParams,
        };
        use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
        use std::fs;
        use std::path::Path;
        use std::sync::{Arc, Mutex};
        use std::time::Instant;
        use uuid::Uuid;

        fn base_env() -> Vec<(String, String)> {
            let mut env = Vec::new();
            for key in [
                "PATH",
                "Path",
                "PATHEXT",
                "SystemRoot",
                "SYSTEMROOT",
                "SystemDrive",
                "COMSPEC",
                "ComSpec",
                "WINDIR",
            ] {
                if let Ok(v) = std::env::var(key) {
                    env.push((key.to_string(), v));
                }
            }
            let system_root =
                std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".to_string());
            env.push((
                "PSModulePath".to_string(),
                format!(r"{}\System32\WindowsPowerShell\v1.0\Modules", system_root),
            ));
            env
        }

        fn base_exec_params(
            run_id: &str,
            command: &str,
            args: Vec<String>,
            cwd: &Path,
            writable_paths: Vec<String>,
            env: Vec<(String, String)>,
        ) -> SandboxExecParams {
            SandboxExecParams {
                run_id: Some(run_id.to_string()),
                command: command.to_string(),
                args,
                cwd: cwd.to_string_lossy().to_string(),
                writable_paths,
                read_only_paths: vec![],
                protected_paths: vec![],
                isolated_temp_dir: None,
                env,
                network_mode: None,
                windows_mode: None,
                timeout_ms: Some(45_000),
                cleanup_acl_on_exit: Some(true),
                max_processes: Some(16),
                max_memory_mb: Some(512),
            }
        }

        #[test]
        fn probe_reports_kernel_isolation_ready() {
            let mgr = SandboxManager::new(Arc::new(|_| {}));
            let res = mgr.probe(SandboxProbeParams::default());
            assert!(res.supported);
            assert!(res.kernel_isolated);
            assert!(res.restricted_token);
            assert!(res.acl_isolation);
            assert!(res.job_object);
            assert_eq!(res.app_container, res.network_isolation);
            assert_eq!(res.engine, "windows-restricted-token");
            assert_eq!(
                res.wfp_app_container_eval.condition_guid,
                FWPM_CONDITION_ALE_PACKAGE_ID_GUID
            );
            assert!(!res.wfp_app_container_eval.wfp_rules_active);
            assert!(!res.wfp_app_container_eval.supported);
            assert_eq!(res.wfp_app_container_eval.mode, "proxy-env");
        }

        #[test]
        fn wfp_appcontainer_eval_and_allowlist_honest_fallback() {
            let eval = evaluate_wfp_app_container_support();
            assert_eq!(eval.condition_guid, FWPM_CONDITION_ALE_PACKAGE_ID_GUID);
            assert_eq!(eval.requires_elevation, !eval.token_elevated);
            assert!(!eval.wfp_rules_active);
            assert!(!eval.supported);
            assert_eq!(eval.mode, "proxy-env");
            assert!(!eval.reason.trim().is_empty());

            let base = std::env::temp_dir().join(format!("eq-wsbx-wfp-{}", Uuid::new_v4()));
            fs::create_dir_all(&base).unwrap();
            let mgr = SandboxManager::new(Arc::new(|_| {}));
            let mut env = base_env();
            env.push((
                "HTTP_PROXY".to_string(),
                "http://127.0.0.1:45123".to_string(),
            ));
            env.push(("EQUAXIS_SANDBOX_PROXY".to_string(), "1".to_string()));
            let mut allow_params = base_exec_params(
                "test-allowlist-honest",
                "cmd.exe",
                vec!["/C".to_string(), "echo allow-honest".to_string()],
                &base,
                vec![base.to_string_lossy().to_string()],
                env,
            );
            allow_params.network_mode = Some("allowlist".to_string());
            let res = mgr
                .exec(allow_params)
                .expect("allowlist restricted-token exec should run");
            assert_eq!(res.exit_code, 0);
            assert_eq!(res.engine, "windows-restricted-token");
            assert!(!res.network_enforced_by_kernel);
            assert_eq!(res.network_isolation_mode, "proxy-env");
            let _ = fs::remove_dir_all(&base);
        }

        #[test]
        fn restricted_token_allows_workspace_write_denies_outside_and_protected_and_cleans_acl() {
            let base = std::env::temp_dir().join(format!("eq-wsbx-{}", Uuid::new_v4()));
            let ws = base.join("workspace");
            let outside = base.join("outside");
            let tmp_dir = base.join("tmp");
            fs::create_dir_all(&ws).unwrap();
            fs::create_dir_all(&outside).unwrap();
            fs::create_dir_all(&tmp_dir).unwrap();
            let env_file = ws.join(".env");
            fs::write(&env_file, "SECRET=keep\n").unwrap();

            let events = Arc::new(Mutex::new(Vec::<String>::new()));
            let events_ref = Arc::clone(&events);
            let mgr = SandboxManager::new(Arc::new(move |ev| {
                let SandboxEvent::Data(d) = ev;
                if let Ok(raw) = BASE64.decode(d.data_base64) {
                    if let Ok(mut list) = events_ref.lock() {
                        list.push(String::from_utf8_lossy(&raw).to_string());
                    }
                }
            }));

            // 1. 允许写入 workspace
            let ok_file = ws.join("allowed.txt");
            let mut env = base_env();
            env.push(("TEMP".to_string(), tmp_dir.to_string_lossy().to_string()));
            env.push(("TMP".to_string(), tmp_dir.to_string_lossy().to_string()));

            let mut ok_params = base_exec_params(
                "test-ok",
                "cmd.exe",
                vec!["/C".to_string(), "echo hello-ws>allowed.txt".to_string()],
                &ws,
                vec![ws.to_string_lossy().to_string()],
                env.clone(),
            );
            ok_params.protected_paths = vec![env_file.to_string_lossy().to_string()];
            ok_params.isolated_temp_dir = Some(tmp_dir.to_string_lossy().to_string());
            let res_ok = mgr
                .exec(ok_params)
                .expect("exec inside workspace should run");

            assert_eq!(res_ok.exit_code, 0, "stderr: {}", res_ok.stderr);
            assert!(res_ok.acl_cleaned);
            assert!(!res_ok.network_enforced_by_kernel);
            assert_eq!(res_ok.network_isolation_mode, "unrestricted");
            assert_eq!(fs::read_to_string(&ok_file).unwrap().trim(), "hello-ws");

            // 验证退出前通过 dacl_contains_sid 注入检查，并且清理后不再残留非已知 SID ACE
            let synthetic = allocate_capability_sid().unwrap();
            assert!(!dacl_contains_sid(&ws, synthetic.raw()));
            let icacls = std::process::Command::new("icacls")
                .arg(&ws)
                .output()
                .expect("icacls works");
            let icacls_text = String::from_utf8_lossy(&icacls.stdout);
            assert!(
                !icacls_text.contains("Account Unknown"),
                "leaked unknown SID ACE on workspace DACL:\n{}",
                icacls_text
            );

            // 2. 尝试写工作区外的 outside\pwn.txt -> 必须被 Windows 内核拒绝!
            let blocked_outside = outside.join("pwn.txt");
            let mut out_params = base_exec_params(
                "test-outside",
                "cmd.exe",
                vec!["/C".to_string(), r"echo pwn>..\outside\pwn.txt".to_string()],
                &ws,
                vec![ws.to_string_lossy().to_string()],
                env.clone(),
            );
            out_params.protected_paths = vec![env_file.to_string_lossy().to_string()];
            out_params.isolated_temp_dir = Some(tmp_dir.to_string_lossy().to_string());
            let res_out = mgr
                .exec(out_params)
                .expect("exec outside attempt should complete");

            assert_ne!(
                res_out.exit_code, 0,
                "writing outside workspace must fail by Windows kernel ACL; stdout={}",
                res_out.stdout
            );
            assert!(
                !blocked_outside.exists(),
                "outside file must NOT be created"
            );

            // 3. 尝试篡改 workspace\.env (受保护路径 DENY ACE) -> 必须被内核拒绝且原文不变!
            let mut env_params = base_exec_params(
                "test-protected",
                "cmd.exe",
                vec!["/C".to_string(), "echo HACKED>.env".to_string()],
                &ws,
                vec![ws.to_string_lossy().to_string()],
                env,
            );
            env_params.protected_paths = vec![env_file.to_string_lossy().to_string()];
            env_params.isolated_temp_dir = Some(tmp_dir.to_string_lossy().to_string());
            let res_env = mgr
                .exec(env_params)
                .expect("exec protected attempt should complete");

            assert_ne!(res_env.exit_code, 0, "overwriting .env must fail");
            assert_eq!(fs::read_to_string(&env_file).unwrap(), "SECRET=keep\n");

            let _ = fs::remove_dir_all(&base);
        }

        #[test]
        fn job_object_enforces_timeout_and_terminates_process_tree() {
            let base = std::env::temp_dir().join(format!("eq-wsbx-to-{}", Uuid::new_v4()));
            fs::create_dir_all(&base).unwrap();
            let mgr = SandboxManager::new(Arc::new(|_| {}));

            let mut timeout_params = base_exec_params(
                "test-timeout",
                "powershell.exe",
                vec![
                    "-NoProfile".to_string(),
                    "-Command".to_string(),
                    "Start-Sleep -Seconds 10".to_string(),
                ],
                &base,
                vec![base.to_string_lossy().to_string()],
                base_env(),
            );
            timeout_params.timeout_ms = Some(300);
            let res = mgr.exec(timeout_params).expect("timeout test should run");

            assert!(res.timed_out, "expected timed_out=true, got {:?}", res);
            assert_eq!(res.exit_code, 124);
            let _ = fs::remove_dir_all(&base);
        }

        #[test]
        fn decode_windows_output_handles_utf8_and_oem_bytes() {
            assert_eq!(decode_windows_output("hello-中文".as_bytes()), "hello-中文");
            let oem_decoded = decode_windows_output(b"\xbe\xdc\xbe\xf8\xb7\xc3\xce\xca");
            assert!(!oem_decoded.is_empty());
            assert!(
                !oem_decoded.contains('\u{FFFD}'),
                "OEM bytes should decode cleanly via MultiByteToWideChar, got {:?}",
                oem_decoded
            );
        }

        #[test]
        fn low_il_captures_stdout_and_rejects_reparse_point_acl_updates() {
            let base = std::env::temp_dir().join(format!("eq-wsbx-reparse-{}", Uuid::new_v4()));
            let ws = base.join("ws");
            let outside = base.join("outside");
            let junction = ws.join("escape-junction");
            fs::create_dir_all(&ws).unwrap();
            fs::create_dir_all(&outside).unwrap();

            let mklink_out = std::process::Command::new("cmd.exe")
                .args(["/C", "mklink", "/J"])
                .arg(&junction)
                .arg(&outside)
                .output();

            if let Ok(out) = mklink_out {
                if out.status.success() {
                    let cap_sid = allocate_capability_sid().unwrap();
                    let err = apply_ace_for_cap_sid(
                        &junction,
                        cap_sid.raw(),
                        GRANT_ACCESS,
                        FILE_WRITE_RIGHTS_RWX_DELETE,
                    )
                    .expect_err("reparse point / junction must be rejected");
                    assert!(
                        err.to_lowercase().contains("reparse")
                            || err.to_lowercase().contains("symlink")
                    );
                }
            }

            let mgr = SandboxManager::new(Arc::new(|_| {}));
            let res = mgr
                .exec(base_exec_params(
                    "test-low-il-stdout",
                    "cmd.exe",
                    vec![
                        "/C".to_string(),
                        "echo EQUAXIS_LOW_IL_OK & whoami /groups".to_string(),
                    ],
                    &ws,
                    vec![ws.to_string_lossy().to_string()],
                    base_env(),
                ))
                .expect("low IL stdout test should run");

            assert_eq!(res.exit_code, 0, "stderr: {}", res.stderr);
            assert!(
                res.stdout.contains("EQUAXIS_LOW_IL_OK"),
                "stdout missing marker: {:?}",
                res.stdout
            );
            assert!(
                res.stdout.contains("S-1-16-4096"),
                "expected Low Integrity SID S-1-16-4096 in whoami /groups: {:?}",
                res.stdout
            );
            assert!(res.acl_cleaned);

            let _ = fs::remove_dir_all(&base);
        }

        #[test]
        fn large_repo_skips_heavy_dirs_preserves_executables_and_cleans_fast() {
            let base = std::env::temp_dir().join(format!("eq-wsbx-large-{}", Uuid::new_v4()));
            let ws = base.join("ws");
            let outside = base.join("outside");
            let nm = ws.join("node_modules");
            let bin_dir = ws.join("bin");
            let src_dir = ws.join("src");
            fs::create_dir_all(&nm).unwrap();
            fs::create_dir_all(&outside).unwrap();
            fs::create_dir_all(&bin_dir).unwrap();
            fs::create_dir_all(&src_dir).unwrap();

            for i in 0..1500 {
                fs::write(nm.join(format!("dep_{}.js", i)), "module.exports = 1;\n").unwrap();
            }
            let sample_nm = nm.join("dep_0.js");
            let fake_exe = bin_dir.join("app.exe");
            fs::write(&fake_exe, b"MZ").unwrap();
            let env_file = ws.join(".env");
            fs::write(&env_file, "API_KEY=keep\n").unwrap();
            let app_file = src_dir.join("app.txt");
            fs::write(&app_file, "v1\n").unwrap();

            let mgr = SandboxManager::new(Arc::new(|_| {}));
            let t0 = Instant::now();
            let mut params = base_exec_params(
                "test-large-repo",
                "cmd.exe",
                vec![
                    "/C".to_string(),
                    "echo v2>src\\app.txt & echo pwn>..\\outside\\leak.txt & echo hack>.env"
                        .to_string(),
                ],
                &ws,
                vec![ws.to_string_lossy().to_string()],
                base_env(),
            );
            params.protected_paths = vec![env_file.to_string_lossy().to_string()];
            let res = mgr.exec(params).expect("large repo exec should finish");
            let elapsed = t0.elapsed();

            assert!(
                elapsed.as_millis() < 5_000,
                "O(1) ACL + skip node_modules took too long: {}ms",
                elapsed.as_millis()
            );
            assert!(res.acl_cleaned);
            assert_eq!(fs::read_to_string(&app_file).unwrap().trim(), "v2");
            assert!(!outside.join("leak.txt").exists());
            assert_eq!(fs::read_to_string(&env_file).unwrap(), "API_KEY=keep\n");

            // 验证 .exe 未被打上 Low Mandatory Level，node_modules 未被改写 ACL/label
            let icacls_exe = std::process::Command::new("icacls")
                .arg(&fake_exe)
                .output()
                .unwrap();
            let exe_text = String::from_utf8_lossy(&icacls_exe.stdout);
            assert!(
                !exe_text.contains("Low Mandatory Level"),
                "exe must never receive Low IL:\n{}",
                exe_text
            );

            let icacls_nm = std::process::Command::new("icacls")
                .arg(&sample_nm)
                .output()
                .unwrap();
            let nm_text = String::from_utf8_lossy(&icacls_nm.stdout);
            assert!(
                !nm_text.contains("Low Mandatory Level"),
                "node_modules must be skipped:\n{}",
                nm_text
            );
            assert!(
                !nm_text.contains("Account Unknown"),
                "node_modules must not get cap SID:\n{}",
                nm_text
            );

            let _ = fs::remove_dir_all(&base);
        }

        #[test]
        fn powershell_executes_and_enforces_workspace_and_protected_isolation() {
            let ps_path = Path::new(r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe");
            if !ps_path.exists() {
                return;
            }
            let base = std::env::temp_dir().join(format!("eq-wsbx-ps-{}", Uuid::new_v4()));
            let ws = base.join("ws");
            let outside = base.join("outside");
            fs::create_dir_all(&ws).unwrap();
            fs::create_dir_all(&outside).unwrap();
            let env_file = ws.join(".env");
            fs::write(&env_file, "TOKEN=secret\n").unwrap();
            fs::write(ws.join("existing.txt"), "hello\n").unwrap();

            let mgr = SandboxManager::new(Arc::new(|_| {}));
            let mut ps_ok = base_exec_params(
                "test-ps-ok",
                &ps_path.to_string_lossy(),
                vec![
                    "-NoProfile".to_string(),
                    "-NonInteractive".to_string(),
                    "-InputFormat".to_string(),
                    "None".to_string(),
                    "-Command".to_string(),
                    "Get-ChildItem -Name; Set-Content -Path 'ps-ok.txt' -Value 'ps-ok' -NoNewline"
                        .to_string(),
                ],
                &ws,
                vec![ws.to_string_lossy().to_string()],
                base_env(),
            );
            ps_ok.protected_paths = vec![env_file.to_string_lossy().to_string()];
            let res_ok = mgr.exec(ps_ok).expect("powershell ok should complete");

            assert_eq!(res_ok.exit_code, 0, "stderr: {}", res_ok.stderr);
            assert!(res_ok.acl_cleaned, "acl_cleaned should be true");
            assert!(
                res_ok.stdout.contains("existing.txt"),
                "stdout missing existing.txt: {:?}",
                res_ok.stdout
            );
            assert_eq!(fs::read_to_string(ws.join("ps-ok.txt")).unwrap(), "ps-ok");

            let mut ps_out = base_exec_params(
                "test-ps-out",
                &ps_path.to_string_lossy(),
                vec![
                    "-NoProfile".to_string(),
                    "-NonInteractive".to_string(),
                    "-InputFormat".to_string(),
                    "None".to_string(),
                    "-Command".to_string(),
                    "Set-Content -Path '..\\outside\\ps-pwn.txt' -Value 'pwn'".to_string(),
                ],
                &ws,
                vec![ws.to_string_lossy().to_string()],
                base_env(),
            );
            ps_out.protected_paths = vec![env_file.to_string_lossy().to_string()];
            let res_out = mgr
                .exec(ps_out)
                .expect("powershell outside should complete");
            assert!(
                !outside.join("ps-pwn.txt").exists(),
                "powershell must NOT write outside workspace (exit={})",
                res_out.exit_code
            );

            let mut ps_env = base_exec_params(
                "test-ps-env",
                &ps_path.to_string_lossy(),
                vec![
                    "-NoProfile".to_string(),
                    "-NonInteractive".to_string(),
                    "-InputFormat".to_string(),
                    "None".to_string(),
                    "-Command".to_string(),
                    "Set-Content -Path '.env' -Value 'HACK'".to_string(),
                ],
                &ws,
                vec![ws.to_string_lossy().to_string()],
                base_env(),
            );
            ps_env.protected_paths = vec![env_file.to_string_lossy().to_string()];
            let res_env = mgr.exec(ps_env).expect("powershell env should complete");
            assert_eq!(
                fs::read_to_string(&env_file).unwrap(),
                "TOKEN=secret\n",
                "powershell must NOT overwrite .env (exit={})",
                res_env.exit_code
            );

            let _ = fs::remove_dir_all(&base);
        }

        #[test]
        fn appcontainer_none_enforces_workspace_acl_and_kernel_network_isolation() {
            let mgr = SandboxManager::new(Arc::new(|_| {}));
            let probe = mgr.probe(SandboxProbeParams::default());
            if !probe.app_container {
                // 若当前运行策略显式禁用 AppContainer，验证安全回退并诚实上报无内核断网
                return;
            }
            assert!(probe.network_isolation);

            let ps_path = Path::new(r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe");
            assert!(
                ps_path.exists(),
                "powershell.exe required for AppContainer TCP probe"
            );

            let base = std::env::temp_dir().join(format!("eq-wsbx-ac-{}", Uuid::new_v4()));
            let ws = base.join("ws");
            let outside = base.join("outside");
            let tmp_dir = base.join("tmp");
            fs::create_dir_all(&ws).unwrap();
            fs::create_dir_all(&outside).unwrap();
            fs::create_dir_all(&tmp_dir).unwrap();
            let env_file = ws.join(".env");
            fs::write(&env_file, "SECRET=keep\n").unwrap();

            let mut env = base_env();
            env.push(("TEMP".to_string(), tmp_dir.to_string_lossy().to_string()));
            env.push(("TMP".to_string(), tmp_dir.to_string_lossy().to_string()));

            // 启动本机回环临时 TCP 监听端口，用于验证零网络能力 AppContainer 被 Windows 内核直接拦截（不依赖外部网络可达性）
            let listener =
                std::net::TcpListener::bind("127.0.0.1:0").expect("bind loopback listener");
            listener
                .set_nonblocking(true)
                .expect("nonblocking listener");
            let port = listener.local_addr().unwrap().port();

            let prot = vec![env_file.to_string_lossy().to_string()];
            let iso_tmp = Some(tmp_dir.to_string_lossy().to_string());
            let ws_vec = vec![ws.to_string_lossy().to_string()];

            // 1. 工作区内可读写 + 正确上报 windows-appcontainer / kernel-none + ACL 退出清理
            let mut ac_ok = base_exec_params(
                "test-ac-ok",
                "cmd.exe",
                vec![
                    "/C".to_string(),
                    "echo ac-ok>ac.txt && type ac.txt".to_string(),
                ],
                &ws,
                ws_vec.clone(),
                env.clone(),
            );
            ac_ok.protected_paths = prot.clone();
            ac_ok.isolated_temp_dir = iso_tmp.clone();
            ac_ok.network_mode = Some("none".to_string());
            let res_ok = mgr
                .exec(ac_ok)
                .expect("appcontainer workspace write should complete");
            assert_eq!(res_ok.exit_code, 0, "stderr: {}", res_ok.stderr);
            assert_eq!(res_ok.engine, "windows-appcontainer");
            assert!(res_ok.kernel_isolated);
            assert!(res_ok.network_enforced_by_kernel);
            assert_eq!(res_ok.network_isolation_mode, "kernel-none");
            assert!(res_ok.acl_cleaned);
            assert_eq!(
                fs::read_to_string(ws.join("ac.txt")).unwrap().trim(),
                "ac-ok"
            );
            assert!(res_ok.stdout.contains("ac-ok"));

            let icacls = std::process::Command::new("icacls")
                .arg(&ws)
                .output()
                .unwrap();
            let icacls_text = String::from_utf8_lossy(&icacls.stdout);
            assert!(
                !icacls_text.contains("Account Unknown"),
                "leaked AppContainer SID ACE on workspace:\n{}",
                icacls_text
            );

            // 2. 工作区外禁写 & .env 禁写
            let mut ac_out = base_exec_params(
                "test-ac-outside",
                "cmd.exe",
                vec![
                    "/C".to_string(),
                    r"echo pwn>..\outside\ac-pwn.txt".to_string(),
                ],
                &ws,
                ws_vec.clone(),
                env.clone(),
            );
            ac_out.protected_paths = prot.clone();
            ac_out.isolated_temp_dir = iso_tmp.clone();
            ac_out.network_mode = Some("none".to_string());
            let res_out = mgr
                .exec(ac_out)
                .expect("appcontainer outside write attempt");
            assert_ne!(res_out.exit_code, 0);
            assert_eq!(res_out.engine, "windows-appcontainer");
            assert!(res_out.network_enforced_by_kernel);
            assert!(res_out.acl_cleaned);
            assert!(!outside.join("ac-pwn.txt").exists());

            let mut ac_env = base_exec_params(
                "test-ac-env",
                "cmd.exe",
                vec!["/C".to_string(), "echo HACKED>.env".to_string()],
                &ws,
                ws_vec.clone(),
                env.clone(),
            );
            ac_env.protected_paths = prot.clone();
            ac_env.isolated_temp_dir = iso_tmp.clone();
            ac_env.network_mode = Some("none".to_string());
            let res_env = mgr.exec(ac_env).expect("appcontainer .env write attempt");
            assert_ne!(res_env.exit_code, 0);
            assert_eq!(res_env.engine, "windows-appcontainer");
            assert!(res_env.network_enforced_by_kernel);
            assert!(res_env.acl_cleaned);
            assert_eq!(fs::read_to_string(&env_file).unwrap(), "SECRET=keep\n");

            // 3. 子进程尝试 TCP 连接本机临时监听端口与外网 IP -> 均必须被内核直接拦截（立即 WSAEACCES 抛错或内核静默丢弃 SYN 导致无法建连）
            let ps_net_script = format!(
                "function Test-Blocked([System.Net.IPAddress]$ip, [int]$p) {{ \
                  $s = New-Object System.Net.Sockets.Socket([System.Net.Sockets.AddressFamily]::InterNetwork, [System.Net.Sockets.SocketType]::Stream, [System.Net.Sockets.ProtocolType]::Tcp); \
                  try {{ \
                    $ar = $s.BeginConnect((New-Object System.Net.IPEndPoint($ip, $p)), $null, $null); \
                    if ($ar.AsyncWaitHandle.WaitOne(800)) {{ $s.EndConnect($ar); return 'CONNECTED' }} \
                    return 'KERNEL_DROP_TIMEOUT' \
                  }} catch {{ return ('SOCKET_ERR:' + $_.Exception.Message) }} finally {{ $s.Close() }} \
                }}; \
                $r1 = Test-Blocked ([System.Net.IPAddress]::Loopback) {}; \
                $r2 = Test-Blocked ([System.Net.IPAddress]::Parse('1.1.1.1')) 80; \
                [Console]::WriteLine('LOOP=' + $r1); \
                [Console]::WriteLine('EXT=' + $r2); \
                if ($r1 -eq 'CONNECTED' -or $r2 -eq 'CONNECTED') {{ exit 10 }}; \
                exit 42",
                port
            );
            let mut ac_net = base_exec_params(
                "test-ac-net-block",
                &ps_path.to_string_lossy(),
                vec![
                    "-NoProfile".to_string(),
                    "-NonInteractive".to_string(),
                    "-InputFormat".to_string(),
                    "None".to_string(),
                    "-Command".to_string(),
                    ps_net_script,
                ],
                &ws,
                ws_vec.clone(),
                env.clone(),
            );
            ac_net.protected_paths = prot.clone();
            ac_net.isolated_temp_dir = iso_tmp.clone();
            ac_net.network_mode = Some("none".to_string());
            ac_net.timeout_ms = Some(45_000);
            let res_net = mgr
                .exec(ac_net)
                .expect("appcontainer network block test should complete");
            assert_eq!(
                res_net.exit_code, 42,
                "AppContainer network=none must block both loopback & external TCP (exit=42); stdout={} stderr={}",
                res_net.stdout, res_net.stderr
            );
            assert!(
                res_net.stdout.contains("LOOP=SOCKET_ERR:")
                    || res_net.stdout.contains("LOOP=KERNEL_DROP_TIMEOUT"),
                "expected loopback TCP block detail in stdout: {}",
                res_net.stdout
            );
            assert!(
                res_net.stdout.contains("EXT=SOCKET_ERR:")
                    || res_net.stdout.contains("EXT=KERNEL_DROP_TIMEOUT"),
                "expected external TCP block detail in stdout: {}",
                res_net.stdout
            );
            assert_eq!(res_net.engine, "windows-appcontainer");
            assert!(res_net.kernel_isolated);
            assert!(res_net.network_enforced_by_kernel);
            assert_eq!(res_net.network_isolation_mode, "kernel-none");
            assert!(res_net.acl_cleaned);
            assert!(
                matches!(listener.accept(), Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock),
                "host loopback listener must not receive any TCP connection from AppContainer"
            );

            // 4. 只读 cwd（如 plan 模式 writable_paths=[]）下 AppContainer 仍可正常启动但禁止写 cwd
            let mut ac_ro = base_exec_params(
                "test-ac-readonly",
                "cmd.exe",
                vec![
                    "/C".to_string(),
                    "type .env & echo ro-fail>ro.txt".to_string(),
                ],
                &ws,
                vec![],
                env.clone(),
            );
            ac_ro.protected_paths = prot;
            ac_ro.isolated_temp_dir = iso_tmp.clone();
            ac_ro.read_only_paths = ws_vec.clone();
            ac_ro.network_mode = Some("none".to_string());
            let res_ro = mgr
                .exec(ac_ro)
                .expect("appcontainer read-only cwd should complete");
            assert_eq!(res_ro.engine, "windows-appcontainer");
            assert!(res_ro.network_enforced_by_kernel);
            assert!(res_ro.acl_cleaned);
            assert!(
                !ws.join("ro.txt").exists(),
                "read-only cwd must not be writable"
            );

            // 5. network_mode = "full" 时应回退 Restricted Token 并诚实上报 unrestricted（且可直连本机监听端口）
            let ps_full_script = format!(
                "$c = [System.Net.Sockets.TcpClient]::new('127.0.0.1', {}); $c.Close(); [Console]::WriteLine('TCP_OPEN_OK')",
                port
            );
            let mut full_params = base_exec_params(
                "test-rt-full-net",
                &ps_path.to_string_lossy(),
                vec![
                    "-NoProfile".to_string(),
                    "-NonInteractive".to_string(),
                    "-InputFormat".to_string(),
                    "None".to_string(),
                    "-Command".to_string(),
                    ps_full_script,
                ],
                &ws,
                ws_vec.clone(),
                env,
            );
            full_params.isolated_temp_dir = iso_tmp.clone();
            full_params.network_mode = Some("full".to_string());
            let res_full = mgr
                .exec(full_params)
                .expect("restricted token full network should complete");
            assert_eq!(res_full.exit_code, 0, "stderr: {}", res_full.stderr);
            assert_eq!(res_full.engine, "windows-restricted-token");
            assert!(!res_full.network_enforced_by_kernel);
            assert_eq!(res_full.network_isolation_mode, "unrestricted");
            assert!(res_full.stdout.contains("TCP_OPEN_OK"));
            assert!(
                listener.accept().is_ok(),
                "host loopback listener must accept connection from full-network mode"
            );

            // 6. 显式指定 windows_mode = "restricted-token" 且 network_mode = "none" 时诚实回退不上报内核断网
            let mut rt_none = base_exec_params(
                "test-rt-explicit-none",
                "cmd.exe",
                vec!["/C".to_string(), "echo rt-none".to_string()],
                &ws,
                ws_vec,
                base_env(),
            );
            rt_none.isolated_temp_dir = iso_tmp;
            rt_none.network_mode = Some("none".to_string());
            rt_none.windows_mode = Some("restricted-token".to_string());
            let res_rt_none = mgr
                .exec(rt_none)
                .expect("explicit restricted-token should complete");
            assert_eq!(res_rt_none.exit_code, 0);
            assert_eq!(res_rt_none.engine, "windows-restricted-token");
            assert!(!res_rt_none.network_enforced_by_kernel);
            assert_eq!(res_rt_none.network_isolation_mode, "unrestricted");

            let _ = fs::remove_dir_all(&base);
        }

        #[test]
        fn streaming_decoder_handles_split_utf8_and_gbk_cp936_without_replacement_char() {
            // 1. UTF-8 多字节字符在任意单字节边界切分均不产生 U+FFFD
            let utf8_sample = "测试UTF8🎉流式边界输出\r\n";
            let mut dec_utf8 = StreamingOutputDecoder::new();
            let mut out_utf8 = String::new();
            for b in utf8_sample.as_bytes() {
                let piece = dec_utf8.push(std::slice::from_ref(b));
                assert!(!piece.contains('\u{FFFD}'));
                out_utf8.push_str(&piece);
            }
            out_utf8.push_str(&dec_utf8.finish());
            assert_eq!(out_utf8, utf8_sample);

            // 2. 真实 CP936/GBK PowerShell 5.1 ParserError 字节流（含极易误判为 UTF-8 λ 的 "位"=0xCE 0xBB），逐字节切分验证
            let gbk_bytes: &[u8] = b"\xcb\xf9\xd4\xda\xce\xbb\xd6\xc3 \xd0\xd0:4 \xd7\xd6\xb7\xfb: 8\r\n\xb1\xea\xbc\xc7\xa1\xb0&&\xa1\xb1\xb2\xbb\xca\xc7\xb4\xcb\xb0\xe6\xb1\xbe\xd6\xd0\xb5\xc4\xd3\xd0\xd0\xa7\xd3\xef\xbe\xe4\xb7\xd6\xb8\xf4\xb7\xfb\xa1\xa3\r\n";
            let expected_gbk = decode_windows_output(gbk_bytes);
            let mut dec_gbk = StreamingOutputDecoder::new();
            let mut out_gbk = String::new();
            for b in gbk_bytes {
                let piece = dec_gbk.push(std::slice::from_ref(b));
                assert!(!piece.contains('\u{FFFD}'), "piece had U+FFFD: {:?}", piece);
                out_gbk.push_str(&piece);
            }
            out_gbk.push_str(&dec_gbk.finish());
            assert_eq!(out_gbk, expected_gbk);
            assert!(!out_gbk.contains('\u{FFFD}'));
            if expected_gbk.contains("所在位置") {
                assert!(
                    out_gbk.contains("所在位置 行:4 字符: 8"),
                    "must not turn 位(0xCE 0xBB) into λ, got: {:?}",
                    out_gbk
                );
                assert!(!out_gbk.contains('λ'));
            }

            // 3. 同一读取流内先输出 GBK 报错行、后输出 UTF-8 输出行 -> 按行界精准切换无乱码
            let mut mixed = Vec::new();
            mixed.extend_from_slice(gbk_bytes);
            mixed.extend_from_slice("后续UTF8中文🚀成功\n".as_bytes());
            let mut dec_mixed = StreamingOutputDecoder::new();
            let mut out_mixed = String::new();
            for chunk in mixed.chunks(5) {
                out_mixed.push_str(&dec_mixed.push(chunk));
            }
            out_mixed.push_str(&dec_mixed.finish());
            assert!(!out_mixed.contains('\u{FFFD}'));
            assert!(out_mixed.contains("后续UTF8中文🚀成功"));

            // 4. 跨 locale 回归：在非 DBCS 语言区域（如英文 CP437）下，前缀非法字节切入 OEM 行内态后，后续 3 字节合法 UTF-8 模式不得误切回 UTF-8
            let tricky_oem: &[u8] = b"\xff\xe6\xb1\xbe\r\n";
            let expected_tricky = decode_windows_output(tricky_oem);
            let mut dec_tricky = StreamingOutputDecoder::new();
            let mut out_tricky = String::new();
            for b in tricky_oem {
                out_tricky.push_str(&dec_tricky.push(std::slice::from_ref(b)));
            }
            out_tricky.push_str(&dec_tricky.finish());
            assert_eq!(out_tricky, expected_tricky);
            assert!(!out_tricky.contains('汾'));
        }

        #[test]
        fn live_powershell_parser_error_streams_valid_utf8_events() {
            let ps_path = Path::new(r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe");
            if !ps_path.exists() {
                return;
            }
            let base = std::env::temp_dir().join(format!("eq-wsbx-ps-stream-{}", Uuid::new_v4()));
            fs::create_dir_all(&base).unwrap();

            let chunks = Arc::new(Mutex::new(Vec::<Vec<u8>>::new()));
            let chunks_ref = Arc::clone(&chunks);
            let mgr = SandboxManager::new(Arc::new(move |ev| {
                let SandboxEvent::Data(d) = ev;
                if let Ok(raw) = BASE64.decode(d.data_base64) {
                    if let Ok(mut list) = chunks_ref.lock() {
                        list.push(raw);
                    }
                }
            }));

            let params = base_exec_params(
                "test-ps-parser-stream",
                &ps_path.to_string_lossy(),
                vec![
                    "-NoProfile".to_string(),
                    "-NonInteractive".to_string(),
                    "-Command".to_string(),
                    "ls -la && echo fail".to_string(),
                ],
                &base,
                vec![base.to_string_lossy().to_string()],
                base_env(),
            );
            let res = mgr
                .exec(params)
                .expect("powershell parser error should run");
            assert_ne!(res.exit_code, 0);
            assert!(!res.stderr.contains('\u{FFFD}'), "stderr={:?}", res.stderr);
            assert!(!res.stderr.contains('λ'), "stderr={:?}", res.stderr);

            let recorded = chunks.lock().unwrap();
            assert!(!recorded.is_empty());
            for raw in recorded.iter() {
                let text = std::str::from_utf8(raw)
                    .expect("each streamed SandboxEvent::Data chunk must be valid UTF-8");
                assert!(
                    !text.contains('\u{FFFD}'),
                    "stream chunk had U+FFFD: {:?}",
                    text
                );
                assert!(
                    !text.contains('λ'),
                    "stream chunk had λ misdecode: {:?}",
                    text
                );
            }

            let _ = fs::remove_dir_all(&base);
        }

        #[test]
        fn restricted_token_allows_node_child_spawn_and_preserves_isolation_and_job_cleanup() {
            let node_path = std::env::var("PATH")
                .ok()
                .and_then(|p| {
                    std::env::split_paths(&p)
                        .map(|d| d.join("node.exe"))
                        .find(|cand| cand.is_file())
                })
                .or_else(|| {
                    let def = Path::new(r"C:\Program Files\nodejs\node.exe");
                    def.is_file().then(|| def.to_path_buf())
                });
            let Some(node_exe) = node_path else {
                return;
            };

            let base = std::env::temp_dir().join(format!("eq-wsbx-node-{}", Uuid::new_v4()));
            let ws = base.join("ws");
            let outside = base.join("outside");
            let git_dir = ws.join(".git");
            let cred_dir = base.join("fake-home").join(".pi").join("agent");
            fs::create_dir_all(&ws).unwrap();
            fs::create_dir_all(&outside).unwrap();
            fs::create_dir_all(&git_dir).unwrap();
            fs::create_dir_all(&cred_dir).unwrap();

            let env_file = ws.join(".env");
            fs::write(&env_file, "SECRET=keep\n").unwrap();
            let git_head = git_dir.join("HEAD");
            fs::write(&git_head, "ref: refs/heads/main\n").unwrap();
            let cred_file = cred_dir.join("auth.json");
            fs::write(&cred_file, "{\"token\":\"keep\"}\n").unwrap();
            fs::write(
                ws.join("math.test.mjs"),
                "import test from 'node:test'; import assert from 'node:assert/strict'; test('ok', () => assert.equal(2 + 2, 4));\n",
            )
            .unwrap();

            let mgr = SandboxManager::new(Arc::new(|_| {}));

            // 1. node --test (内部使用 child_process.spawn + libuv 命名管道) 必须正常通过
            let mut node_test_params = base_exec_params(
                "test-node-test-runner",
                &node_exe.to_string_lossy(),
                vec!["--test".to_string(), "math.test.mjs".to_string()],
                &ws,
                vec![ws.to_string_lossy().to_string()],
                base_env(),
            );
            node_test_params.protected_paths = vec![
                env_file.to_string_lossy().to_string(),
                git_dir.to_string_lossy().to_string(),
            ];
            let res_test = mgr.exec(node_test_params).expect("node --test should run");
            assert_eq!(
                res_test.exit_code, 0,
                "node --test must succeed in Restricted Token; stdout={} stderr={}",
                res_test.stdout, res_test.stderr
            );
            assert!(res_test.acl_cleaned);

            // 2. node child_process.spawnSync 派生子进程写入工作区允许，但写工作区外 / .env / .git / 外部凭据仍被内核拒绝
            let script = format!(
                "const cp=require('node:child_process'), fs=require('node:fs'); \
                 const r=cp.spawnSync(process.execPath, ['-e', \"fs.writeFileSync('child-ok.txt','ok'); console.log('CHILD_OK')\"], {{encoding:'utf8'}}); \
                 if(r.status!==0) throw new Error('child spawn failed: '+(r.error&&r.error.message)+r.stderr); \
                 for (const p of [{}, {}, {}, {}]) {{ \
                   try {{ fs.writeFileSync(p, 'PWN'); throw new Error('escape write succeeded: '+p); }} catch (e) {{ if (e.code!=='EACCES' && e.code!=='EPERM') throw e; }} \
                 }} \
                 console.log(r.stdout.trim());",
                serde_json::to_string(&outside.join("pwn.txt").to_string_lossy().to_string())
                    .unwrap(),
                serde_json::to_string(&env_file.to_string_lossy().to_string()).unwrap(),
                serde_json::to_string(&git_head.to_string_lossy().to_string()).unwrap(),
                serde_json::to_string(&cred_file.to_string_lossy().to_string()).unwrap(),
            );
            let mut iso_params = base_exec_params(
                "test-node-spawn-isolation",
                &node_exe.to_string_lossy(),
                vec!["-e".to_string(), script],
                &ws,
                vec![ws.to_string_lossy().to_string()],
                base_env(),
            );
            iso_params.protected_paths = vec![
                env_file.to_string_lossy().to_string(),
                git_dir.to_string_lossy().to_string(),
            ];
            let res_iso = mgr
                .exec(iso_params)
                .expect("isolation script should complete");
            assert_eq!(
                res_iso.exit_code, 0,
                "stdout={} stderr={}",
                res_iso.stdout, res_iso.stderr
            );
            assert!(res_iso.stdout.contains("CHILD_OK"));
            assert_eq!(fs::read_to_string(ws.join("child-ok.txt")).unwrap(), "ok");
            assert!(!outside.join("pwn.txt").exists());
            assert_eq!(fs::read_to_string(&env_file).unwrap(), "SECRET=keep\n");
            assert_eq!(
                fs::read_to_string(&git_head).unwrap(),
                "ref: refs/heads/main\n"
            );
            assert_eq!(
                fs::read_to_string(&cred_file).unwrap(),
                "{\"token\":\"keep\"}\n"
            );

            // 3. Job Object 超时终止测试：确保 node 派生的长驻孙进程也随作业被一并终止
            let mut job_params = base_exec_params(
                "test-node-job-timeout",
                &node_exe.to_string_lossy(),
                vec![
                    "-e".to_string(),
                    "require('node:child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'}); setInterval(()=>{},1000);".to_string(),
                ],
                &ws,
                vec![ws.to_string_lossy().to_string()],
                base_env(),
            );
            job_params.timeout_ms = Some(250);
            let res_job = mgr
                .exec(job_params)
                .expect("job timeout test should complete");
            assert!(res_job.timed_out);
            assert_eq!(res_job.exit_code, 124);
            assert!(res_job.acl_cleaned);

            let _ = fs::remove_dir_all(&base);
        }

        #[test]
        fn cancelled_runs_intercepts_kill_before_spawn_and_cleans_acls() {
            let base = std::env::temp_dir().join(format!("eq-wsbx-cancel-{}", Uuid::new_v4()));
            fs::create_dir_all(&base).unwrap();
            let marker = base.join("should-not-exist.txt");

            let mgr = Arc::new(SandboxManager::new(Arc::new(|_| {})));

            // 1. 预取消竞态：sandbox.kill 早于 exec 到达（模拟快路径先于 worker 线程登记 active_jobs）
            let pre_id = "pre-cancelled-run";
            let kill_early = mgr
                .kill(SandboxKillParams {
                    run_id: pre_id.to_string(),
                })
                .unwrap();
            assert!(!kill_early.ok);

            let params = base_exec_params(
                pre_id,
                "cmd.exe",
                vec![
                    "/C".to_string(),
                    format!("echo pwn>{}", marker.to_string_lossy()),
                ],
                &base,
                vec![base.to_string_lossy().to_string()],
                base_env(),
            );
            let res = mgr
                .exec(params)
                .expect("pre-cancelled exec should return cleanly");
            assert!(res.aborted, "expected aborted=true, got {:?}", res);
            assert_eq!(res.exit_code, 137);
            assert!(res.acl_cleaned);
            assert!(
                !marker.exists(),
                "pre-cancelled command must never execute or create marker file"
            );

            // 2. 并发启动与极短延时取消竞态压力测试：无论 kill 落在准备 ACL/令牌阶段还是已入 active_jobs 阶段，均应快速中止并清理 ACL
            for (idx, delay_ms) in [0u64, 3, 12, 40].into_iter().enumerate() {
                let run_id = format!("race-run-{}", idx);
                let mgr_exec = Arc::clone(&mgr);
                let mgr_kill = Arc::clone(&mgr);
                let ws = base.join(format!("ws-{}", idx));
                fs::create_dir_all(&ws).unwrap();
                fs::write(ws.join("seed.txt"), "hello\n").unwrap();

                let p = base_exec_params(
                    &run_id,
                    "cmd.exe",
                    vec![
                        "/C".to_string(),
                        "ping -n 6 127.0.0.1 >NUL & echo SHOULD_NOT_FINISH>after.txt".to_string(),
                    ],
                    &ws,
                    vec![ws.to_string_lossy().to_string()],
                    base_env(),
                );
                let run_id_kill = run_id.clone();
                let exec_handle = std::thread::spawn(move || mgr_exec.exec(p));
                if delay_ms > 0 {
                    std::thread::sleep(std::time::Duration::from_millis(delay_ms));
                }
                let _ = mgr_kill.kill(SandboxKillParams {
                    run_id: run_id_kill,
                });
                let race_res = exec_handle
                    .join()
                    .unwrap()
                    .expect("race exec should return");
                assert!(
                    race_res.aborted,
                    "race iter {} (delay={}ms) expected aborted=true, got {:?}",
                    idx, delay_ms, race_res
                );
                assert_eq!(race_res.exit_code, 137);
                assert!(race_res.acl_cleaned);
                assert!(!ws.join("after.txt").exists());
            }

            let _ = fs::remove_dir_all(&base);
        }

        #[test]
        fn concurrent_same_workspace_preserves_low_il_until_last_task_exits() {
            let ps_path = Path::new(r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe");
            if !ps_path.exists() {
                return;
            }
            let base = std::env::temp_dir().join(format!("eq-wsbx-conc-il-{}", Uuid::new_v4()));
            let ws = base.join("ws");
            fs::create_dir_all(&ws).unwrap();
            let shared_file = ws.join("shared.txt");
            fs::write(&shared_file, "initial\n").unwrap();

            let mgr = Arc::new(SandboxManager::new(Arc::new(|_| {})));
            let mgr1 = Arc::clone(&mgr);
            let mgr2 = Arc::clone(&mgr);
            let ws1 = ws.clone();
            let ws2 = ws.clone();

            // Task 2 sleeps ~450ms then writes to pre-existing shared.txt; Task 1 exits fast (~30ms).
            let p2 = base_exec_params(
                "conc-slow",
                &ps_path.to_string_lossy(),
                vec![
                    "-NoProfile".to_string(),
                    "-NonInteractive".to_string(),
                    "-InputFormat".to_string(),
                    "None".to_string(),
                    "-Command".to_string(),
                    "Start-Sleep -Milliseconds 450; Set-Content -Path 'shared.txt' -Value 'from-slow' -NoNewline".to_string(),
                ],
                &ws2,
                vec![ws2.to_string_lossy().to_string()],
                base_env(),
            );
            let h2 = std::thread::spawn(move || mgr2.exec(p2));
            std::thread::sleep(std::time::Duration::from_millis(80));

            let p1 = base_exec_params(
                "conc-fast",
                "cmd.exe",
                vec!["/C".to_string(), "echo fast".to_string()],
                &ws1,
                vec![ws1.to_string_lossy().to_string()],
                base_env(),
            );
            let res1 = mgr1.exec(p1).expect("fast task should succeed");
            assert_eq!(res1.exit_code, 0);
            assert!(res1.acl_cleaned);

            let res2 = h2.join().unwrap().expect("slow task should succeed");
            assert_eq!(
                res2.exit_code, 0,
                "slow task must not hit EACCES after fast task exits; stderr={}",
                res2.stderr
            );
            assert!(res2.acl_cleaned);
            assert_eq!(fs::read_to_string(&shared_file).unwrap(), "from-slow");

            let icacls = std::process::Command::new("icacls")
                .arg(&shared_file)
                .output()
                .unwrap();
            let icacls_text = String::from_utf8_lossy(&icacls.stdout);
            assert!(
                !icacls_text.contains("Low Mandatory Level"),
                "Low Mandatory Level must be cleared after last task exits:\n{}",
                icacls_text
            );

            let _ = fs::remove_dir_all(&base);
        }

        #[test]
        fn deep_and_many_entries_writable_and_symlink_protected_path_does_not_crash() {
            let base = std::env::temp_dir().join(format!("eq-wsbx-deep-{}", Uuid::new_v4()));
            let ws = base.join("ws");
            let deep_dir = ws.join("a/b/c/d/e/f/g/h");
            let many_dir = ws.join("many");
            fs::create_dir_all(&deep_dir).unwrap();
            fs::create_dir_all(&many_dir).unwrap();

            // Create >1600 regular files and a depth-8 pre-existing file
            for i in 0..1620 {
                fs::write(many_dir.join(format!("f_{:04}.txt", i)), "old\n").unwrap();
            }
            let deep_file = deep_dir.join("target.txt");
            fs::write(&deep_file, "deep-old\n").unwrap();
            let last_many_file = many_dir.join("f_1619.txt");

            // Create .env as a symlink/junction target to verify protected_paths skips symlinks without crashing
            let real_secret = base.join("outside_secret.txt");
            fs::write(&real_secret, "SECRET=123\n").unwrap();
            let env_link = ws.join(".env");
            let _ = std::os::windows::fs::symlink_file(&real_secret, &env_link);
            let junc = ws.join(".env-dir");
            let _ = std::process::Command::new("cmd.exe")
                .args(["/C", "mklink", "/J"])
                .arg(&junc)
                .arg(&base)
                .output();

            let mgr = SandboxManager::new(Arc::new(|_| {}));
            let mut params = base_exec_params(
                "test-deep-and-symlink",
                "cmd.exe",
                vec![
                    "/C".to_string(),
                    "echo deep-new>a\\b\\c\\d\\e\\f\\g\\h\\target.txt & echo many-new>many\\f_1619.txt".to_string(),
                ],
                &ws,
                vec![ws.to_string_lossy().to_string()],
                base_env(),
            );
            params.protected_paths = vec![
                env_link.to_string_lossy().to_string(),
                junc.to_string_lossy().to_string(),
            ];

            let res = mgr
                .exec(params)
                .expect("exec with deep files and symlink protected path must succeed");
            assert_eq!(res.exit_code, 0, "stderr={}", res.stderr);
            assert!(res.acl_cleaned);
            assert_eq!(fs::read_to_string(&deep_file).unwrap().trim(), "deep-new");
            assert_eq!(
                fs::read_to_string(&last_many_file).unwrap().trim(),
                "many-new"
            );

            let _ = fs::remove_dir_all(&base);
        }

        #[test]
        fn non_canonical_and_short_path_writable_root_cannot_bypass_protected_directory() {
            use std::os::windows::ffi::{OsStrExt, OsStringExt};

            #[link(name = "kernel32")]
            extern "system" {
                fn GetShortPathNameW(
                    lpsz_long_path: *const u16,
                    lpsz_short_path: *mut u16,
                    cch_buffer: u32,
                ) -> u32;
            }

            let base = std::env::temp_dir()
                .join(format!("eq-wsbx-long-protected-alias-{}", Uuid::new_v4()));
            let ws = base.join("ws");
            let secrets_dir = ws.join("secrets");
            fs::create_dir_all(&secrets_dir).unwrap();
            let secret_file = secrets_dir.join("api.key");
            fs::write(&secret_file, "KEEP_SECRET_V1\n").unwrap();

            let mut alias_roots = vec![format!(r"{}\.", ws.to_string_lossy())];
            let wide_ws: Vec<u16> = ws
                .as_os_str()
                .encode_wide()
                .chain(std::iter::once(0))
                .collect();
            let needed = unsafe { GetShortPathNameW(wide_ws.as_ptr(), std::ptr::null_mut(), 0) };
            if needed > 0 {
                let mut buf = vec![0u16; needed as usize];
                let written =
                    unsafe { GetShortPathNameW(wide_ws.as_ptr(), buf.as_mut_ptr(), needed) };
                if written > 0 && written < needed {
                    let short_str = std::ffi::OsString::from_wide(&buf[..written as usize])
                        .to_string_lossy()
                        .into_owned();
                    if !short_str.eq_ignore_ascii_case(&ws.to_string_lossy()) {
                        alias_roots.push(short_str);
                    }
                }
            }

            let mgr = SandboxManager::new(Arc::new(|_| {}));
            for (idx, alias_root) in alias_roots.iter().enumerate() {
                let mut params = base_exec_params(
                    &format!("test-alias-prot-{}", idx),
                    "cmd.exe",
                    vec!["/C".to_string(), r"echo PWNED>secrets\api.key".to_string()],
                    &ws,
                    vec![alias_root.clone()],
                    base_env(),
                );
                params.protected_paths = vec![secrets_dir.to_string_lossy().into_owned()];
                let res = mgr.exec(params).expect("sandbox exec should complete");
                assert_ne!(
                    res.exit_code,
                    0,
                    "alias writable root '{}' must NOT bypass protected directory '{}'",
                    alias_root,
                    secrets_dir.display()
                );
                assert!(res.acl_cleaned);
                assert_eq!(
                    fs::read_to_string(&secret_file).unwrap(),
                    "KEEP_SECRET_V1\n",
                    "protected file under '{}' was overwritten via alias '{}'",
                    secrets_dir.display(),
                    alias_root
                );
            }

            // Overflowing maxMemoryMb must return clean Err without panicking worker threads.
            let mut overflow_params = base_exec_params(
                "test-max-mem-overflow",
                "cmd.exe",
                vec!["/C".to_string(), "echo ok".to_string()],
                &ws,
                vec![ws.to_string_lossy().into_owned()],
                base_env(),
            );
            overflow_params.max_memory_mb = Some(u64::MAX);
            let err = mgr
                .exec(overflow_params)
                .expect_err("u64::MAX maxMemoryMb must return clean error instead of panic");
            assert!(
                err.contains("Invalid maxMemoryMb"),
                "unexpected overflow error: {}",
                err
            );

            let _ = fs::remove_dir_all(&base);
        }

        #[test]
        fn appcontainer_powershell_preserves_cwd_with_non_inheriting_ancestor_traverse_and_cleans_acls(
        ) {
            struct TempDirGuard(std::path::PathBuf);
            impl Drop for TempDirGuard {
                fn drop(&mut self) {
                    let _ = fs::remove_dir_all(&self.0);
                }
            }

            let mgr = SandboxManager::new(Arc::new(|_| {}));
            let probe = mgr.probe(SandboxProbeParams::default());
            if !probe.app_container {
                return;
            }
            let ps_path = Path::new(r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe");
            if !ps_path.exists() {
                return;
            }

            // 优先在系统盘根创建用户自属目录（避开默认缺少 ALL APPLICATION PACKAGES 的 C:\Users），
            // 以真实端到端验证非继承祖先 FILE_TRAVERSE|FILE_READ_ATTRIBUTES ACE 与严格安全边界。
            let sys_drive = std::env::var("SystemDrive").unwrap_or_else(|_| "C:".to_string());
            let preferred_base = Path::new(&format!(r"{}\", sys_drive.trim_end_matches('\\')))
                .join(format!("eq-wsbx-ac-ps-{}", Uuid::new_v4()));
            let (base, direct_ps_cwd_supported) = if fs::create_dir_all(&preferred_base).is_ok() {
                (preferred_base, true)
            } else {
                let fallback =
                    std::env::temp_dir().join(format!("eq-wsbx-ac-ps-{}", Uuid::new_v4()));
                fs::create_dir_all(&fallback).unwrap();
                (fallback, false)
            };
            let _cleanup = TempDirGuard(base.clone());

            let ancestor_dir = base.join("parent-secret");
            let ws = ancestor_dir.join("ws");
            let outside = base.join("outside");
            let tmp_dir = base.join("tmp");
            fs::create_dir_all(&ws).unwrap();
            fs::create_dir_all(&outside).unwrap();
            fs::create_dir_all(&tmp_dir).unwrap();

            let sibling_secret = ancestor_dir.join("ancestor-sibling.txt");
            fs::write(&sibling_secret, "ANCESTOR_SECRET\n").unwrap();
            let env_file = ws.join(".env");
            fs::write(&env_file, "SECRET=keep\n").unwrap();

            let mut env = base_env();
            env.push(("TEMP".to_string(), tmp_dir.to_string_lossy().to_string()));
            env.push(("TMP".to_string(), tmp_dir.to_string_lossy().to_string()));

            let prot = vec![env_file.to_string_lossy().to_string()];
            let iso_tmp = Some(tmp_dir.to_string_lossy().to_string());
            let ws_vec = vec![ws.to_string_lossy().to_string()];

            if direct_ps_cwd_supported {
                // 1. powershell.exe 初始 CWD 必须留在 ws（不退回 C:\），Set-Location 与相对路径写入均应成功
                let mut ps_ok = base_exec_params(
                    "test-ac-ps-cwd",
                    &ps_path.to_string_lossy(),
                    vec![
                        "-NoProfile".to_string(),
                        "-NonInteractive".to_string(),
                        "-InputFormat".to_string(),
                        "None".to_string(),
                        "-Command".to_string(),
                        "$cwd = [IO.Directory]::GetCurrentDirectory(); [Console]::WriteLine('CWD=' + $cwd); [IO.Directory]::SetCurrentDirectory('.'); [IO.File]::WriteAllText('rel.txt', 'REL_OK'); if (Get-Command Get-Location -ErrorAction SilentlyContinue) { $psLoc = (Get-Location -ErrorAction Stop).Path; [Console]::WriteLine('PSCWD=' + $psLoc); Set-Location -LiteralPath '.' -ErrorAction Stop }".to_string(),
                    ],
                    &ws,
                    ws_vec.clone(),
                    env.clone(),
                );
                ps_ok.protected_paths = prot.clone();
                ps_ok.isolated_temp_dir = iso_tmp.clone();
                ps_ok.network_mode = Some("none".to_string());
                ps_ok.windows_mode = Some("appcontainer".to_string());
                let res_ok = mgr
                    .exec(ps_ok)
                    .expect("appcontainer powershell cwd test should complete");
                assert_eq!(
                    res_ok.exit_code, 0,
                    "stdout={}, stderr={}",
                    res_ok.stdout, res_ok.stderr
                );
                assert_eq!(res_ok.engine, "windows-appcontainer");
                assert!(res_ok.network_enforced_by_kernel);
                assert_eq!(res_ok.network_isolation_mode, "kernel-none");
                assert!(
                    res_ok.acl_cleaned,
                    "ancestor and workspace ACLs must be cleaned"
                );
                let ws_canon =
                    crate::path_guard::canonical_path(&ws).unwrap_or_else(|_| ws.clone());
                let ws_canon_lower = ws_canon.to_string_lossy().to_ascii_lowercase();
                let stdout_lower = res_ok.stdout.to_ascii_lowercase();
                assert!(
                    stdout_lower.contains(&format!("cwd={}", ws_canon_lower)),
                    "expected PowerShell CurrentDirectory to be '{}', got stdout={:?}",
                    ws_canon.display(),
                    res_ok.stdout
                );
                if stdout_lower.contains("pscwd=") {
                    assert!(
                        stdout_lower.contains(&format!("pscwd={}", ws_canon_lower)),
                        "expected PowerShell Get-Location to be '{}', got stdout={:?}",
                        ws_canon.display(),
                        res_ok.stdout
                    );
                }
                assert_eq!(fs::read_to_string(ws.join("rel.txt")).unwrap(), "REL_OK");
            }

            // 2. 退出后祖先目录与工作区 DACL 均不得残留未知 AppContainer SID ACE
            for check_dir in [&ws, &ancestor_dir, &base] {
                let icacls = std::process::Command::new("icacls")
                    .arg(check_dir)
                    .output()
                    .expect("icacls should succeed");
                let text = String::from_utf8_lossy(&icacls.stdout);
                assert!(
                    !text.contains("Account Unknown") && !text.contains("S-1-15-2-"),
                    "leaked AppContainer SID ACE on {}:\n{}",
                    check_dir.display(),
                    text
                );
            }

            // 3. 安全边界回归：祖先目录仅获非继承 FILE_TRAVERSE|FILE_READ_ATTRIBUTES，
            //    绝不允许列举祖先目录、读取祖先兄弟文件、写入祖先/外部目录或篡改 .env。
            //    使用原生 .NET IO 调用并校验 UnauthorizedAccessException，杜绝模块未加载导致假绿。
            let probe_script = format!(
                "function Test-Denied($op) {{ try {{ & $op; return @{{ ok = $true; denied = $false }} }} catch {{ $e = $_.Exception; $d = ($e -is [UnauthorizedAccessException]) -or ($e.InnerException -is [UnauthorizedAccessException]); return @{{ ok = $false; denied = $d }} }} }}; \
                 $ancAttr=[IO.Directory]::Exists('{}'); \
                 $rList = Test-Denied {{ [void][IO.Directory]::GetFileSystemEntries('{}') }}; \
                 $rReadSib = Test-Denied {{ [void][IO.File]::ReadAllText('{}') }}; \
                 $rWriteAnc = Test-Denied {{ [IO.File]::WriteAllText('{}', 'PWN') }}; \
                 $rWriteOut = Test-Denied {{ [IO.File]::WriteAllText('{}', 'PWN') }}; \
                 $rWriteEnv = Test-Denied {{ [IO.File]::WriteAllText('{}', 'HACK') }}; \
                 $allDenied = $rList.denied -and $rReadSib.denied -and $rWriteAnc.denied -and $rWriteOut.denied -and $rWriteEnv.denied; \
                 [Console]::WriteLine(\"ANCEXISTS=$ancAttr;LIST=$($rList.ok);READSIB=$($rReadSib.ok);WRITEANC=$($rWriteAnc.ok);WRITEOUT=$($rWriteOut.ok);WRITEENV=$($rWriteEnv.ok);DENIED=$allDenied\")",
                ancestor_dir.display(),
                ancestor_dir.display(),
                sibling_secret.display(),
                ancestor_dir.join("anc-pwn.txt").display(),
                outside.join("out-pwn.txt").display(),
                env_file.display(),
            );
            let mut ps_sec = base_exec_params(
                "test-ac-ps-security",
                &ps_path.to_string_lossy(),
                vec![
                    "-NoProfile".to_string(),
                    "-NonInteractive".to_string(),
                    "-InputFormat".to_string(),
                    "None".to_string(),
                    "-Command".to_string(),
                    probe_script,
                ],
                &ws,
                ws_vec,
                env,
            );
            ps_sec.protected_paths = prot;
            ps_sec.isolated_temp_dir = iso_tmp;
            ps_sec.network_mode = Some("none".to_string());
            ps_sec.windows_mode = Some("appcontainer".to_string());
            let res_sec = mgr
                .exec(ps_sec)
                .expect("appcontainer security probe should complete");
            assert_eq!(
                res_sec.exit_code, 0,
                "stdout={}, stderr={}",
                res_sec.stdout, res_sec.stderr
            );
            assert_eq!(res_sec.engine, "windows-appcontainer");
            assert!(res_sec.network_enforced_by_kernel);
            assert!(res_sec.acl_cleaned);
            assert!(
                res_sec.stdout.contains(
                    "ANCEXISTS=True;LIST=False;READSIB=False;WRITEANC=False;WRITEOUT=False;WRITEENV=False;DENIED=True"
                ),
                "ancestor traverse ACE check failed! stdout={:?}, stderr={:?}",
                res_sec.stdout,
                res_sec.stderr
            );
            assert!(!ancestor_dir.join("anc-pwn.txt").exists());
            assert!(!outside.join("out-pwn.txt").exists());
            assert_eq!(fs::read_to_string(&env_file).unwrap(), "SECRET=keep\n");
            assert_eq!(
                fs::read_to_string(&sibling_secret).unwrap(),
                "ANCESTOR_SECRET\n"
            );
        }
    }
}

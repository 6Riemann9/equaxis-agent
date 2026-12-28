#[cfg(test)]
mod suite {
    use super::super::shadow_git::{format_utc_millis, sha256_hex};
    #[cfg(windows)]
    use super::super::types::CREATE_NO_WINDOW;
    use super::super::*;
    use std::fs;
    #[cfg(windows)]
    use std::os::windows::process::CommandExt;
    use std::path::{Path, PathBuf};
    use std::process::Command as StdCommand;
    use uuid::Uuid;

    struct TempDirGuard {
        path: PathBuf,
    }

    impl TempDirGuard {
        fn new(prefix: &str) -> Self {
            let dir = std::env::temp_dir().join(format!("{}-{}", prefix, Uuid::new_v4()));
            fs::create_dir_all(&dir).expect("create temp dir");
            Self { path: dir }
        }
    }

    impl Drop for TempDirGuard {
        fn drop(&mut self) {
            if let Ok(canon) = crate::path_guard::canonical_path(&self.path) {
                let project_data_dir =
                    super::super::shadow_git::resolve_equaxis_project_data_dir(&canon);
                let _ = fs::remove_dir_all(&project_data_dir);
            }
            let _ = fs::remove_dir_all(&self.path);
        }
    }

    fn restore_after_preview(
        mut params: CheckpointRestoreParams,
    ) -> Result<CheckpointRestoreResult, String> {
        let preview = checkpoint_restore(CheckpointRestoreParams {
            dry_run: Some(true),
            ..params.clone()
        })?;
        params.preview_hash = Some(preview.preview_hash);
        checkpoint_restore(params)
    }

    #[test]
    fn checkpoint_restore_rejects_stale_edits_additions_and_deletions_before_mutation() {
        let ws = TempDirGuard::new("equaxis-chk-stale");
        let cwd = ws.path.to_string_lossy().into_owned();
        let modified = ws.path.join("tracked.txt");
        let deleted = ws.path.join("removed.txt");
        let added = ws.path.join("generated.txt");
        let user = ws.path.join("personal.txt");
        fs::write(&modified, "base").unwrap();
        fs::write(&deleted, "original").unwrap();
        let snap = checkpoint_snapshot(CheckpointSnapshotParams {
            cwd: cwd.clone(),
            shadow_dir: None,
            label: None,
            max_file_bytes: Some(64),
        })
        .unwrap();
        fs::write(&modified, "edit").unwrap();
        fs::remove_file(&deleted).unwrap();
        fs::write(&added, "new").unwrap();
        let params = CheckpointRestoreParams {
            cwd,
            shadow_dir: None,
            id: Some(snap.id),
            commit: None,
            dry_run: Some(false),
            preview_hash: None,
            max_file_bytes: Some(64),
        };
        assert!(checkpoint_restore(params.clone())
            .unwrap_err()
            .contains("CHECKPOINT_PREVIEW_REQUIRED"));
        for i in 0..6 {
            let preview = checkpoint_restore(CheckpointRestoreParams {
                dry_run: Some(true),
                ..params.clone()
            })
            .unwrap();
            assert!(preview.preview_hash.starts_with("shadow-v1:"));
            match i {
                0 => fs::write(&modified, "user").unwrap(),
                1 => fs::write(&added, "own").unwrap(),
                2 => fs::write(&user, "personal").unwrap(),
                3 => fs::remove_file(&modified).unwrap(),
                4 => fs::write(&deleted, "recreated").unwrap(),
                _ => fs::write(&deleted, vec![1; 65]).unwrap(),
            }
            let before = [&modified, &deleted, &added, &user].map(|p| fs::read(p).ok());
            let error = checkpoint_restore(CheckpointRestoreParams {
                preview_hash: Some(preview.preview_hash),
                ..params.clone()
            })
            .unwrap_err();
            assert!(error.contains("CHECKPOINT_PREVIEW_CHANGED"), "{error}");
            assert_eq!(
                before,
                [&modified, &deleted, &added, &user].map(|p| fs::read(p).ok())
            );
            fs::write(&modified, "edit").unwrap();
            fs::write(&added, "new").unwrap();
            let _ = fs::remove_file(&deleted);
            let _ = fs::remove_file(&user);
        }
        restore_after_preview(params).unwrap();
        assert_eq!(fs::read_to_string(modified).unwrap(), "base");
        assert_eq!(fs::read_to_string(deleted).unwrap(), "original");
        assert!(!added.exists());
    }

    fn run_user_git(cwd: &Path, args: &[&str]) -> String {
        let mut cmd = StdCommand::new("git");
        cmd.current_dir(cwd)
            .env("GIT_AUTHOR_NAME", "Real User")
            .env("GIT_AUTHOR_EMAIL", "real@example.com")
            .env("GIT_COMMITTER_NAME", "Real User")
            .env("GIT_COMMITTER_EMAIL", "real@example.com")
            .args(args);
        #[cfg(windows)]
        {
            cmd.creation_flags(CREATE_NO_WINDOW);
        }
        let out = cmd.output().expect("spawn user git");
        assert!(
            out.status.success(),
            "user git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    }

    fn count_git_objects(git_dir: &Path) -> usize {
        let obj_dir = git_dir.join("objects");
        let mut count = 0usize;
        let Ok(entries) = fs::read_dir(&obj_dir) else {
            return 0;
        };
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.len() == 2 && name.chars().all(|c| c.is_ascii_hexdigit()) {
                if let Ok(sub) = fs::read_dir(entry.path()) {
                    count += sub.filter_map(|r| r.ok()).count();
                }
            }
        }
        count
    }

    #[test]
    fn sha256_and_utc_formatter_are_deterministic() {
        assert_eq!(
            sha256_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert_eq!(format_utc_millis(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(
            format_utc_millis(1_700_000_000_123),
            "2023-11-14T22:13:20.123Z"
        );
    }

    #[test]
    fn snapshot_diff_restore_closed_loop_with_shell_mutations_and_unicode() {
        let ws = TempDirGuard::new("equaxis-chk-loop");
        fs::create_dir_all(ws.path.join("src")).unwrap();
        fs::create_dir_all(ws.path.join("中文 目录")).unwrap();
        fs::write(ws.path.join("src/main.txt"), "line1\nline2\n").unwrap();
        fs::write(ws.path.join("delete_me.txt"), "keep until restored\n").unwrap();
        fs::write(ws.path.join("中文 目录/笔记.txt"), "初始内容\r\n").unwrap();
        fs::write(ws.path.join("-dash-file.txt"), "dash\n").unwrap();

        let cwd_str = ws.path.to_string_lossy().into_owned();

        // 1. 首次快照
        let s1 = checkpoint_snapshot(CheckpointSnapshotParams {
            cwd: cwd_str.clone(),
            shadow_dir: None,
            label: Some("initial".to_string()),
            max_file_bytes: None,
        })
        .expect("s1");
        assert_eq!(s1.file_count, 4);
        assert_eq!(s1.changed_count, 4);
        assert_eq!(s1.skipped_large_files, 0);
        assert!(Path::new(&s1.shadow_dir).join("HEAD").is_file());
        assert!(Path::new(&s1.shadow_dir).join("info/exclude").is_file());

        // 2. 模拟 Shell / Agent 对工作区进行增、删、改（含新子目录）
        fs::write(
            ws.path.join("src/main.txt"),
            "line1\nline2-edited\nline3-added\n",
        )
        .unwrap();
        fs::remove_file(ws.path.join("delete_me.txt")).unwrap();
        fs::create_dir_all(ws.path.join("extra_dir/sub")).unwrap();
        fs::write(
            ws.path.join("extra_dir/sub/new.txt"),
            "post-snapshot file\n",
        )
        .unwrap();

        // 3. 对比 s1 与当前工作区
        let diff_wt = checkpoint_diff(CheckpointDiffParams {
            cwd: cwd_str.clone(),
            shadow_dir: None,
            from: Some(s1.id.clone()),
            to: None,
            id: None,
            max_diff_bytes: None,
            max_file_bytes: None,
        })
        .expect("diff vs worktree");
        assert_eq!(diff_wt.to, None);
        assert!(diff_wt.added >= 3);
        assert!(diff_wt.removed >= 2);
        assert!(diff_wt
            .files
            .iter()
            .any(|f| f.path == "src/main.txt" && f.status == "modified"));
        assert!(diff_wt
            .files
            .iter()
            .any(|f| f.path == "delete_me.txt" && f.status == "deleted"));
        assert!(diff_wt
            .files
            .iter()
            .any(|f| f.path == "extra_dir/sub/new.txt" && f.status == "added"));
        assert!(diff_wt.unified_diff.contains("line2-edited"));

        // 4. 创建第二个快照并验证 list 倒序与双快照对比
        let s2 = checkpoint_snapshot(CheckpointSnapshotParams {
            cwd: cwd_str.clone(),
            shadow_dir: None,
            label: Some("after-edit".to_string()),
            max_file_bytes: None,
        })
        .expect("s2");
        assert_eq!(s2.changed_count, 3);

        let listed = checkpoint_list(CheckpointListParams {
            cwd: cwd_str.clone(),
            shadow_dir: None,
            limit: None,
        })
        .expect("list");
        assert_eq!(listed.checkpoints.len(), 2);
        assert_eq!(listed.checkpoints[0].id, s2.id);
        assert_eq!(listed.checkpoints[0].label, "after-edit");
        assert_eq!(listed.checkpoints[1].id, s1.id);
        assert_eq!(listed.checkpoints[1].label, "initial");

        let diff_snaps = checkpoint_diff(CheckpointDiffParams {
            cwd: cwd_str.clone(),
            shadow_dir: None,
            from: Some(s1.id.clone()),
            to: Some(s2.id.clone()),
            id: None,
            max_diff_bytes: None,
            max_file_bytes: None,
        })
        .expect("diff s1->s2");
        assert_eq!(diff_snaps.to.as_deref(), Some(s2.id.as_str()));
        assert_eq!(diff_snaps.files.len(), 3);

        // 5. dryRun 不修改磁盘文件
        let dry = checkpoint_restore(CheckpointRestoreParams {
            cwd: cwd_str.clone(),
            shadow_dir: None,
            id: Some(s1.id.clone()),
            commit: None,
            dry_run: Some(true),
            preview_hash: None,
            max_file_bytes: None,
        })
        .expect("dryRun restore");
        assert!(dry.dry_run);
        assert!(dry.restored_files.contains(&"src/main.txt".to_string()));
        assert!(dry.restored_files.contains(&"delete_me.txt".to_string()));
        assert!(dry
            .deleted_files
            .contains(&"extra_dir/sub/new.txt".to_string()));
        assert!(ws.path.join("extra_dir/sub/new.txt").exists());
        assert!(!ws.path.join("delete_me.txt").exists());

        // 6. 正式恢复至 s1：修改恢复、删除恢复、新增文件及空目录清理、且保留历史快照可再次前进到 s2
        let res = checkpoint_restore(CheckpointRestoreParams {
            cwd: cwd_str.clone(),
            shadow_dir: None,
            id: Some(s1.id.clone()),
            commit: None,
            dry_run: Some(false),
            preview_hash: Some(dry.preview_hash),
            max_file_bytes: None,
        })
        .expect("real restore");
        assert!(res.ok);
        assert!(!res.dry_run);
        assert_eq!(
            fs::read_to_string(ws.path.join("src/main.txt")).unwrap(),
            "line1\nline2\n"
        );
        assert_eq!(
            fs::read_to_string(ws.path.join("delete_me.txt")).unwrap(),
            "keep until restored\n"
        );
        assert_eq!(
            fs::read_to_string(ws.path.join("中文 目录/笔记.txt")).unwrap(),
            "初始内容\r\n"
        );
        assert!(!ws.path.join("extra_dir").exists());

        // 仍可前进恢复至 s2
        restore_after_preview(CheckpointRestoreParams {
            cwd: cwd_str,
            shadow_dir: None,
            id: Some(s2.commit),
            commit: None,
            dry_run: Some(false),
            preview_hash: None,
            max_file_bytes: None,
        })
        .expect("forward restore s2");
        assert!(ws.path.join("extra_dir/sub/new.txt").exists());
        assert!(!ws.path.join("delete_me.txt").exists());
    }

    #[test]
    fn zero_pollution_of_real_git_and_preserves_excluded_dirs() {
        let ws = TempDirGuard::new("equaxis-chk-isolated");
        fs::write(ws.path.join(".gitignore"), ".pi/\n").unwrap();
        fs::write(ws.path.join("tracked.txt"), "base\n").unwrap();
        run_user_git(&ws.path, &["init"]);
        run_user_git(&ws.path, &["add", ".gitignore", "tracked.txt"]);
        run_user_git(&ws.path, &["commit", "-m", "user initial commit"]);

        // 在用户真实仓库制造 staged + unstaged 状态
        fs::write(ws.path.join("tracked.txt"), "staged-content\n").unwrap();
        run_user_git(&ws.path, &["add", "tracked.txt"]);
        fs::write(ws.path.join("tracked.txt"), "unstaged-content\n").unwrap();

        // 创建所有必须被 exclude 的目录及内容（刻意不写入 .gitignore，验证影子仓库 info/exclude 生效）
        for dir in [
            "node_modules/pkg",
            "target/debug",
            "dist",
            "build",
            ".next",
            ".pi/runtime/state",
        ] {
            fs::create_dir_all(ws.path.join(dir)).unwrap();
            fs::write(ws.path.join(dir).join("keep.dat"), "must-survive").unwrap();
        }

        let head_before = run_user_git(&ws.path, &["rev-parse", "HEAD"]);
        let branch_before = run_user_git(&ws.path, &["rev-parse", "--abbrev-ref", "HEAD"]);
        let status_before = run_user_git(&ws.path, &["status", "--porcelain"]);
        let staged_before = run_user_git(&ws.path, &["diff", "--cached"]);
        let reflog_before = run_user_git(&ws.path, &["reflog"]);

        let cwd_str = ws.path.to_string_lossy().into_owned();
        let s1 = checkpoint_snapshot(CheckpointSnapshotParams {
            cwd: cwd_str.clone(),
            shadow_dir: None,
            label: Some("isolated".to_string()),
            max_file_bytes: None,
        })
        .expect("s1");

        // 快照不应包含 node_modules/target/dist/build/.next/.pi/runtime/.git
        assert_eq!(s1.file_count, 2);

        // 快照后在这些忽略目录新增文件，并新增普通 untracked 文件
        fs::write(ws.path.join("node_modules/pkg/added.js"), "keep-me").unwrap();
        fs::write(ws.path.join(".pi/runtime/extra.json"), "{}").unwrap();
        fs::write(ws.path.join("target/debug/bin.dat"), "keep-bin").unwrap();
        fs::write(ws.path.join("tracked.txt"), "mutated-by-agent\n").unwrap();
        fs::write(ws.path.join("agent_temp.txt"), "delete-me").unwrap();

        let restore_res = restore_after_preview(CheckpointRestoreParams {
            cwd: cwd_str,
            shadow_dir: None,
            id: Some(s1.id),
            commit: None,
            dry_run: Some(false),
            preview_hash: None,
            max_file_bytes: None,
        })
        .expect("restore");

        assert!(restore_res
            .restored_files
            .contains(&"tracked.txt".to_string()));
        assert!(restore_res
            .deleted_files
            .contains(&"agent_temp.txt".to_string()));
        assert!(!ws.path.join("agent_temp.txt").exists());

        // 所有忽略目录及其后续新增文件必须完好无损
        assert_eq!(
            fs::read_to_string(ws.path.join("node_modules/pkg/added.js")).unwrap(),
            "keep-me"
        );
        assert_eq!(
            fs::read_to_string(ws.path.join(".pi/runtime/extra.json")).unwrap(),
            "{}"
        );
        assert_eq!(
            fs::read_to_string(ws.path.join("target/debug/bin.dat")).unwrap(),
            "keep-bin"
        );
        assert!(ws.path.join("dist/keep.dat").is_file());
        assert!(ws.path.join("build/keep.dat").is_file());
        assert!(ws.path.join(".next/keep.dat").is_file());

        // 用户真实 .git 分支、提交、暂存区、reflog 零污染
        assert_eq!(run_user_git(&ws.path, &["rev-parse", "HEAD"]), head_before);
        assert_eq!(
            run_user_git(&ws.path, &["rev-parse", "--abbrev-ref", "HEAD"]),
            branch_before
        );
        assert_eq!(
            run_user_git(&ws.path, &["status", "--porcelain"]),
            status_before
        );
        assert_eq!(run_user_git(&ws.path, &["diff", "--cached"]), staged_before);
        assert_eq!(run_user_git(&ws.path, &["reflog"]), reflog_before);
    }

    #[test]
    fn git_object_dedup_large_file_skip_and_diff_truncation() {
        let ws = TempDirGuard::new("equaxis-chk-dedup");
        let custom_shadow = ".custom-shadow/repo.git";
        let big_payload = "A".repeat(4096);
        let normal_payload = "hello world\n";
        fs::write(ws.path.join("normal.txt"), normal_payload).unwrap();
        fs::write(ws.path.join("oversized.bin"), &big_payload).unwrap();

        let cwd_str = ws.path.to_string_lossy().into_owned();
        let s1 = checkpoint_snapshot(CheckpointSnapshotParams {
            cwd: cwd_str.clone(),
            shadow_dir: Some(custom_shadow.to_string()),
            label: Some("first".to_string()),
            max_file_bytes: Some(1024),
        })
        .expect("s1");
        assert_eq!(s1.file_count, 1);
        assert_eq!(s1.skipped_large_files, 1);

        let objects_after_s1 = count_git_objects(Path::new(&s1.shadow_dir));

        // 再次快照无任何变更：Git 复用既有 tree/blob 对象，changedCount 为 0
        let s2 = checkpoint_snapshot(CheckpointSnapshotParams {
            cwd: cwd_str.clone(),
            shadow_dir: Some(s1.shadow_dir.clone()),
            label: Some("second-no-change".to_string()),
            max_file_bytes: Some(1024),
        })
        .expect("s2");
        assert_eq!(s2.changed_count, 0);
        let objects_after_s2 = count_git_objects(Path::new(&s1.shadow_dir));
        // 仅新增 1 个 commit 对象，绝不重复存储 blob/tree
        assert_eq!(objects_after_s2, objects_after_s1 + 1);

        // 恢复时，原先就因超大而被跳过的 oversized.bin 绝不能被误删
        fs::write(ws.path.join("normal.txt"), "changed\n").unwrap();
        restore_after_preview(CheckpointRestoreParams {
            cwd: cwd_str.clone(),
            shadow_dir: Some(custom_shadow.to_string()),
            id: Some(s1.id.clone()),
            commit: None,
            dry_run: Some(false),
            preview_hash: None,
            max_file_bytes: Some(1024),
        })
        .expect("restore");
        assert_eq!(
            fs::read_to_string(ws.path.join("oversized.bin")).unwrap(),
            big_payload
        );
        assert_eq!(
            fs::read_to_string(ws.path.join("normal.txt")).unwrap(),
            normal_payload
        );

        // 验证 diff 输出字节上限截断防 OOM（含多字节中文字符边界安全）
        let mut long_text = String::new();
        for i in 0..20 {
            long_text.push_str(&format!("diff-line-{:04}-中文内容测试-0123456789\n", i));
        }
        assert!(long_text.len() < 1024);
        fs::write(ws.path.join("normal.txt"), long_text).unwrap();
        let diff_capped = checkpoint_diff(CheckpointDiffParams {
            cwd: cwd_str,
            shadow_dir: Some(custom_shadow.to_string()),
            from: Some(s1.id),
            to: None,
            id: None,
            max_diff_bytes: Some(200),
            max_file_bytes: Some(1024),
        })
        .expect("capped diff");
        assert!(diff_capped.truncated);
        assert!(diff_capped.unified_diff.len() <= 200);
        assert!(!diff_capped.unified_diff.contains('\u{FFFD}'));
    }

    #[test]
    fn rejects_path_traversal_and_unsafe_shadow_dirs() {
        let ws = TempDirGuard::new("equaxis-chk-guard");
        let outside = TempDirGuard::new("equaxis-chk-outside");
        let cwd_str = ws.path.to_string_lossy().into_owned();

        for bad in [
            "",
            "   ",
            ".",
            "../outside.git",
            "a/../../escape.git",
            ".git",
            ".git/shadow",
            "/etc/shadow-evil",
            "bad\0shadow",
            "CON",
            "shadow:ads",
        ] {
            let err = checkpoint_snapshot(CheckpointSnapshotParams {
                cwd: cwd_str.clone(),
                shadow_dir: Some(bad.to_string()),
                label: None,
                max_file_bytes: None,
            })
            .unwrap_err();
            assert!(!err.is_empty(), "expected rejection for {:?}", bad);
        }

        let outside_abs = outside.path.join("evil.git").to_string_lossy().into_owned();
        assert!(checkpoint_snapshot(CheckpointSnapshotParams {
            cwd: cwd_str.clone(),
            shadow_dir: Some(outside_abs),
            label: None,
            max_file_bytes: None,
        })
        .is_err());

        // 符号链接 / Junction 逃逸校验
        let link_path = ws.path.join("escape_link");
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&outside.path, &link_path).expect("create symlink");
            assert!(checkpoint_snapshot(CheckpointSnapshotParams {
                cwd: cwd_str,
                shadow_dir: Some("escape_link/evil.git".to_string()),
                label: None,
                max_file_bytes: None,
            })
            .is_err());
        }
        #[cfg(windows)]
        {
            let junc_path = ws.path.join("escape_junc");
            let out = StdCommand::new("cmd.exe")
                .args(["/C", "mklink", "/J"])
                .arg(&junc_path)
                .arg(&outside.path)
                .output()
                .expect("spawn mklink /J");
            assert!(out.status.success(), "mklink /J must succeed on Windows");
            assert!(checkpoint_snapshot(CheckpointSnapshotParams {
                cwd: cwd_str.clone(),
                shadow_dir: Some("escape_junc/evil.git".to_string()),
                label: None,
                max_file_bytes: None,
            })
            .is_err());

            if std::os::windows::fs::symlink_dir(&outside.path, &link_path).is_ok() {
                assert!(checkpoint_snapshot(CheckpointSnapshotParams {
                    cwd: cwd_str,
                    shadow_dir: Some("escape_link/evil.git".to_string()),
                    label: None,
                    max_file_bytes: None,
                })
                .is_err());
            }
        }
    }

    #[test]
    fn handles_empty_workspace_and_file_directory_replacements() {
        let ws = TempDirGuard::new("equaxis-chk-filedir");
        let cwd_str = ws.path.to_string_lossy().into_owned();

        // 空工作区也可拍照与列出
        let s_empty = checkpoint_snapshot(CheckpointSnapshotParams {
            cwd: cwd_str.clone(),
            shadow_dir: None,
            label: Some("empty".to_string()),
            max_file_bytes: None,
        })
        .expect("empty snapshot");
        assert_eq!(s_empty.file_count, 0);

        fs::write(ws.path.join("temp.txt"), "new").unwrap();
        restore_after_preview(CheckpointRestoreParams {
            cwd: cwd_str.clone(),
            shadow_dir: None,
            id: Some(s_empty.id),
            commit: None,
            dry_run: Some(false),
            preview_hash: None,
            max_file_bytes: None,
        })
        .expect("restore empty");
        assert!(!ws.path.join("temp.txt").exists());

        // 文件 <-> 目录同名替换闭环
        fs::write(ws.path.join("morph"), "was-file\n").unwrap();
        fs::create_dir_all(ws.path.join("dir_morph")).unwrap();
        fs::write(ws.path.join("dir_morph/inner.txt"), "was-dir\n").unwrap();

        let s1 = checkpoint_snapshot(CheckpointSnapshotParams {
            cwd: cwd_str.clone(),
            shadow_dir: None,
            label: Some("morph-base".to_string()),
            max_file_bytes: None,
        })
        .expect("morph base");

        fs::remove_file(ws.path.join("morph")).unwrap();
        fs::create_dir_all(ws.path.join("morph")).unwrap();
        fs::write(ws.path.join("morph/sub.txt"), "now-dir\n").unwrap();

        fs::remove_dir_all(ws.path.join("dir_morph")).unwrap();
        fs::write(ws.path.join("dir_morph"), "now-file\n").unwrap();

        restore_after_preview(CheckpointRestoreParams {
            cwd: cwd_str,
            shadow_dir: None,
            id: Some(s1.id),
            commit: None,
            dry_run: Some(false),
            preview_hash: None,
            max_file_bytes: None,
        })
        .expect("restore morph");

        assert!(ws.path.join("morph").is_file());
        assert_eq!(
            fs::read_to_string(ws.path.join("morph")).unwrap(),
            "was-file\n"
        );
        assert!(ws.path.join("dir_morph").is_dir());
        assert_eq!(
            fs::read_to_string(ws.path.join("dir_morph/inner.txt")).unwrap(),
            "was-dir\n"
        );
    }

    #[test]
    fn restore_removes_post_checkpoint_symlink_without_deleting_target() {
        let ws = TempDirGuard::new("equaxis-chk-symlink-restore");
        let protected = ws.path.join("protected");
        fs::create_dir_all(&protected).unwrap();
        let target_file = protected.join("important.txt");
        fs::write(&target_file, "keep-me\n").unwrap();

        let cwd_str = ws.path.to_string_lossy().into_owned();
        let s1 = checkpoint_snapshot(CheckpointSnapshotParams {
            cwd: cwd_str.clone(),
            shadow_dir: None,
            label: Some("before-symlink".to_string()),
            max_file_bytes: None,
        })
        .expect("s1");

        let link_file = ws.path.join("post_link.txt");
        #[cfg(unix)]
        let linked = std::os::unix::fs::symlink(&target_file, &link_file).is_ok();
        #[cfg(windows)]
        let linked = std::os::windows::fs::symlink_file(&target_file, &link_file).is_ok();

        if linked {
            let res = restore_after_preview(CheckpointRestoreParams {
                cwd: cwd_str,
                shadow_dir: None,
                id: Some(s1.id),
                commit: None,
                dry_run: Some(false),
                preview_hash: None,
                max_file_bytes: None,
            })
            .expect("restore with post-checkpoint symlink");
            assert!(res.deleted_files.contains(&"post_link.txt".to_string()));
            assert!(fs::symlink_metadata(&link_file).is_err());
            assert_eq!(fs::read_to_string(&target_file).unwrap(), "keep-me\n");
        }
    }

    #[test]
    fn restore_removes_nested_empty_dir_tree_replacing_tracked_file() {
        let guard = TempDirGuard::new("equaxis-chk-nested-empty");
        let root = &guard.path;
        let cwd_str = root.to_string_lossy().into_owned();

        fs::write(root.join("slot"), "restored-file-body\n").unwrap();
        let snap = checkpoint_snapshot(CheckpointSnapshotParams {
            cwd: cwd_str.clone(),
            shadow_dir: None,
            label: Some("before-dir-replace".to_string()),
            max_file_bytes: None,
        })
        .expect("snapshot ok");

        fs::remove_file(root.join("slot")).unwrap();
        fs::create_dir_all(root.join("slot/level1/level2/level3")).unwrap();

        let res = restore_after_preview(CheckpointRestoreParams {
            cwd: cwd_str.clone(),
            shadow_dir: None,
            id: Some(snap.id.clone()),
            commit: None,
            dry_run: Some(false),
            preview_hash: None,
            max_file_bytes: None,
        })
        .expect("restore over nested empty dir tree must succeed");
        assert!(res.ok);
        assert!(res.restored_files.contains(&"slot".to_string()));
        assert!(fs::symlink_metadata(root.join("slot")).unwrap().is_file());
        assert_eq!(
            fs::read_to_string(root.join("slot")).unwrap(),
            "restored-file-body\n"
        );

        // Verify shadow_git diff ignores user diff.noprefix / mnemonicPrefix / relative settings.
        let shadow_dir = PathBuf::from(&res.shadow_dir);
        let cfg_cmd = crate::checkpoint_engine::shadow_git::prepare_shadow_git_command(
            root,
            Some(&shadow_dir),
            None,
            None,
            &["diff"],
        );
        let cfg_args: Vec<String> = cfg_cmd
            .get_args()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        assert!(cfg_args.contains(&"diff.noprefix=false".to_string()));
        assert!(cfg_args.contains(&"diff.mnemonicPrefix=false".to_string()));
        assert!(cfg_args.contains(&"diff.relative=false".to_string()));

        // Verify TOCTOU safety: placing a file or symlink inside the nested dir after dryRun fails cleanly.
        let outside = TempDirGuard::new("equaxis-chk-nested-outside");
        let keep_file = outside.path.join("keep.txt");
        fs::write(&keep_file, "safe\n").unwrap();
        fs::remove_file(root.join("slot")).unwrap();
        fs::create_dir_all(root.join("slot/a/b")).unwrap();
        let dry = checkpoint_restore(CheckpointRestoreParams {
            cwd: cwd_str.clone(),
            shadow_dir: None,
            id: Some(snap.id.clone()),
            commit: None,
            dry_run: Some(true),
            preview_hash: None,
            max_file_bytes: None,
        })
        .expect("dry run over empty nested dir ok");
        assert!(!dry.preview_hash.is_empty());
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&keep_file, root.join("slot/a/b/link")).unwrap();
            let err = checkpoint_restore(CheckpointRestoreParams {
                cwd: cwd_str,
                shadow_dir: None,
                id: Some(snap.id),
                commit: None,
                dry_run: Some(false),
                preview_hash: Some(dry.preview_hash),
                max_file_bytes: None,
            })
            .unwrap_err();
            assert_eq!(err, "CHECKPOINT_PREVIEW_CHANGED");
            assert_eq!(fs::read_to_string(&keep_file).unwrap(), "safe\n");
            assert!(fs::symlink_metadata(root.join("slot/a/b/link")).is_ok());
        }
    }

    #[test]
    fn restore_missing_or_dry_run_on_uninitialized_workspace_has_zero_disk_side_effects() {
        let ws = TempDirGuard::new("equaxis-chk-dry-nopollute");
        let cwd_str = ws.path.to_string_lossy().into_owned();
        let custom_shadow = ".never-create-shadow/repo.git";

        let err = checkpoint_restore(CheckpointRestoreParams {
            cwd: cwd_str,
            shadow_dir: Some(custom_shadow.to_string()),
            id: Some("does-not-exist".to_string()),
            commit: None,
            dry_run: Some(true),
            preview_hash: None,
            max_file_bytes: None,
        })
        .expect_err("missing checkpoint must fail");
        assert!(err.contains("Checkpoint not found"), "got: {}", err);
        assert!(
            !ws.path.join(".never-create-shadow").exists(),
            "read-only dryRun on uninitialized workspace must not create shadow repo on disk"
        );
    }

    #[test]
    fn snapshot_diff_restore_succeeds_with_deep_long_shadow_path() {
        let ws = TempDirGuard::new("equaxis-chk-longpath");
        let cwd_str = ws.path.to_string_lossy().into_owned();
        fs::write(ws.path.join("hello.txt"), "v1\n").unwrap();

        // Build a nested shadowDir whose absolute path exceeds 225 chars (and index/objects > 260 chars on Windows).
        let deep_rel = format!(
            ".sh/{}/{}/{}/7ee4323a39921d01.git",
            "a".repeat(55),
            "b".repeat(55),
            "c".repeat(55),
        );
        let snap = checkpoint_snapshot(CheckpointSnapshotParams {
            cwd: cwd_str.clone(),
            shadow_dir: Some(deep_rel.clone()),
            label: Some("deep-long-path".to_string()),
            max_file_bytes: None,
        })
        .expect("snapshot with deep shadowDir > 225 chars must succeed");
        assert_eq!(snap.file_count, 1);
        assert!(
            snap.shadow_dir.len() > 220,
            "expected >220 char shadow_dir, got {} ({})",
            snap.shadow_dir.len(),
            snap.shadow_dir
        );

        fs::write(ws.path.join("hello.txt"), "v2\n").unwrap();
        let diff = checkpoint_diff(CheckpointDiffParams {
            cwd: cwd_str.clone(),
            shadow_dir: Some(deep_rel.clone()),
            from: Some(snap.id.clone()),
            to: None,
            id: None,
            max_diff_bytes: None,
            max_file_bytes: None,
        })
        .expect("diff with deep shadowDir must succeed");
        assert_eq!(diff.files.len(), 1);
        assert!(diff.unified_diff.contains("+v2"));

        let restored = restore_after_preview(CheckpointRestoreParams {
            cwd: cwd_str,
            shadow_dir: Some(deep_rel),
            id: Some(snap.id),
            commit: None,
            dry_run: Some(false),
            preview_hash: None,
            max_file_bytes: None,
        })
        .expect("restore with deep shadowDir must succeed");
        assert!(restored.ok);
        assert_eq!(
            fs::read_to_string(ws.path.join("hello.txt")).unwrap(),
            "v1\n"
        );
    }
}

/** Git 分支、合并与协作图标（4 枚） */
import { dual, std } from "./IconBase";

/** 分支对话（Fork · 对称三节点分叉） */
export const EqForkIcon = std((m, w) => (
  <>
    <circle cx="6.5" cy="6.2" r="2.25" fill={w} />
    <circle cx="17.5" cy="6.2" r="2.25" fill={w} />
    <circle cx="12" cy="18.0" r="2.25" fill={w} />
    <path d="M 6.5 8.45 V 10.2 C 6.5 11.9, 7.6 12.6, 9.6 12.6 H 14.4 C 16.4 12.6, 17.5 11.9, 17.5 10.2 V 8.45" />
    <line x1="12" y1="12.6" x2="12" y2="15.75" />
  </>
));

/** Git 分支（Git Branch · 左侧主干双节点 + 右上分叉汇入，与对称三岔 fork 拉开区分） */
export const EqGitBranchIcon = dual(
  (m, w) => (
    <>
      <circle cx="6.6" cy="6.0" r="2.3" fill={w} />
      <circle cx="6.6" cy="18.0" r="2.3" fill={w} />
      <circle cx="17.4" cy="6.0" r="2.3" fill={w} />
      <line x1="6.6" y1="8.3" x2="6.6" y2="15.7" />
      <path d="M 17.4 8.3 V 9.2 C 17.4 11.8, 15.6 12.8, 12.2 12.8 C 8.6 12.8, 6.6 13.7, 6.6 15.7" />
    </>
  ),
  (m, w) => (
    <>
      <circle cx="4.5" cy="3.8" r="1.75" fill={w} />
      <circle cx="4.5" cy="12.2" r="1.75" fill={w} />
      <circle cx="11.5" cy="3.8" r="1.75" fill={w} />
      <line x1="4.5" y1="5.55" x2="4.5" y2="10.45" />
      <path d="M 11.5 5.55 V 6.2 C 11.5 8.1, 10.1 8.8, 7.8 8.8 C 5.6 8.8, 4.5 9.5, 4.5 10.45" />
    </>
  )
);

/** 拉取请求（Git Pull Request · 与 git-branch 共用 r=2.3/1.75 节点与左主干，右上折入箭镞） */
export const EqGitPullRequestIcon = dual(
  (m, w) => (
    <>
      <circle cx="6.6" cy="6.0" r="2.3" fill={w} />
      <circle cx="6.6" cy="18.0" r="2.3" fill={w} />
      <circle cx="17.4" cy="18.0" r="2.3" fill={w} />
      <line x1="6.6" y1="8.3" x2="6.6" y2="15.7" />
      <path d="M 17.4 15.7 V 8.8 C 17.4 7.0, 16.4 6.0, 14.6 6.0 H 12.0" />
      <path d="M 14.2 3.8 L 12.0 6.0 L 14.2 8.2" />
    </>
  ),
  (m, w) => (
    <>
      <circle cx="4.5" cy="3.8" r="1.75" fill={w} />
      <circle cx="4.5" cy="12.2" r="1.75" fill={w} />
      <circle cx="11.5" cy="12.2" r="1.75" fill={w} />
      <line x1="4.5" y1="5.55" x2="4.5" y2="10.45" />
      <path d="M 11.5 10.45 V 5.6 C 11.5 4.4, 10.9 3.8, 9.7 3.8 H 8.2" />
      <path d="M 9.8 2.2 L 8.2 3.8 L 9.8 5.4" />
    </>
  )
);

/** 合并分支（Git Merge · 与 git-branch 共用节点直径，双节点 + 贯通主干 + 平滑弯弧汇入右下） */
export const EqGitMergeIcon = dual(
  (m, w) => (
    <>
      <circle cx="6.6" cy="6.0" r="2.3" fill={w} />
      <circle cx="17.4" cy="18.0" r="2.3" fill={w} />
      <line x1="6.6" y1="8.3" x2="6.6" y2="20.4" />
      <path d="M 6.6 8.3 C 6.6 14.6, 9.8 18.0, 15.1 18.0" />
    </>
  ),
  (m, w) => (
    <>
      <circle cx="4.5" cy="3.8" r="1.75" fill={w} />
      <circle cx="11.5" cy="12.2" r="1.75" fill={w} />
      <line x1="4.5" y1="5.55" x2="4.5" y2="14.0" />
      <path d="M 4.5 5.55 C 4.5 10.0, 6.5 12.2, 9.75 12.2" />
    </>
  )
);

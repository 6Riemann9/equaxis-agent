/** 文件、目录与归档图标（8 枚） */
import { EQ_COMPACT_PATHS, EQ_PATHS, g2RectPath } from "./geometry";
import { ACTIVE_WASH, dual, std } from "./IconBase";

const B3A_ARCHIVE_LID = g2RectPath(2.4, 3.8, 19.2, 4.8, 1.4, 0.6);
const B3A_ARCHIVE_LID_C = g2RectPath(1.5, 2.5, 13.0, 3.0, 0.9, 0.6);

/** 文件树 / 项目目录（Files · 《营造法式》对称侧脚书函） */
export const EqFilesIcon = std((m, w) => (
  <path d={EQ_PATHS.folder} fill={w} />
));

/** 新建或打开项目（New Project · 开口书函 + 平切加号） */
export const EqNewProjectIcon = std((m, w, props) => (
  <>
    {props.active && <path d={EQ_PATHS.folder} fill={ACTIVE_WASH} stroke="none" />}
    <path d={EQ_PATHS.folderOpen} />
    <line x1="18.2" y1="13.8" x2="18.2" y2="20.6" />
    <line x1="14.8" y1="17.2" x2="21.6" y2="17.2" strokeWidth={m.h} />
  </>
));

/** 从列表移除项目（Folder Minus · 开口书函 + 平切减号，与永久删除 trash 区分） */
export const EqFolderMinusIcon = std((m, w, props) => (
  <>
    {props.active && <path d={EQ_PATHS.folder} fill={ACTIVE_WASH} stroke="none" />}
    <path d={EQ_PATHS.folderOpen} />
    <line x1="14.8" y1="17.2" x2="21.6" y2="17.2" strokeWidth={m.h} />
  </>
));

/** 打开目录（Folder Open · 承袭书函侧脚肩线 + 前倾翻盖，含 16×16 compact 版） */
export const EqFolderOpenIcon = dual(
  (m, w) => (
    <>
      <path d="M 2.6 17.6 V 6.6 C 2.6 5.0, 3.6 4.2, 5.4 4.2 H 8.8 C 9.45 4.2, 10.0 4.45, 10.45 4.9 L 12.15 6.6 H 17.6 C 19.1 6.6, 20.0 7.4, 20.0 8.9 V 10.0" />
      <path
        d="M 4.1 19.8 C 2.9 19.8, 2.2 18.9, 2.5 17.7 L 4.3 11.4 C 4.6 10.4, 5.3 10.0, 6.4 10.0 H 20.0 C 21.2 10.0, 21.9 10.8, 21.6 12.0 L 19.9 18.3 C 19.6 19.3, 18.9 19.8, 17.8 19.8 Z"
        fill={w}
      />
    </>
  ),
  (m, w) => (
    <>
      <path d="M 1.5 12.0 V 4.0 C 1.5 3.1, 2.1 2.5, 3.1 2.5 H 5.6 C 6.1 2.5, 6.5 2.7, 6.8 3.0 L 8.0 4.5 H 11.9 C 12.9 4.5, 13.5 5.1, 13.5 6.0 V 6.5" />
      <path
        d="M 2.7 13.5 C 1.8 13.5, 1.3 12.9, 1.6 12.0 L 2.8 7.6 C 3.0 6.9, 3.5 6.5, 4.3 6.5 H 13.3 C 14.2 6.5, 14.7 7.1, 14.4 8.0 L 13.2 12.4 C 13.0 13.1, 12.5 13.5, 11.7 13.5 Z"
        fill={w}
      />
    </>
  )
);

/** 代码变更（Diff · 竖向折角文档 + 增删双符，告别细碎半透明线与计算器 ± 误读） */
export const EqDiffIcon = dual(
  (m, w) => (
    <>
      <path d={EQ_PATHS.fileDiff} fill={w} />
      <path d={EQ_PATHS.fileDiffFold} strokeWidth={m.h} />
      <line x1="12" y1="9.2" x2="12" y2="14.4" />
      <line x1="9.4" y1="11.8" x2="14.6" y2="11.8" strokeWidth={m.h} />
      <line x1="9.4" y1="17.4" x2="14.6" y2="17.4" strokeWidth={m.h} />
    </>
  ),
  (m, w, props) => {
    // 16px 下 y=11.5 对齐第 11 行中心；14px 下 12.0×14/16=10.5 对齐第 10 行中心，消除发灰
      const minusY = typeof props.size === "number" && props.size <= 14 ? 12.0 : 11.5;
    return (
      <>
      <path d={EQ_COMPACT_PATHS.fileDiff} fill={w} />
      <path d={EQ_COMPACT_PATHS.fileDiffFold} strokeWidth={m.h} />
      <line x1="7.5" y1="5.0" x2="7.5" y2="10.0" />
      <line x1="5.0" y1="7.5" x2="10.0" y2="7.5" strokeWidth={m.h} />
      <line x1="5.0" y1={minusY} x2="10.0" y2={minusY} strokeWidth={m.h} />
    </>
    );
  }
);

/** 代码文件（File Code · 复用 diff 折角文档外廓 + 居中平切 <> 尖括号，含 16×16 compact 版） */
export const EqFileCodeIcon = dual(
  (m, w) => (
    <>
      <path d={EQ_PATHS.fileDiff} fill={w} />
      <path d={EQ_PATHS.fileDiffFold} strokeWidth={m.h} />
      <path d="M 9.8 11.6 L 7.4 14.0 L 9.8 16.4" strokeWidth={m.d} />
      <path d="M 14.2 11.6 L 16.6 14.0 L 14.2 16.4" strokeWidth={m.d} />
    </>
  ),
  (m, w) => (
    <>
      <path d={EQ_COMPACT_PATHS.fileDiff} fill={w} />
      <path d={EQ_COMPACT_PATHS.fileDiffFold} strokeWidth={m.h} />
      <path d="M 6.5 7.5 L 4.5 9.5 L 6.5 11.5" />
      <path d="M 9.5 7.5 L 11.5 9.5 L 9.5 11.5" />
    </>
  )
);

/** 文本文档（File Text · 复用 diff/file-code 折角文档外廓，compact 档精简为两行 .5 对齐不等长横线） */
export const EqFileTextIcon = dual(
  (m, w) => (
    <>
      <path d={EQ_PATHS.fileDiff} fill={w} />
      <path d={EQ_PATHS.fileDiffFold} strokeWidth={m.h} />
      <line x1="7.8" y1="9.8" x2="12.4" y2="9.8" strokeWidth={m.h} />
      <line x1="7.8" y1="13.4" x2="16.2" y2="13.4" strokeWidth={m.h} />
      <line x1="7.8" y1="17.0" x2="14.4" y2="17.0" strokeWidth={m.h} />
    </>
  ),
  (m, w) => (
    <>
      <path d={EQ_COMPACT_PATHS.fileDiff} fill={w} />
      <path d={EQ_COMPACT_PATHS.fileDiffFold} strokeWidth={m.h} />
      <line x1="5.0" y1="7.5" x2="11.0" y2="7.5" strokeWidth={m.h} />
      <line x1="5.0" y1="10.5" x2="9.0" y2="10.5" strokeWidth={m.h} />
    </>
  )
);

/** 归档（Archive · G2 平切盒盖 + 温润箱体 + 居中拉槽，含 16×16 compact 版） */
export const EqArchiveIcon = dual(
  (m, w) => (
    <>
      <path d={B3A_ARCHIVE_LID} />
      <path d="M 4.2 8.6 V 17.6 C 4.2 19.2, 5.2 20.2, 6.8 20.2 H 17.2 C 18.8 20.2, 19.8 19.2, 19.8 17.6 V 8.6" fill={w} />
      <line x1="9.6" y1="13.4" x2="14.4" y2="13.4" strokeWidth={m.h} />
    </>
  ),
  (m, w) => (
    <>
      <path d={B3A_ARCHIVE_LID_C} />
      <path d="M 2.5 5.5 V 11.9 C 2.5 12.9, 3.1 13.5, 4.1 13.5 H 11.9 C 12.9 13.5, 13.5 12.9, 13.5 11.9 V 5.5" fill={w} />
      <line x1="6.0" y1="9.5" x2="10.0" y2="9.5" strokeWidth={m.h} />
    </>
  )
);

/**
 * 头像安全校验、缩写截取与客户端居中裁切压缩工具。
 */

export const AVATAR_IMAGE_DATA_URL_RE =
  /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/i;
export const MAX_AVATAR_UPLOAD_BYTES = 10 * 1024 * 1024;
export const MAX_AVATAR_DATA_URL_LENGTH = 131_072;

const ALLOWED_AVATAR_MIME_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/webp",
  "image/gif"
]);

const ALLOWED_AVATAR_EXT_RE = /\.(png|jpe?g|webp|gif)$/i;

/**
 * 判断头像值是否为安全的栅格图片 Data URL。
 */
export function isAvatarImageDataUrl(value?: string | null): boolean {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  return (
    trimmed.length > 0 &&
    trimmed.length <= MAX_AVATAR_DATA_URL_LENGTH &&
    AVATAR_IMAGE_DATA_URL_RE.test(trimmed)
  );
}

/**
 * 计算文本/Emoji 头像缩写（若当前为图片 Data URL 则自动回退至显示名称或默认 "EQ"）。
 */
export function formatAvatarInitials(avatar?: string, displayName?: string): string {
  const cleanAvatar = typeof avatar === "string" && !isAvatarImageDataUrl(avatar) ? avatar.trim() : "";
  const cleanName = typeof displayName === "string" ? displayName.trim() : "";
  const source = cleanAvatar || cleanName || "EQ";
  return Array.from(source).slice(0, 2).join("").toUpperCase();
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") {
        resolve(reader.result);
      } else {
        reject(new Error("无法读取所选图片内容"));
      }
    };
    reader.onerror = () => reject(new Error("读取图片文件失败"));
    reader.readAsDataURL(file);
  });
}

function loadImageElement(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("图片格式不受支持或已损坏"));
    img.src = src;
  });
}

function renderCroppedAvatarDataUrl(
  img: HTMLImageElement,
  size: number,
  mime: string,
  quality?: number
): string {
  const width = img.naturalWidth || img.width;
  const height = img.naturalHeight || img.height;
  if (width <= 0 || height <= 0) {
    throw new Error("图片尺寸无效");
  }

  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    throw new Error("无法创建图片画布上下文");
  }

  // JPEG 不支持透明通道，若兜底转 JPEG 则以深色品牌底填充避免黑边噪点
  if (mime === "image/jpeg") {
    ctx.fillStyle = "#1C202C";
    ctx.fillRect(0, 0, size, size);
  } else {
    ctx.clearRect(0, 0, size, size);
  }

  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";

  const side = Math.min(width, height);
  const sx = Math.floor((width - side) / 2);
  const sy = Math.floor((height - side) / 2);
  ctx.drawImage(img, sx, sy, side, side, 0, 0, size, size);

  return quality !== undefined ? canvas.toDataURL(mime, quality) : canvas.toDataURL(mime);
}

/**
 * 将用户上传的图片文件居中裁切为正方形并压缩至指定大小，返回可直接持久化设置的安全 Data URL。
 */
export async function compressAvatarFileToDataUrl(
  file: File,
  targetSize: number = 128
): Promise<string> {
  const mime = (file.type || "").toLowerCase();
  const isAllowedType = mime
    ? ALLOWED_AVATAR_MIME_TYPES.has(mime)
    : ALLOWED_AVATAR_EXT_RE.test(file.name || "");
  if (!isAllowedType) {
    throw new Error("仅支持 PNG、JPEG、WebP 或 GIF 图片格式");
  }
  if (file.size <= 0) {
    throw new Error("所选图片文件为空");
  }
  if (file.size > MAX_AVATAR_UPLOAD_BYTES) {
    throw new Error("图片文件过大，请选择 10 MB 以内的图片");
  }

  const rawDataUrl = await readFileAsDataUrl(file);
  const img = await loadImageElement(rawDataUrl);

  const candidates: Array<{ size: number; mime: string; quality?: number }> = [
    { size: targetSize, mime: "image/webp", quality: 0.86 },
    { size: targetSize, mime: "image/webp", quality: 0.72 },
    { size: targetSize, mime: "image/jpeg", quality: 0.86 },
    { size: targetSize, mime: "image/jpeg", quality: 0.72 },
    { size: targetSize, mime: "image/png" },
    { size: Math.min(targetSize, 96), mime: "image/webp", quality: 0.7 },
    { size: Math.min(targetSize, 96), mime: "image/jpeg", quality: 0.7 }
  ];

  for (const candidate of candidates) {
    const out = renderCroppedAvatarDataUrl(img, candidate.size, candidate.mime, candidate.quality);
    if (out.length <= MAX_AVATAR_DATA_URL_LENGTH && AVATAR_IMAGE_DATA_URL_RE.test(out)) {
      return out;
    }
  }

  throw new Error("图片压缩后仍超出体积限制，请换一张较简单的图片");
}

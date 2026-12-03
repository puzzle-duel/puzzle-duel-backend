/**
 * PZD-61 avatar bytes are decoded, stripped and re-encoded before quarantine.
 * Magic bytes are not sufficient. Output is unpublished JPEG only.
 */
import sharp from 'sharp';

export class AvatarImageError extends Error {
  readonly code = 'AVATAR_INVALID';
}

export const AVATAR_PROFILE_EDGE = 256;
export const AVATAR_THUMB_EDGE = 64;
export const AVATAR_PROFILE_HARD_BYTES = 80 * 1024;
export const AVATAR_THUMB_HARD_BYTES = 16 * 1024;
/** Provisional pixel cap until the owner sets a storage budget. */
export const AVATAR_MAX_EDGE = 4096;

const ALLOWED = new Set(['jpeg', 'png', 'webp']);

async function encodeSquare(bytes: Buffer, edge: number, hardBytes: number): Promise<Buffer> {
  let quality = 80;
  let encoded: Buffer = Buffer.alloc(0);
  while (quality >= 40) {
    encoded = await sharp(bytes, {
      failOn: 'error',
      animated: false,
      limitInputPixels: AVATAR_MAX_EDGE * AVATAR_MAX_EDGE,
      sequentialRead: true,
    })
      .rotate()
      .resize(edge, edge, { fit: 'cover' })
      .jpeg({ quality, mozjpeg: true, chromaSubsampling: '4:2:0' })
      .toBuffer();
    if (encoded.length <= hardBytes) return encoded;
    quality -= 8;
  }
  throw new AvatarImageError('AVATAR_INVALID');
}

export async function reencodeAvatar(bytes: Buffer): Promise<{ profile: Buffer; thumb: Buffer }> {
  if (bytes.length < 32) throw new AvatarImageError('AVATAR_INVALID');
  const head = bytes.subarray(0, 64).toString('utf8').trimStart().toLowerCase();
  if (head.startsWith('<svg') || head.startsWith('<?xml') || head.startsWith('<!doctype')) {
    throw new AvatarImageError('AVATAR_INVALID');
  }
  let meta: sharp.Metadata;
  try {
    meta = await sharp(bytes, {
      failOn: 'error',
      animated: false,
      limitInputPixels: AVATAR_MAX_EDGE * AVATAR_MAX_EDGE,
    }).metadata();
  } catch {
    throw new AvatarImageError('AVATAR_INVALID');
  }
  if (!meta.format || !ALLOWED.has(meta.format) || (meta.pages ?? 1) > 1) {
    throw new AvatarImageError('AVATAR_INVALID');
  }
  const width = meta.width ?? 0;
  const height = meta.height ?? 0;
  if (width < 1 || height < 1 || width > AVATAR_MAX_EDGE || height > AVATAR_MAX_EDGE) {
    throw new AvatarImageError('AVATAR_INVALID');
  }
  const profile = await encodeSquare(bytes, AVATAR_PROFILE_EDGE, AVATAR_PROFILE_HARD_BYTES);
  const thumb = await encodeSquare(bytes, AVATAR_THUMB_EDGE, AVATAR_THUMB_HARD_BYTES);
  const written = await sharp(profile).metadata();
  if (written.format !== 'jpeg' || written.width !== AVATAR_PROFILE_EDGE || written.exif || written.icc) {
    throw new AvatarImageError('AVATAR_INVALID');
  }
  return { profile, thumb };
}

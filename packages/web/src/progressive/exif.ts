/**
 * Pure JPEG EXIF helpers for lossless metadata stripping on upload (progressive/pack.ts).
 *
 * Reads the EXIF Orientation tag (0x0112) from APP1 so jpegtran can apply the lossless rotation/flip before
 * dropping EXIF with `-copy icc` (keeping colour profiles like Display P3 while removing camera, time, GPS and XMP).
 */

/** Reads the EXIF Orientation tag (1..8) from a JPEG's APP1 segment, or 1 if absent/invalid. */
export function jpegExifOrientation(bytes: Uint8Array): number {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return 1;
  let i = 2;
  while (i + 3 < bytes.length) {
    if (bytes[i] !== 0xff) return 1;
    while (i < bytes.length && bytes[i] === 0xff) i++;
    if (i >= bytes.length) return 1;
    const marker = bytes[i++];
    // Standalone markers (SOI/EOI/RST0..7/TEM) have no length; SOS starts entropy data.
    if (marker === 0xd9 || marker === 0xda) return 1;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
    if (i + 1 >= bytes.length) return 1;
    const len = (bytes[i] << 8) | bytes[i + 1];
    if (len < 2 || i + len > bytes.length) return 1;
    // APP1 with "Exif\0\0" header.
    if (marker === 0xe1 && len >= 16 && bytes[i + 2] === 0x45 && bytes[i + 3] === 0x78 && bytes[i + 4] === 0x69 && bytes[i + 5] === 0x66 && bytes[i + 6] === 0 && bytes[i + 7] === 0) {
      const ori = parseTiffOrientation(bytes, i + 8, i + len);
      if (ori >= 1 && ori <= 8) return ori;
    }
    i += len;
  }
  return 1;
}

function parseTiffOrientation(b: Uint8Array, base: number, end: number): number {
  if (base + 8 > end) return 1;
  const le = b[base] === 0x49 && b[base + 1] === 0x49; // "II"
  const be = b[base] === 0x4d && b[base + 1] === 0x4d; // "MM"
  if (!le && !be) return 1;
  const u16 = (o: number) => (le ? b[o] | (b[o + 1] << 8) : (b[o] << 8) | b[o + 1]);
  const u32 = (o: number) => (le ? (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0 : ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0);
  if (u16(base + 2) !== 42) return 1;
  const ifdOff = u32(base + 4);
  const ifd = base + ifdOff;
  if (ifd + 2 > end) return 1;
  const count = u16(ifd);
  for (let n = 0; n < count; n++) {
    const e = ifd + 2 + n * 12;
    if (e + 12 > end) return 1;
    if (u16(e) === 0x0112) {
      // Orientation is SHORT (type 3), count 1, stored in the first 2 bytes of the 4-byte value field.
      const v = u16(e + 8);
      return v >= 1 && v <= 8 ? v : 1;
    }
  }
  return 1;
}

/** Lossless jpegtran transform flags that bake an EXIF orientation (1..8) into pixels. */
export function jpegtranTransformArgs(orientation: number): string[] {
  switch (orientation) {
    case 2:
      return ['-flip', 'horizontal'];
    case 3:
      return ['-rotate', '180'];
    case 4:
      return ['-flip', 'vertical'];
    case 5:
      return ['-transpose'];
    case 6:
      return ['-rotate', '90'];
    case 7:
      return ['-transverse'];
    case 8:
      return ['-rotate', '270'];
    default:
      return [];
  }
}

/** True when a JPEG contains EXIF/XMP (APP1) or comment (COM) metadata markers. */
export function hasJpegExif(bytes: Uint8Array): boolean {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return false;
  let i = 2;
  while (i + 3 < bytes.length) {
    if (bytes[i] !== 0xff) return false;
    while (i < bytes.length && bytes[i] === 0xff) i++;
    if (i >= bytes.length) return false;
    const marker = bytes[i++];
    if (marker === 0xd9 || marker === 0xda) return false;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
    if (i + 1 >= bytes.length) return false;
    const len = (bytes[i] << 8) | bytes[i + 1];
    if (len < 2 || i + len > bytes.length) return false;
    if (marker === 0xe1 || marker === 0xfe) return true;
    i += len;
  }
  return false;
}

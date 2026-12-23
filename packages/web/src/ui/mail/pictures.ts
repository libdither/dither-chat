import { viewer } from '../../viewer.ts';

// The image sources emitted by the mail sanitiser. The viewer lives outside the frame's sandbox.
const MAIL_IMAGE = /^\/api\/mail\/(?:img\/[\w.-]+|messages\/[\w-]+\/cid\/[^/?#\\]+)$/;
const DATA_IMAGE = /^data:image\/(?:png|gif|jpe?g|webp|bmp|avif);base64,/i;

export const pictureLabel = (alt?: string) => alt ? `View ${alt} full screen` : 'View image full screen';

/**
 * Only pictures already shown in this letter. Never take a link destination or a sender's URL out of the
 * sandbox. Held pictures are placeholders, and a folded quote has no layout until it is opened.
 */
export function viewMailPicture(picture: HTMLImageElement) {
  const frame = picture.closest('.dc-mail');
  const root = frame ?? picture.closest('.msg') ?? picture.closest('.mail-words');
  if (!root) return;
  const pictures = [...root.querySelectorAll<HTMLImageElement>(frame ? 'img' : 'img.mail-pic')].filter((img) => {
    const src = img.getAttribute('src') ?? '';
    if (!MAIL_IMAGE.test(src) && !DATA_IMAGE.test(src)) return false;
    return img.naturalWidth > 0 && (img === picture || (img.offsetWidth > 2 && img.offsetHeight > 2));
  });
  const index = pictures.indexOf(picture);
  if (index < 0) return;
  viewer.value = {
    images: pictures.map((img) => ({ url: img.getAttribute('src')!, name: img.alt.trim().slice(0, 200) || null, width: img.naturalWidth, height: img.naturalHeight, fill: true })),
    index,
  };
}

import { MAX_PICTURE_BYTES } from './types';

/** The model reads nothing finer than this. */
const SIDES = [2_000, 1_400, 1_000];

/** The picture as base64, made smaller when the model would not take it as it is. */
export async function shrinkPicture({ blob, base64 }: { blob: Blob; base64: string }): Promise<string> {
  const bitmap = await createImageBitmap(blob).catch(() => null);
  if (!bitmap) return base64;
  try {
    if (blob.size <= MAX_PICTURE_BYTES && Math.max(bitmap.width, bitmap.height) <= SIDES[0]!) return base64;
    for (const side of SIDES) {
      const scale = Math.min(1, side / Math.max(bitmap.width, bitmap.height));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(bitmap.width * scale));
      canvas.height = Math.max(1, Math.round(bitmap.height * scale));
      const context = canvas.getContext('2d');
      if (!context) return base64;
      context.fillStyle = '#fff';
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      // PNG keeps the small letters of a screenshot sharp; a photo may need JPEG to fit.
      for (const type of ['image/png', 'image/jpeg']) {
        const data = canvas.toDataURL(type, 0.9).split(',')[1]!;
        if (data.length * 0.75 <= MAX_PICTURE_BYTES) return data;
      }
    }
    return base64;
  } finally {
    bitmap.close();
  }
}

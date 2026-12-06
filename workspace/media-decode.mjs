import { inspectImage } from './media.mjs';

// sharp is an optional native dependency: it adds a real pixel decode (corrupt, animated, > 16 megapixels).
// Without it uploads are still accepted after the signature/size check in media.mjs; the agent and its model
// decide what to do with the image. A missing decoder must never turn the attach feature off.
let decoder;
export function loadDecoder(load = () => import('sharp')) {
 decoder ??= Promise.resolve().then(load).then(module => module.default ?? module, () => null);
 return decoder;
}

export async function verifyDecodedImage(image) {
 image = { ...image };
 const bytes = Buffer.from(image.data, 'base64');
 inspectImage(bytes, image.mimeType);
 const sharp = await loadDecoder();
 if (!sharp) return image;
 const pipeline = sharp(bytes, { failOn: 'warning', limitInputPixels: 16000000, animated: false });
 const metadata = await pipeline.metadata();
 if (!metadata.width || !metadata.height || (metadata.pages ?? 1) > 1) throw Error('Animated images are not supported');
 // Decode actual pixels: metadata alone accepts some truncated raster files.
 await pipeline.raw().toBuffer();
 return image;
}

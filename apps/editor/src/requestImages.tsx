import { useId, useRef, useState, type ClipboardEvent, type DragEvent } from 'react';
import { REQUEST_IMAGE_MAX_BYTES, REQUEST_MAX_IMAGES, t } from '@kotoba/shared';
import { Button } from './ui';
import { imageFiles } from './editor/attachments';

export interface RequestImage {
  key: string;
  name: string;
  blob: Blob;
  /** A data: URL for the preview (the CSP allows no blob: images). */
  preview: string;
}

const MAX_SIDE = 2400;
let seq = 0;

/**
 * Re-draws an image in the browser: smaller, upright, and without hidden metadata
 * (camera, location). Screenshots stay PNG, photos become JPEG.
 */
async function prepare(file: File): Promise<RequestImage> {
  const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
  const scale = Math.min(1, MAX_SIDE / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  canvas.getContext('2d')!.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  const encode = (type: string) =>
    new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, type, 0.88));
  const lossless = file.type === 'image/png' || file.type === 'image/gif';
  let blob = await encode(lossless ? 'image/png' : 'image/jpeg');
  if (blob && blob.size > REQUEST_IMAGE_MAX_BYTES && lossless) blob = await encode('image/jpeg');
  if (!blob || blob.size > REQUEST_IMAGE_MAX_BYTES) throw new Error('too large');
  const preview = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error('read failed'));
    reader.readAsDataURL(blob);
  });
  return { key: `img-${++seq}`, name: file.name || t('requests.images.pasted'), blob, preview };
}

export function useRequestImages() {
  const [images, setImages] = useState<RequestImage[]>([]);
  const [error, setError] = useState<string | null>(null);

  async function add(files: File[]) {
    setError(null);
    const room = REQUEST_MAX_IMAGES - images.length;
    if (files.length > room)
      setError(t('requests.images.tooMany', { max: String(REQUEST_MAX_IMAGES) }));
    for (const file of files.slice(0, Math.max(0, room))) {
      try {
        const image = await prepare(file);
        setImages((list) => (list.length < REQUEST_MAX_IMAGES ? [...list, image] : list));
      } catch {
        setError(t('requests.images.unreadable', { name: file.name || '' }));
      }
    }
  }

  return {
    images,
    error,
    add: (files: File[]) => void add(files),
    remove: (key: string) => setImages((list) => list.filter((i) => i.key !== key)),
    clear: () => setImages([]),
    /** Images pasted into a text field land here too. */
    onPaste: (e: ClipboardEvent) => {
      const files = imageFiles(e.clipboardData);
      if (!files.length) return;
      e.preventDefault();
      void add(files);
    },
  };
}

export type RequestImages = ReturnType<typeof useRequestImages>;

/** Drop zone, file button and previews for a feature request's pictures. */
export function RequestImagePicker({ state }: { state: RequestImages }) {
  const input = useRef<HTMLInputElement>(null);
  const [over, setOver] = useState(false);
  const hintId = useId();
  const full = state.images.length >= REQUEST_MAX_IMAGES;

  function onDrop(e: DragEvent) {
    e.preventDefault();
    setOver(false);
    state.add(imageFiles(e.dataTransfer));
  }

  return (
    <div
      className={`request-images ${over ? 'drop-over' : ''}`}
      onDragOver={(e) => {
        if (!Array.from(e.dataTransfer.types).includes('Files')) return;
        e.preventDefault();
        setOver(true);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={onDrop}
      onPaste={state.onPaste}
    >
      <div className="request-images-head">
        <Button
          type="button"
          disabled={full}
          aria-describedby={hintId}
          onClick={() => input.current?.click()}
        >
          {t('requests.images.add')}
        </Button>
        <small id={hintId} className="hint">
          {t('requests.images.hint', { max: String(REQUEST_MAX_IMAGES) })}
        </small>
        <input
          ref={input}
          type="file"
          accept="image/png,image/jpeg,image/gif,image/webp"
          multiple
          hidden
          onChange={(e) => {
            state.add(Array.from(e.target.files ?? []));
            e.target.value = '';
          }}
        />
      </div>
      {state.error && (
        <p className="request-images-error" role="alert">
          {state.error}
        </p>
      )}
      {state.images.length > 0 && (
        <ul className="request-thumbs">
          {state.images.map((img) => (
            <li key={img.key}>
              <img src={img.preview} alt={img.name} />
              <button
                type="button"
                className="request-thumb-remove"
                aria-label={t('requests.images.remove', { name: img.name })}
                onClick={() => state.remove(img.key)}
              >
                ×
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** Thumbnails of a sent request's images, each opening the full picture. */
export function RequestImageList({ images, title }: { images: string[]; title: string }) {
  if (!images.length) return null;
  return (
    <ul className="request-thumbs">
      {images.map((src, i) => (
        <li key={src}>
          <a href={src} target="_blank" rel="noopener">
            <img
              src={src}
              alt={t('requests.images.alt', { n: String(i + 1), title })}
              loading="lazy"
            />
          </a>
        </li>
      ))}
    </ul>
  );
}

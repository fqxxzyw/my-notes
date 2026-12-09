const SAFE_IMAGE_URL = /^(?:blob:\S+|https:\/\/paper-assets\.local\/[a-z0-9-]+\/docs\/(?:notebooks\/[A-Za-z0-9_-]+\/assets\/[a-f0-9]{32}|pages\/assets\/[a-f0-9]{32})\.(?:png|jpg|gif|webp))$/i

/** Apply short-lived desktop/IndexedDB URLs without changing the Markdown destination. */
export function applyImageUrls(root: ParentNode, urls: Readonly<Record<string, string>> = {}): void {
  for (const image of root.querySelectorAll<HTMLImageElement>('img')) {
    const source = image.dataset.paperImageSource || image.getAttribute('src') || ''
    if (!source) continue
    const replacement = Object.prototype.hasOwnProperty.call(urls, source) ? urls[source] : undefined
    if (replacement && SAFE_IMAGE_URL.test(replacement)) {
      image.dataset.paperImageSource = source
      image.setAttribute('src', replacement)
      // Long notes may reference hundreds of attachments. Decode only images
      // approaching the viewport instead of all of them at open time.
      if (!image.getAttribute('loading')) image.setAttribute('loading', 'lazy')
      if (!image.getAttribute('decoding')) image.setAttribute('decoding', 'async')
    } else if (/^(?:\.\/)?assets\//i.test(source)) {
      // A not-yet-loaded attachment must not accidentally resolve relative to
      // the application page. Retain its original destination for hydration.
      image.dataset.paperImageSource = source
      image.removeAttribute('src')
    }
  }
}

export function originalImageSource(image: HTMLImageElement): string {
  return image.dataset.paperImageSource || image.getAttribute('src') || ''
}

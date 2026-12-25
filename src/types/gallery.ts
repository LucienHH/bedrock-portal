export interface GalleryImage {
  id: string,
  isFeatured: boolean,
  lastModified: string,
  takenTime: string,
  url: string,
  /** A base64 JPEG preview, included when listing the gallery. */
  thumbnail?: string
}

export interface RESTGalleryResponse {
  result: {
    showcasedImages: GalleryImage[]
  } | null
}

export interface RESTGalleryUploadResponse {
  result: GalleryImage
}

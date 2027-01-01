/** Object storage for uploaded documents. An interface so the pipeline can be tested without S3. */
import { DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { s3Client } from '../s3';

// Short-lived on purpose: these URLs grant access to financial documents.
const UPLOAD_URL_TTL_SECONDS = 300;
const DOWNLOAD_URL_TTL_SECONDS = 300;

export interface DocumentStorage {
  head(key: string): Promise<{ size: number } | null>;
  get(key: string): Promise<Buffer>;
  delete(key: string): Promise<void>;
  presignUpload(key: string, contentType: string): Promise<string>;
  presignDownload(key: string): Promise<string>;
}

export function documentKey(userId: string, documentId: string, extension: string): string {
  return `documents/${userId}/${documentId}/original.${extension}`;
}

/** Inverse of documentKey. Returns null for anything that is not a document upload. */
export function parseDocumentKey(key: string): { userId: string; documentId: string } | null {
  const match = /^documents\/([a-f0-9]{24})\/([a-f0-9]{24})\/original\.[a-z0-9]+$/.exec(key);
  return match ? { userId: match[1], documentId: match[2] } : null;
}

export class S3DocumentStorage implements DocumentStorage {
  constructor(private readonly bucket: string) {}

  async head(key: string): Promise<{ size: number } | null> {
    try {
      const result = await s3Client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));
      return { size: result.ContentLength ?? 0 };
    } catch (error) {
      const name = (error as { name?: string }).name;
      if (name === 'NotFound' || name === 'NoSuchKey') return null;
      throw error;
    }
  }

  async get(key: string): Promise<Buffer> {
    const result = await s3Client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
    return Buffer.from(await result.Body!.transformToByteArray());
  }

  async delete(key: string): Promise<void> {
    await s3Client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
  }

  presignUpload(key: string, contentType: string): Promise<string> {
    return getSignedUrl(s3Client, new PutObjectCommand({ Bucket: this.bucket, Key: key, ContentType: contentType }), {
      expiresIn: UPLOAD_URL_TTL_SECONDS,
    });
  }

  presignDownload(key: string): Promise<string> {
    return getSignedUrl(s3Client, new GetObjectCommand({ Bucket: this.bucket, Key: key }), {
      expiresIn: DOWNLOAD_URL_TTL_SECONDS,
    });
  }
}

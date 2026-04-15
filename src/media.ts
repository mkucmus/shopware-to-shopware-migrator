import { ShopwareClient } from "./client.js";

interface MediaRecord {
  id: string;
  url?: string;
  fileName?: string;
  fileExtension?: string;
  mimeType?: string;
  fileSize?: number;
  hasFile?: boolean;
  path?: string;
}

/**
 * Migrate media files from source to target.
 * Downloads each file from the source instance URL and re-uploads to target.
 */
export async function migrateMediaFiles(
  source: ShopwareClient,
  target: ShopwareClient,
  concurrency: number = 5,
): Promise<{ success: number; failed: number; skipped: number }> {
  console.log("\n--- Media File Migration ---");

  // Fetch all media records from source that have files
  const allMedia = (await source.fetchAll("media")) as unknown as MediaRecord[];
  const mediaWithFiles = allMedia.filter(
    (m) =>
      m.fileName &&
      m.fileExtension &&
      m.url &&
      (m.hasFile || m.path || m.fileSize),
  );

  console.log(
    `Found ${allMedia.length} media records, ${mediaWithFiles.length} have files to transfer`,
  );

  let success = 0;
  let failed = 0;
  let skipped = 0;

  // Process in chunks for concurrency control
  for (let i = 0; i < mediaWithFiles.length; i += concurrency) {
    const chunk = mediaWithFiles.slice(i, i + concurrency);

    const results = await Promise.allSettled(
      chunk.map(async (media) => {
        if (!media.url || !media.fileName || !media.fileExtension) {
          skipped++;
          return;
        }

        const ok = await target.uploadMediaFromUrl(
          media.id,
          media.url,
          media.fileName,
          media.fileExtension,
        );

        if (ok) {
          success++;
        } else {
          failed++;
        }
      }),
    );

    // Log progress every chunk
    const processed = Math.min(i + concurrency, mediaWithFiles.length);
    process.stdout.write(
      `\r  Media progress: ${processed}/${mediaWithFiles.length} (${success} ok, ${failed} failed, ${skipped} skipped)`,
    );
  }

  console.log(
    `\n  Media migration complete: ${success} uploaded, ${failed} failed, ${skipped} skipped`,
  );

  return { success, failed, skipped };
}

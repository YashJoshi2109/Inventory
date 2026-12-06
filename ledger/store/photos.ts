/**
 * Item photos taken on the phone. A photo is not a ledger fact: the contract
 * has no column for it and the sync relay carries rows, not files, so it is
 * kept on the device that took it, in its own IndexedDB database, and says so
 * in the UI.
 */
import Dexie, { type Table } from "dexie";
import type { PhotoStore } from "../service/types.ts";

/** Phone cameras write 2-6 MB; anything larger is not a photo of a lab item. */
export const MAX_PHOTO_BYTES = 8 * 1024 * 1024;

interface PhotoRecord { itemId: string; blob: Blob; takenUtc: string }

class PhotoDatabase extends Dexie {
  photos!: Table<PhotoRecord, string>;
  constructor(name: string) {
    super(name);
    this.version(1).stores({ photos: "itemId" });
  }
}

export class DexiePhotoStore implements PhotoStore {
  private readonly db: PhotoDatabase;
  constructor(deviceId: string) { this.db = new PhotoDatabase(`raid_ledger_photos_${deviceId}`); }
  async put(itemId: string, blob: Blob, takenUtc: string): Promise<void> {
    if (!blob.type.startsWith("image/")) throw new Error("that file is not an image");
    if (blob.size > MAX_PHOTO_BYTES) throw new Error(`a photo may be at most ${MAX_PHOTO_BYTES / 1024 / 1024} MB`);
    await this.db.photos.put({ itemId, blob, takenUtc });
  }
  async get(itemId: string): Promise<Blob | null> {
    return (await this.db.photos.get(itemId))?.blob ?? null;
  }
}

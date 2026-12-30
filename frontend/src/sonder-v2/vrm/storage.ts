import {
  defaultAppearanceForFriend,
  VRM_PRESETS,
  type VrmAccessoryId,
  type VrmAppearanceConfig,
  type VrmOutfitPresetId,
  type VrmPresetId,
} from "./types";

const STORAGE_PREFIX = "sv2.vrm.appearance.v1.";
const IDB_NAME = "sonder-v2-vrm-files";
const IDB_STORE = "vrm_blobs";
const IDB_VERSION = 1;
const MAX_VRM_BYTES = 40 * 1024 * 1024;
const GLB_MAGIC = 0x46546c67; // "glTF" little-endian

const VALID_PRESETS = new Set<string>([...VRM_PRESETS.map((p) => p.id), "custom"]);
const VALID_OUTFIT_PRESETS = new Set<string>([
  "default",
  ...VRM_PRESETS.map((p) => p.id),
  "custom",
]);
const VALID_ACCESSORIES = new Set<string>([
  "none",
  "round_glasses",
  "square_glasses",
  "headphones",
]);

function storageKey(key: string): string {
  return `${STORAGE_PREFIX}${key || "draft"}`;
}

export function loadAppearance(
  friendId: string,
  gender?: string,
): VrmAppearanceConfig {
  const fallback = defaultAppearanceForFriend({ id: friendId, gender });
  if (typeof window === "undefined") return fallback;
  try {
    const raw = window.localStorage.getItem(storageKey(friendId));
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<VrmAppearanceConfig>;
    return {
      presetId:
        typeof parsed.presetId === "string" && VALID_PRESETS.has(parsed.presetId)
          ? (parsed.presetId as VrmPresetId)
          : fallback.presetId,
      hairTint: typeof parsed.hairTint === "string" ? parsed.hairTint : "",
      outfitTint: typeof parsed.outfitTint === "string" ? parsed.outfitTint : "",
      accessory:
        typeof parsed.accessory === "string" && VALID_ACCESSORIES.has(parsed.accessory)
          ? (parsed.accessory as VrmAccessoryId)
          : "none",
      customFileName:
        typeof parsed.customFileName === "string" ? parsed.customFileName : undefined,
      outfitPresetId:
        typeof parsed.outfitPresetId === "string" &&
        VALID_OUTFIT_PRESETS.has(parsed.outfitPresetId)
          ? (parsed.outfitPresetId as VrmOutfitPresetId)
          : "default",
      customOutfitFileName:
        typeof parsed.customOutfitFileName === "string"
          ? parsed.customOutfitFileName
          : undefined,
    };
  } catch {
    return fallback;
  }
}

export function saveAppearance(key: string, config: VrmAppearanceConfig): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(storageKey(key), JSON.stringify(config));
  } catch {
    /* ignore storage quota failures */
  }
}

function openVrmDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof window === "undefined" || typeof window.indexedDB === "undefined") {
      reject(new Error("当前浏览器不支持本地模型存储"));
      return;
    }
    const req = window.indexedDB.open(IDB_NAME, IDB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(IDB_STORE)) {
        db.createObjectStore(IDB_STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error("打开本地模型库失败"));
  });
}

export function validateVrmBuffer(buffer: ArrayBuffer): void {
  if (buffer.byteLength < 12) {
    throw new Error("文件体积过小，不是有效的 .vrm 模型文件");
  }
  if (buffer.byteLength > MAX_VRM_BYTES) {
    throw new Error("模型文件超过 40 MB 限制，请压缩后再导入");
  }
  const view = new DataView(buffer);
  const magic = view.getUint32(0, true);
  if (magic !== GLB_MAGIC) {
    throw new Error("文件格式无效，请选择标准二进制 .vrm 文件");
  }
}

export async function saveCustomVrmBlob(key: string, buffer: ArrayBuffer): Promise<void> {
  validateVrmBuffer(buffer);
  const db = await openVrmDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(IDB_STORE, "readwrite");
    tx.objectStore(IDB_STORE).put(buffer, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error("保存本地模型失败"));
  });
  db.close();
}

export async function loadCustomVrmBlob(key: string): Promise<ArrayBuffer | null> {
  try {
    const db = await openVrmDb();
    const result = await new Promise<ArrayBuffer | null>((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, "readonly");
      const req = tx.objectStore(IDB_STORE).get(key);
      req.onsuccess = () => {
        const val = req.result;
        resolve(val instanceof ArrayBuffer ? val : null);
      };
      req.onerror = () => reject(req.error);
    });
    db.close();
    return result;
  } catch {
    return null;
  }
}

export async function deleteCustomVrmBlob(key: string): Promise<void> {
  try {
    const db = await openVrmDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, "readwrite");
      tx.objectStore(IDB_STORE).delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch {
    /* ignore cleanup errors */
  }
}

export async function saveCustomOutfitBlob(key: string, buffer: ArrayBuffer): Promise<void> {
  return saveCustomVrmBlob(`${key}::outfit`, buffer);
}

export async function loadCustomOutfitBlob(key: string): Promise<ArrayBuffer | null> {
  return loadCustomVrmBlob(`${key}::outfit`);
}

export async function deleteCustomOutfitBlob(key: string): Promise<void> {
  return deleteCustomVrmBlob(`${key}::outfit`);
}

export async function promoteDraftAppearance(friendId: string): Promise<void> {
  if (!friendId || typeof window === "undefined") return;
  try {
    const raw = window.localStorage.getItem(storageKey("draft"));
    if (raw) {
      window.localStorage.setItem(storageKey(friendId), raw);
    }
    const customBlob = await loadCustomVrmBlob("draft");
    if (customBlob) {
      await saveCustomVrmBlob(friendId, customBlob);
    }
    const customOutfitBlob = await loadCustomOutfitBlob("draft");
    if (customOutfitBlob) {
      await saveCustomOutfitBlob(friendId, customOutfitBlob);
    }
  } catch {
    /* non-fatal */
  }
}

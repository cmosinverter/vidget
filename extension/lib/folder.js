// The folder chosen in Settings. Its handle lives in IndexedDB, the only storage that can keep one.
// Writing there needs no save dialog, but Chrome may ask again for access after it restarts.

const DB = 'vidget';
const STORE = 'folder';

function open() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function transact(mode, fn) {
  const db = await open();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      const req = fn(tx.objectStore(STORE));
      tx.oncomplete = () => resolve(req.result);
      tx.onerror = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

/** @returns {Promise<FileSystemDirectoryHandle|undefined>} */
export const getFolder = () => transact('readonly', (s) => s.get('handle'));
export const setFolder = (handle) => transact('readwrite', (s) => s.put(handle, 'handle'));
export const clearFolder = () => transact('readwrite', (s) => s.delete('handle'));

export const hasAccess = async (handle) => (await handle.queryPermission({ mode: 'readwrite' })) === 'granted';

/** A name not taken in the folder yet: "a.mp4", then "a (1).mp4", "a (2).mp4"… */
async function freeName(dir, name) {
  const dot = name.lastIndexOf('.');
  const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
  for (let n = 0; ; n++) {
    const candidate = n ? `${stem} (${n})${ext}` : name;
    try {
      await dir.getFileHandle(candidate);
    } catch (e) {
      if (e.name === 'NotFoundError') return candidate;
      if (e.name !== 'TypeMismatchError') throw e; // a subfolder has that name
    }
  }
}

/** Writes the file into the folder and returns the name it got. Throws NotAllowedError without access. */
export async function writeToFolder(dir, name, blob) {
  if (!(await hasAccess(dir))) throw new DOMException('No access to the folder', 'NotAllowedError');
  const finalName = await freeName(dir, name);
  const file = await dir.getFileHandle(finalName, { create: true });
  const out = await file.createWritable();
  try {
    await blob.stream().pipeTo(out); // closes it when done
  } catch (e) {
    await out.abort().catch(() => {});
    await dir.removeEntry(finalName).catch(() => {});
    throw e;
  }
  return finalName;
}

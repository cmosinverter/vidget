// Gives a finished file a URL that ends in its real name. blob: URLs end in a random id,
// and the only other way to name a download makes Chrome forget the last used folder.
// Needs Chrome's older file system API: files in the newer one have no URL.

const openRoot = () => new Promise((resolve, reject) => {
  webkitRequestFileSystem(window.TEMPORARY, 0, (fs) => resolve(fs.root), reject);
});
const getDirectory = (parent, name, options) => new Promise((resolve, reject) => {
  parent.getDirectory(name, options, resolve, reject);
});

export async function createNamedFile(id, name, blob) {
  const dir = await getDirectory(await openRoot(), id, { create: true });
  const entry = await new Promise((resolve, reject) => { dir.getFile(name, { create: true }, resolve, reject); });
  await new Promise((resolve, reject) => {
    entry.createWriter((writer) => {
      writer.onwriteend = resolve;
      writer.onerror = () => reject(writer.error);
      writer.write(blob);
    }, reject);
  });
  return entry.toURL();
}

/** Removes one job's file, or all of them. */
export async function removeNamedFiles(id) {
  const root = await openRoot();
  const dirs = id ? [await getDirectory(root, id, {})] : await new Promise((resolve, reject) => {
    root.createReader().readEntries(resolve, reject);
  });
  await Promise.all(dirs.map((d) => new Promise((resolve, reject) => { d.removeRecursively(resolve, reject); })));
}

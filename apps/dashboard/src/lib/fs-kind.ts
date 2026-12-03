// What a filesystem can do, from its type (fs.diskUsage).

// No owners or modes per file: chmod, chown and ACLs fail or do nothing.
// fuseblk is NTFS mounted with ntfs-3g.
const NO_PERMISSIONS = new Set(['vfat', 'msdos', 'exfat', 'ntfs', 'ntfs3', 'fuseblk', 'iso9660', 'udf'])

/** Files there have their own owners and modes. True when the type is not known. */
export function fsHasPermissions(fsType: string | undefined): boolean {
  return !fsType || !NO_PERMISSIONS.has(fsType)
}

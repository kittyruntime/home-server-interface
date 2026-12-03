import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fsHasPermissions } from '../src/lib/fs-kind.ts'

test('fsHasPermissions is false where chmod and ACLs do nothing', () => {
  for (const fs of ['vfat', 'msdos', 'exfat', 'ntfs', 'ntfs3', 'fuseblk', 'iso9660', 'udf']) assert.equal(fsHasPermissions(fs), false, fs)
})

test('fsHasPermissions is true on Linux filesystems, and when the type is not known', () => {
  for (const fs of ['ext4', 'xfs', 'btrfs', 'zfs', 'nfs4', undefined, '']) assert.equal(fsHasPermissions(fs), true, String(fs))
})

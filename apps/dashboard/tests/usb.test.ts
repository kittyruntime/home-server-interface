import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { usbDiskOf, usbDriveName, usbEjectable, usbMounted, usbPartState, type UsbDrive } from '../src/lib/usb'

const drives: UsbDrive[] = [
  { name: 'sdb', path: '/dev/sdb', model: 'DataTraveler', serial: 'A', size: 16e9, parts: [
    { name: 'sdb1', path: '/dev/sdb1', fstype: 'vfat', label: 'KINGSTON', uuid: 'u', size: 16e9, mountpoint: '/media/hsi/KINGSTON' },
    { name: 'sdb2', path: '/dev/sdb2', fstype: 'ext4', label: '', uuid: 'v', size: 1e9, mountpoint: '' },
  ] },
  { name: 'sdc', path: '/dev/sdc', model: '', serial: '', size: 5e11, parts: [] },
]

describe('usb drives', () => {
  it('names a drive by its first label, then its model, then its device', () => {
    assert.equal(usbDriveName(drives[0]!), 'KINGSTON')
    assert.equal(usbDriveName({ ...drives[0]!, parts: [] }), 'DataTraveler')
    assert.equal(usbDriveName(drives[1]!), 'sdc')
  })
  it('lists the mounted filesystems with the drive they are on', () => {
    assert.deepEqual(usbMounted(drives, '/media/hsi'), [{ disk: 'sdb', name: 'KINGSTON', path: '/media/hsi/KINGSTON' }])
  })
  it('finds the USB drive a device belongs to', () => {
    assert.equal(usbDiskOf(drives, 'sdb2')?.name, 'sdb')
    assert.equal(usbDiskOf(drives, 'sdc')?.name, 'sdc')
    assert.equal(usbDiskOf(drives, 'sda1'), null)
  })
  it('leaves out of the mounted list what HSI did not mount under its folder', () => {
    const elsewhere = [{ ...drives[0]!, parts: [{ ...drives[0]!.parts[0]!, mountpoint: '/mnt/backup' }] }]
    assert.deepEqual(usbMounted(elsewhere, '/media/hsi'), [])
  })
  it('says what can be done with each filesystem', () => {
    const p = drives[0]!.parts[1]!
    assert.equal(usbPartState(p, '/media/hsi'), 'mountable')
    assert.equal(usbPartState(drives[0]!.parts[0]!, '/media/hsi'), 'mounted')
    assert.equal(usbPartState({ ...p, mountpoint: '/mnt/backup' }, '/media/hsi'), 'elsewhere')
    assert.equal(usbPartState({ ...p, unsupported: 'fstype' }, '/media/hsi'), 'unsupported')
    assert.equal(usbPartState({ ...p, unsupported: 'ntfs-driver' }, '/media/hsi'), 'no-driver')
  })
  it('ejects a drive only when nothing on it is mounted outside the HSI folder', () => {
    assert.equal(usbEjectable(drives[0]!, '/media/hsi'), true)
    assert.equal(usbEjectable(drives[1]!, '/media/hsi'), true)
    assert.equal(usbEjectable({ ...drives[0]!, parts: [{ ...drives[0]!.parts[0]!, mountpoint: '/mnt/backup' }] }, '/media/hsi'), false)
  })
})

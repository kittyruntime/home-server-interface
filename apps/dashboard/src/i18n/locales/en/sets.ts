// Short sets of texts chosen by a value.
export const appAction = {
  doing: { start: 'Starting {name}…', stop: 'Stopping {name}…', restart: 'Restarting {name}…', delete: 'Deleting {name}…', apply: 'Applying {name}…', other: 'Working on {name}…' },
  failed: { start: '{name} could not start', stop: '{name} could not be stopped', restart: '{name} could not be restarted', delete: '{name} could not be deleted' },
  still: '{name}: still running',
}
export const restoreCount = {
  accounts: '{n} account | {n} accounts', groups: '{n} group | {n} groups', places: '{n} Place | {n} Places', shares: '{n} share | {n} shares',
  connectors: '{n} notification connector | {n} notification connectors', apps: '{n} app | {n} apps', volumes: '{n} volume description | {n} volume descriptions',
}
export const restoreNext = {
  do1: 'Bring the volumes back: each one has a Reapply button on the Volumes page once its disks are connected.', open1: 'Open Storage',
  do2: 'Start the apps: they were restored stopped.', open2: 'Open Apps',
  do3: 'Set the Samba passwords: each account needs a new password before it can open the shares (Profile, or Users for an admin).', open3: 'Open Settings',
}
export const expandOption = {
  vgFree: 'Use the free space of the volume group', addDisk: 'Add a disk to the volume', raidAddDisk: 'Add a disk to the RAID array', mirrorGrow: 'Use the larger disks of the mirror',
}
export const raidDescription = {
  raid0: 'Striping: no redundancy, max throughput', raid1: 'Mirroring: 1 drive fault tolerance', raid5: 'Parity striping: 1 drive fault tolerance',
  raid6: 'Double parity: 2 drive fault tolerance', raid10: 'Mirror + stripe: high performance & redundancy', linear: 'Linear concatenation',
}
export const weekday = { d0: 'Sunday', d1: 'Monday', d2: 'Tuesday', d3: 'Wednesday', d4: 'Thursday', d5: 'Friday', d6: 'Saturday' }

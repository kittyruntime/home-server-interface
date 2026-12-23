// Short sets of texts chosen by a value.
export const appAction = {
  doing: { start: 'Démarrage de {name}…', stop: 'Arrêt de {name}…', restart: 'Redémarrage de {name}…', delete: 'Suppression de {name}…', apply: 'Application de {name}…', other: 'Opération sur {name}…' },
  failed: { start: '{name} n’a pas pu démarrer', stop: '{name} n’a pas pu être arrêtée', restart: '{name} n’a pas pu être redémarrée', delete: '{name} n’a pas pu être supprimée' },
  still: '{name} : toujours en cours',
}
export const restoreCount = {
  accounts: '{n} compte | {n} comptes', groups: '{n} groupe | {n} groupes', places: '{n} emplacement | {n} emplacements', shares: '{n} partage | {n} partages',
  connectors: '{n} connecteur de notification | {n} connecteurs de notification', apps: '{n} app | {n} apps', volumes: '{n} description de volume | {n} descriptions de volume',
}
export const restoreNext = {
  do1: 'Remettez les volumes : chacun a un bouton Réappliquer sur la page Volumes une fois ses disques branchés.', open1: 'Ouvrir Stockage',
  do2: 'Démarrez les apps : elles ont été restaurées arrêtées.', open2: 'Ouvrir Applications',
  do3: 'Définissez les mots de passe Samba : chaque compte en a besoin d’un nouveau pour ouvrir les partages (Profil, ou Utilisateurs pour un administrateur).', open3: 'Ouvrir Réglages',
}
export const expandOption = {
  vgFree: 'Utiliser l’espace libre du groupe de volumes', addDisk: 'Ajouter un disque au volume', raidAddDisk: 'Ajouter un disque à la grappe RAID', mirrorGrow: 'Utiliser les disques plus grands du miroir',
}
export const raidDescription = {
  raid0: 'Agrégation : aucune redondance, débit maximal', raid1: 'Miroir : supporte la panne d’un disque', raid5: 'Parité répartie : supporte la panne d’un disque',
  raid6: 'Double parité : supporte la panne de deux disques', raid10: 'Miroir et agrégation : rapide et redondant', linear: 'Disques mis bout à bout',
}
export const weekday = { d0: 'dimanche', d1: 'lundi', d2: 'mardi', d3: 'mercredi', d4: 'jeudi', d5: 'vendredi', d6: 'samedi' }

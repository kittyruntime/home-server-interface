import { defineConfig } from 'astro/config'
import starlight from '@astrojs/starlight'
import starlightLinksValidator from 'starlight-links-validator'

export default defineConfig({
  site: 'https://kittyruntime.github.io',
  base: '/home-server-interface',
  integrations: [
    starlight({
      title: 'Home Server Interface',
      description: 'Open-source NAS and home server dashboard for Linux: files, Docker apps, RAID, LVM and ZFS storage, virtual machines, backups and monitoring.',
      social: [{ icon: 'github', label: 'GitHub', href: 'https://github.com/kittyruntime/home-server-interface' }],
      editLink: { baseUrl: 'https://github.com/kittyruntime/home-server-interface/edit/main/website/' },
      // The dev setup page links the local dev server on purpose.
      plugins: [starlightLinksValidator({ errorOnLocalLinks: false })],
      sidebar: [
        {
          label: 'Guide',
          items: [
            'guide/why-hsi',
            'guide/install',
            'guide/secure-access',
            'guide/network',
            'guide/app-names',
            'guide/assistant',
            'guide/ai-assistant',
            { label: 'Features', items: [{ autogenerate: { directory: 'guide/features' } }] },
            'guide/manage-without-hsi',
            'guide/storage-descriptions',
            'guide/data-backups',
            'guide/backup-restore',
          ],
        },
        { label: 'Reference', items: ['reference/configuration', 'reference/disk-writes', 'reference/storage-plans'] },
        { label: 'Development', items: ['development/architecture', 'development/setup', 'development/code-style', 'development/design-system', 'development/app-catalog'] },
      ],
    }),
  ],
})

import { EyeIcon, LinkIcon, PencilIcon, Trash2Icon } from '@lucide/vue'
import type { Component } from 'vue'
import type { Right } from '../../lib/access'

export const RIGHT_ICONS: Record<Right, Component> = { canRead: EyeIcon, canWrite: PencilIcon, canDelete: Trash2Icon, canShare: LinkIcon }

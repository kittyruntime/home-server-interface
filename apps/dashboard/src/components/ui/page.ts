import type { InjectionKey, Ref } from 'vue'

/** True where a bar above the page already names it (Settings on a phone). */
export const pageTitleShown: InjectionKey<Ref<boolean>> = Symbol('page-title-shown')

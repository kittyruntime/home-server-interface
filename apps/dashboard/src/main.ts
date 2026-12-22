import { createApp } from 'vue'
// Self-hosted fonts. Variable ones hold every weight in one file; Space Mono
// has no variable version, so only the weights in use.
import '@fontsource-variable/inter/wght.css'
import '@fontsource-variable/jetbrains-mono/wght.css'
import '@fontsource/space-mono/400.css'
import '@fontsource/space-mono/700.css'
import 'vue-sonner/style.css'
import './style.css'
import App from './App.vue'
import router from './router'
import { i18n, loadLocale, type Locale } from './i18n'
import './i18n/labels'

// Mount once the starting language is loaded, so it never flashes another.
// A failed load falls back to English, and mounts whatever happens.
const start = i18n.global.locale.value as Locale
void loadLocale(start).catch(() => {
  i18n.global.locale.value = 'en'
  return loadLocale('en')
}).catch(() => {}).finally(() => {
  createApp(App).use(router).use(i18n).mount('#app')
})

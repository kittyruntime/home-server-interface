import { onMounted, ref, type Ref } from 'vue'
import { trpc } from './trpc'

// Published ports open an app on the server's own address: HSI itself may be
// reached through a domain or a proxy that does not carry them. With several
// network cards, it is the address on the viewer's network.
const host = ref(location.hostname)

export function useServerHost(): Ref<string> {
  onMounted(async () => {
    try {
      const { address } = await trpc.container.app.lanAddress.query()
      if (address) host.value = address
    } catch { /* the address HSI is opened at */ }
  })
  return host
}

export interface DeferredInstallPromptEvent extends Event {
  prompt: () => Promise<void>
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>
}

declare global {
  interface Window {
    __attendeaseInstallPrompt?: DeferredInstallPromptEvent | null
  }
}

const INSTALL_READY_EVENT = 'attendease:pwa-install-ready'
const INSTALLED_EVENT = 'attendease:pwa-installed'

export function isPwaInstalled(): boolean {
  if (typeof window === 'undefined') return false
  const navigatorWithStandalone = window.navigator as Navigator & { standalone?: boolean }
  return window.matchMedia?.('(display-mode: standalone)').matches === true
    || navigatorWithStandalone.standalone === true
}

export function getInstallPrompt(): DeferredInstallPromptEvent | null {
  if (typeof window === 'undefined') return null
  return window.__attendeaseInstallPrompt || null
}

export function registerPwaSupport(): void {
  if (typeof window === 'undefined') return

  window.addEventListener('beforeinstallprompt', event => {
    const installEvent = event as DeferredInstallPromptEvent
    installEvent.preventDefault()
    window.__attendeaseInstallPrompt = installEvent
    window.dispatchEvent(new Event(INSTALL_READY_EVENT))
  })

  window.addEventListener('appinstalled', () => {
    window.__attendeaseInstallPrompt = null
    window.dispatchEvent(new Event(INSTALLED_EVENT))
  })

  if ('serviceWorker' in navigator) {
    void navigator.serviceWorker.register('/sw.js', { scope: '/' })
      .catch(error => {
        // Installation affordances remain available; the app itself is not blocked.
        console.info('AtendEase service worker registration unavailable:', error)
      })
  }
}

export const pwaEvents = {
  installReady: INSTALL_READY_EVENT,
  installed: INSTALLED_EVENT,
}

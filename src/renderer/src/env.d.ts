import type { DesktopApi } from '../../shared/types'

declare global {
  interface Window {
    projectKeeper: DesktopApi
  }
}

export {}

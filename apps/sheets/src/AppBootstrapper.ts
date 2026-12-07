import { app } from './index'
import { Sheet } from './utils/Sheet'
import { Hermes } from './utils/Logger'
import cache from './services/Cache'
import { cacheRefresher } from './services/CacheRefresher'
import { getActiveYears } from './utils/activeYears'

export class AppBootstrapper {
  static async startServer() {
    try {
      Hermes.log('Bootstrapping app...')

      try {
        const sheet = new Sheet('globalTranslations')
        await sheet.prewarm('everything')
      } catch (err) {
        Hermes.error('Error during prewarm of globalTranslations:', err)
      }

      // each year separately, so a broken next-year sheet does not block the current one
      for (const year of getActiveYears()) {
        try {
          const dynamicSheet = new Sheet('newsletterTranslations', year)
          await dynamicSheet.prewarm('everything')
        } catch (err) {
          Hermes.error(`Error during prewarm of newsletterTranslations (${year}):`, err)
        }
      }
    } finally {
      cache.isPrewarmed = true
      cacheRefresher.start()

      await app.listen({
        port: 3001,
        hostname: '0.0.0.0',
      })

      Hermes.debug('-> Visit API docs @ http://127.0.0.1:3001/docs')
    }
  }
}

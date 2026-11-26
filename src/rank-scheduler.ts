// Cron Trigger BYOK indépendant des visites Pages et des crons de paiement.
// Aucun calcul financier ici : seul le processeur de rang existant est appelé.
interface SchedulerEnv { RANK_CRON_SECRET: string }

export default {
  async fetch() {
    return new Response('Not found', { status: 404 })
  },
  async scheduled(_event: ScheduledEvent, env: SchedulerEnv) {
    if (!env.RANK_CRON_SECRET) throw new Error('RANK_CRON_SECRET absent')
    const response = await fetch('https://willbeleader.com/api/cron/ranks-queue', {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.RANK_CRON_SECRET}` },
      signal: AbortSignal.timeout(20000),
    })
    if (!response.ok) throw new Error(`Rank queue request rejected: HTTP ${response.status}`)
    // HTTP 200 = acceptation du traitement asynchrone, PAS fin du traitement.
    console.log('[RANK-SCHEDULER] Requête acceptée ; vérifier rank_queue_cron_last_success et la file D1')
  },
}

/**
 * Kill-switch pentru mentenanță planificată (ecran outage pe web).
 * Implicit: dezactivat.
 */
export function isMaintenanceMode() {
  return String(process.env.MAINTENANCE_MODE || '').toLowerCase() === 'true';
}

/** Renewal starts from the member's actual entitlement, never an imported pack. */
export async function nextLicenseExpiry(db: D1Database, memberId: string, days: number, now = new Date()): Promise<Date> {
  if (!Number.isInteger(days) || days <= 0 || days > 3660) throw new Error('Invalid license duration')
  const member = await db.prepare(
    `SELECT license_active,license_expires_at FROM members WHERE id=?`
  ).bind(memberId).first<any>()
  const expiry = member?.license_active && member.license_expires_at
    ? new Date(member.license_expires_at) : null
  const base = expiry && Number.isFinite(expiry.getTime()) && expiry > now ? expiry : now
  const result = new Date(base)
  result.setUTCDate(result.getUTCDate() + days)
  return result
}

export async function isUnverifiedImportedLicense(db: D1Database, licenseId: string): Promise<boolean> {
  return !!await db.prepare(
    `SELECT license_id FROM legacy_license_import_reviews WHERE license_id=? AND review_status='pending'`
  ).bind(licenseId).first()
}

import { scrypt, timingSafeEqual } from 'node:crypto'

// OWASP scrypt profile: 16 MiB, r=8, p=5. Native Workers implementation.
const N = 16384, R = 8, P = 5
export function passwordPolicy(password: unknown): string | null {
  if (typeof password !== 'string' || [...password].length < 15 || [...password].length > 128) {
    return 'Choisissez un mot de passe de 15 à 128 caractères.'
  }
  return null
}
function derive(password: string, salt: string): Promise<Buffer> {
  return new Promise((resolve, reject) => scrypt(password, salt, 32,
    { N, r: R, p: P, maxmem: 32 * 1024 * 1024 },
    (error, key) => error ? reject(error) : resolve(key)))
}
export async function hashMemberPassword(password: string): Promise<string> {
  const salt = Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('')
  return `$scrypt$${N}$${R}$${P}$${salt}$${(await derive(password, salt)).toString('hex')}`
}
export async function verifyMemberPassword(password: string, encoded: string): Promise<boolean> {
  if (typeof password !== 'string' || password.length > 1024) return false
  const match = /^\$scrypt\$16384\$8\$5\$([a-f0-9]{32})\$([a-f0-9]{64})$/.exec(encoded)
  if (!match) return false
  return timingSafeEqual(await derive(password, match[1]), Buffer.from(match[2], 'hex'))
}

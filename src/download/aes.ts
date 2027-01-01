import { createDecipheriv } from 'node:crypto'

export function decryptAes128Cbc(data: Uint8Array, key: Uint8Array, iv: Uint8Array): Uint8Array {
  if (key.byteLength !== 16) throw new Error(`AES-128 key must be 16 bytes, got ${key.byteLength}`)
  if (iv.byteLength !== 16) throw new Error(`AES IV must be 16 bytes, got ${iv.byteLength}`)
  if (data.byteLength === 0 || data.byteLength % 16 !== 0) {
    throw new Error(`Encrypted payload length must be a multiple of 16, got ${data.byteLength}`)
  }
  const decipher = createDecipheriv('aes-128-cbc', key, iv)
  decipher.setAutoPadding(false)
  const decrypted = new Uint8Array(Buffer.concat([decipher.update(data), decipher.final()]))
  const padding = decrypted[decrypted.length - 1] ?? 0
  if (padding < 1 || padding > 16 || padding > decrypted.byteLength)
    throw new Error('Invalid PKCS7 padding after AES decryption')
  for (let i = decrypted.length - padding; i < decrypted.length; i++) {
    if (decrypted[i] !== padding) throw new Error('Invalid PKCS7 padding after AES decryption')
  }
  return decrypted.subarray(0, decrypted.length - padding)
}

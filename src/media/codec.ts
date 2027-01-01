export type Container = 'mp3' | 'aac' | 'mp4' | 'ts' | 'flac' | 'unknown'

const latin = (bytes: Uint8Array, start: number, end: number): string =>
  String.fromCharCode(...bytes.subarray(start, end))

export function detectContainer(head: Uint8Array): Container {
  if (head.byteLength >= 4 && latin(head, 0, 4) === 'fLaC') return 'flac'
  if (head.byteLength >= 8 && latin(head, 4, 8) === 'ftyp') return 'mp4'
  if (head.byteLength >= 3 && latin(head, 0, 3) === 'ID3') return 'mp3'
  if (head.byteLength >= 377 && head[0] === 0x47 && head[188] === 0x47 && head[376] === 0x47) return 'ts'
  if (head.byteLength >= 2 && head[0] === 0xff) {
    const second = head[1] ?? 0
    if ((second & 0xf6) === 0xf0) return 'aac'
    if ((second & 0xe0) === 0xe0) return 'mp3'
  }
  return 'unknown'
}

export function extensionFor(container: Container): string {
  switch (container) {
    case 'mp3':
      return '.mp3'
    case 'aac':
    case 'mp4':
    case 'ts':
      return '.m4a'
    case 'flac':
      return '.flac'
    default:
      return '.bin'
  }
}

export function needsRemux(container: Container): boolean {
  return container === 'aac' || container === 'ts' || container === 'mp4'
}

export function ffmpegInputFormat(container: Container): string | undefined {
  switch (container) {
    case 'aac':
      return 'aac'
    case 'ts':
      return 'mpegts'
    case 'mp4':
      return 'mp4'
    default:
      return undefined
  }
}

export function extensionForCodec(codec: string | undefined, container: Container): string {
  if (codec === 'flac') return '.flac'
  if (codec === 'mp3') return '.mp3'
  if (codec === 'aac' || codec === 'alac') return '.m4a'
  return extensionFor(container)
}

export function outputFormatFor(extension: string): string | undefined {
  if (extension === '.flac') return 'flac'
  if (extension === '.m4a') return 'ipod'
  return undefined
}

import { createInterface } from 'node:readline'
import { StringDecoder } from 'node:string_decoder'

export function promptText(question: string): Promise<string> {
  if (!process.stdin.isTTY) return readPipedLine()
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout })
    rl.question(question, (answer) => {
      rl.close()
      resolve(answer.trim())
    })
  })
}

export function promptHidden(question: string): Promise<string> {
  const stdin = process.stdin
  if (!stdin.isTTY || typeof stdin.setRawMode !== 'function') return readPipedLine()
  return new Promise((resolve) => {
    process.stdout.write(question)
    stdin.setRawMode(true)
    stdin.resume()
    const decoder = new StringDecoder('utf8')
    let buffer = ''
    const finish = (value: string, exitCode = 0): void => {
      stdin.setRawMode(false)
      stdin.pause()
      stdin.off('data', onData)
      process.stdout.write('\n')
      if (exitCode !== 0) process.exit(exitCode)
      resolve(value)
    }
    const onData = (chunk: Buffer): void => {
      for (const ch of decoder.write(chunk)) {
        if (ch === '\r' || ch === '\n') {
          finish(buffer)
          return
        }
        if (ch === '\u0003' || ch === '\u0004') {
          finish('', 130)
          return
        }
        if (ch === '\u007f' || ch === '\b') {
          buffer = buffer.slice(0, -1)
          continue
        }
        if (ch < ' ') continue
        buffer += ch
      }
    }
    stdin.on('data', onData)
  })
}

let buffer = ''
let ended = false
let waiting: ((line: string) => void) | undefined
let listening = false

function readPipedLine(): Promise<string> {
  if (!listening) {
    listening = true
    process.stdin.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8')
      flushLine()
    })
    process.stdin.on('end', () => {
      ended = true
      flushLine()
    })
    process.stdin.resume()
  }
  return new Promise((resolve) => {
    waiting = resolve
    flushLine()
  })
}

function flushLine(): void {
  while (waiting) {
    const index = buffer.search(/[\r\n]/)
    if (index < 0 && !ended) return
    const line = index >= 0 ? buffer.slice(0, index) : buffer
    buffer = index >= 0 ? buffer.slice(index).replace(/^[^\r\n]*\r?\n/, '') : ''
    const resolve = waiting
    waiting = undefined
    resolve(line)
  }
}

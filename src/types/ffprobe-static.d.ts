declare module 'ffprobe-static' {
  interface FFprobeStatic {
    path: string
    command: string
  }
  const ffprobe: FFprobeStatic
  export default ffprobe
}

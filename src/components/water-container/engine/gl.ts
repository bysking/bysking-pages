/**
 * 水面用的极简 WebGL 封装。
 *
 * 为什么这里不用 three：three 约 224KB gzip，而水面这一整套只有
 * 「一个全屏 quad + 一个 program + 3~4 张纹理」，用原生 WebGL 大约 100 行就够，
 * 组件因此可以在首屏直接可用，不用等 three 加载完（fx 覆盖层是延后加载的）。
 * 代价是没有 three 的材质系统兜底，所以下面每个 helper 都把「失败就返回 null /
 * 抛错」写清楚，由 pond.ts 统一决定降级。
 */

/** 编译 + 链接，任何一步失败都抛错并带上日志（调用方负责降级） */
export function createProgram(
  gl: WebGLRenderingContext,
  vertexSrc: string,
  fragmentSrc: string,
): WebGLProgram {
  const compile = (type: number, src: string): WebGLShader => {
    const shader = gl.createShader(type)
    if (!shader) throw new Error('createShader failed')
    gl.shaderSource(shader, src)
    gl.compileShader(shader)
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      const log = gl.getShaderInfoLog(shader)
      gl.deleteShader(shader)
      throw new Error(`shader 编译失败: ${log ?? '(no log)'}`)
    }
    return shader
  }

  const vs = compile(gl.VERTEX_SHADER, vertexSrc)
  const fs = compile(gl.FRAGMENT_SHADER, fragmentSrc)
  const program = gl.createProgram()
  if (!program) {
    gl.deleteShader(vs)
    gl.deleteShader(fs)
    throw new Error('createProgram failed')
  }
  gl.attachShader(program, vs)
  gl.attachShader(program, fs)
  gl.linkProgram(program)
  // 链接完成后 shader 对象就可以删了（program 已经持有编译产物）
  gl.deleteShader(vs)
  gl.deleteShader(fs)
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(program)
    gl.deleteProgram(program)
    throw new Error(`program 链接失败: ${log ?? '(no log)'}`)
  }
  return program
}

/** 把 program 里所有 uniform 位置一次取出来，省掉每帧 getUniformLocation */
export function collectUniforms<T extends string>(
  gl: WebGLRenderingContext,
  program: WebGLProgram,
  names: readonly T[],
): Record<T, WebGLUniformLocation | null> {
  const out = {} as Record<T, WebGLUniformLocation | null>
  for (const name of names) {
    // 数组 uniform 要带 [0] 后缀，调用方在名字里写清楚
    out[name] = gl.getUniformLocation(program, name)
  }
  return out
}

/**
 * 一张空纹理。
 *
 * 先用 1×1 占位：WebGL 里 sampler 绑到「没有上传过数据的纹理」上会报警告，
 * 某些实现还会让整帧变黑。真正的内容由 texImage2D 后续覆盖（尺寸也可以变，
 * 第一次上传才决定显存大小）。
 */
export function createTexture(
  gl: WebGLRenderingContext,
  unit: number,
  opts: { mipmap?: boolean } = {},
): WebGLTexture {
  const texture = gl.createTexture()
  if (!texture) throw new Error('createTexture failed')
  gl.activeTexture(gl.TEXTURE0 + unit)
  gl.bindTexture(gl.TEXTURE_2D, texture)
  if (opts.mipmap) {
    // 缩小采样用 mipmap：水面把画面拉大/缩小时不加这行会闪成马赛克
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR)
  } else {
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
  }
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
  // CLAMP_TO_EDGE 是必须的：涟漪会把采样坐标推到 uv 之外，REPEAT 会让水底的
  // 文字在边缘「绕回」成一条拼缝。
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
  gl.texImage2D(
    gl.TEXTURE_2D,
    0,
    gl.RGBA,
    1,
    1,
    0,
    gl.RGBA,
    gl.UNSIGNED_BYTE,
    new Uint8Array([0, 0, 0, 0]),
  )
  return texture
}

/** 上传一张 canvas / video 类纹理源；尺寸变化时 texImage2D 会自己重建 */
export function uploadTexture(
  gl: WebGLRenderingContext,
  unit: number,
  texture: WebGLTexture,
  source: TexImageSource,
  opts: { mipmap?: boolean } = {},
): void {
  gl.activeTexture(gl.TEXTURE0 + unit)
  gl.bindTexture(gl.TEXTURE_2D, texture)
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source)
  if (opts.mipmap) gl.generateMipmap(gl.TEXTURE_2D)
}

/** 全屏三角形条带：vertex shader 里 `attribute vec2 p` 直接用 clip space 坐标 */
export function createFullscreenQuad(gl: WebGLRenderingContext): (program: WebGLProgram) => void {
  const buffer = gl.createBuffer()
  if (!buffer) throw new Error('createBuffer failed')
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
  gl.bufferData(
    gl.ARRAY_BUFFER,
    new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]),
    gl.STATIC_DRAW,
  )

  return (program: WebGLProgram) => {
    const loc = gl.getAttribLocation(program, 'p')
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
    gl.enableVertexAttribArray(loc)
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0)
  }
}

/** 全屏 quad 的顶点着色器：把 clip space 坐标转成 uv 往下传 */
export const FULLSCREEN_VERTEX = /* glsl */ `
attribute vec2 p;
varying vec2 vUv;
void main() {
  vUv = p * 0.5 + 0.5;
  gl_Position = vec4(p, 0.0, 1.0);
}
`

"use client";

import { useEffect, useRef, useState } from "react";

/**
 * Animated blue and white shader behind every screen (WebGPU). Browsers
 * without WebGPU, and anyone who prefers reduced motion, get the soft CSS
 * blobs from the design instead. The canvas pauses when the tab is hidden.
 */

const WGSL = `
struct Uniforms {
  size: vec2<f32>,
  time: f32,
  mode: f32,
  scale: f32,
  warp: f32,
  contrast: f32,
  bands: f32,
  rotation: f32,
  lift: f32,
  softness: f32,
  grain: f32,
  vignette: f32,
  seed: f32,
  animate: f32,
  aSpeed: f32,
  aAmount: f32,
  aWaves: f32,
  color1: vec4<f32>,
  color2: vec4<f32>,
  color3: vec4<f32>,
  color4: vec4<f32>,
  color5: vec4<f32>,
};

@group(0) @binding(0) var<uniform> u: Uniforms;

fn wp_hash2(p: vec2<f32>) -> vec2<f32> {
  let q = vec2<f32>(dot(p, vec2<f32>(127.1, 311.7)), dot(p, vec2<f32>(269.5, 183.3)));
  return fract(sin(q) * 43758.5453) * 2.0 - 1.0;
}

fn wp_hash1(p: vec2<f32>) -> f32 {
  return fract(sin(dot(p, vec2<f32>(12.9898, 78.233))) * 43758.5453);
}

fn wp_noise(p: vec2<f32>) -> f32 {
  let i = floor(p);
  let f = fract(p);
  let u2 = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(dot(wp_hash2(i), f),
        dot(wp_hash2(i + vec2<f32>(1.0, 0.0)), f - vec2<f32>(1.0, 0.0)), u2.x),
    mix(dot(wp_hash2(i + vec2<f32>(0.0, 1.0)), f - vec2<f32>(0.0, 1.0)),
        dot(wp_hash2(i + vec2<f32>(1.0, 1.0)), f - vec2<f32>(1.0, 1.0)), u2.x),
    u2.y,
  );
}

fn wp_fbm(p0: vec2<f32>) -> f32 {
  var p = p0;
  var a = 0.6;
  var s = 0.0;
  for (var i = 0; i < 3; i = i + 1) {
    s = s + a * wp_noise(p);
    p = p * 2.1;
    a = a * 0.42;
  }
  return s;
}

fn wp_pal(t0: f32) -> vec3<f32> {
  let t = clamp(t0, 0.0, 1.0);
  var c = mix(u.color1.rgb, u.color2.rgb, smoothstep(0.00, 0.46, t));
  c = mix(c, u.color3.rgb, smoothstep(0.44, 0.76, t));
  c = mix(c, u.color4.rgb, smoothstep(0.74, 0.93, t));
  c = mix(c, u.color5.rgb, smoothstep(0.92, 1.00, t));
  return c;
}

fn wallpaperMain(uv01: vec2<f32>) -> vec4<f32> {
  let res = max(u.size, vec2<f32>(1.0));
  let fc = vec2<f32>(uv01.x * res.x, res.y - uv01.y * res.y);
  let uv = (fc - 0.5 * res) / res.y;

  let soft = clamp(u.softness, 0.0, 1.0);
  let sc = u.scale * (1.05 - soft * 0.55);
  let wa = u.warp * (0.35 + soft * 0.7);
  let th = radians(u.rotation);
  var uvw = uv;
  if (u.animate > 0.5) {
    let ts = u.time * u.aSpeed;
    uvw = uvw + u.aAmount * vec2<f32>(sin(ts + uv.y * u.aWaves),
                                      cos(ts * 0.77 + uv.x * u.aWaves));
  }
  let p = vec2<f32>(cos(th) * uvw.x + sin(th) * uvw.y,
                    -sin(th) * uvw.x + cos(th) * uvw.y) * sc + vec2<f32>(u.seed);

  let q = vec2<f32>(wp_fbm(p), wp_fbm(p + vec2<f32>(3.7, 1.3)));
  let r = vec2<f32>(wp_fbm(p + wa * q + vec2<f32>(1.7, 9.2)),
                    wp_fbm(p + wa * q + vec2<f32>(8.3, 2.8)));
  let f = wp_fbm(p + wa * r);

  var t: f32;
  if (u.mode < 0.5) {
    t = 0.46 + f * u.contrast * 1.9;
    let k = t - 0.78;
    if (k > 0.0) { t = 0.78 + k / (1.0 + k * 1.6); }
    t = pow(clamp(t, 0.0, 1.0), 1.35);
  } else {
    t = 0.5 + 0.5 * sin(f * 6.2831 * u.bands * 1.7 + u.seed * 2.0);
    t = pow(clamp(t, 0.0, 1.0), u.contrast);
    let k = t - 0.72;
    if (k > 0.0) { t = 0.72 + k / (1.0 + k * 0.6); }
  }

  var col = wp_pal(t + u.lift);

  let d = length(uv * vec2<f32>(0.78, 0.52));
  col = col * mix(1.0, 1.0 - smoothstep(0.1, 1.25, d), clamp(u.vignette, 0.0, 1.0));

  let gs = 1500.0 / res.y;
  let g = wp_hash1(floor(fc * gs) + u.seed * 37.0);
  col = col + vec3<f32>((g - 0.5) * clamp(u.grain, 0.0, 1.0) * 0.34 * (0.22 + dot(col, vec3<f32>(0.333, 0.333, 0.333))));

  return vec4<f32>(max(col, vec3<f32>(0.0)), 1.0);
}

struct VOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
};

@vertex
fn vs_main(@builtin(vertex_index) i: u32) -> VOut {
  var p = array<vec2<f32>, 3>(
    vec2<f32>(-1.0, -1.0),
    vec2<f32>( 3.0, -1.0),
    vec2<f32>(-1.0,  3.0),
  );
  var out: VOut;
  out.pos = vec4<f32>(p[i], 0.0, 1.0);
  let uv01 = (p[i] + vec2<f32>(1.0)) * 0.5;
  out.uv = vec2<f32>(uv01.x, 1.0 - uv01.y);
  return out;
}

@fragment
fn fs_main(in: VOut) -> @location(0) vec4<f32> {
  return wallpaperMain(in.uv);
}
`;

// Uniform layout matches the WGSL struct above.
const UNIFORMS = new Float32Array([
  0.0, 0.0, // size
  0.0, // time
  0.0, // mode
  1.05, // scale
  2.4, // warp
  1.2, // contrast
  1.0, // bands
  20.0, // rotation
  0.12, // lift
  0.6, // softness
  0.25, // grain
  0.0, // vignette
  27.0, // seed
  1.0, // animate
  0.8, // aSpeed
  0.05, // aAmount
  6.0, // aWaves
  0.0, 0.0, // padding
  0.86, 0.905, 1.0, 1.0, // #DCE7FF
  0.663, 0.769, 1.0, 1.0, // #A9C4FF
  0.298, 0.49, 1.0, 1.0, // #4C7DFF
  0.933, 0.953, 1.0, 1.0, // #EEF3FF
  1.0, 1.0, 1.0, 1.0, // white
]);

const SIZE_WORD = 0;
const TIME_WORD = 2;

function BlobFallback() {
  return (
    <div className="bg-blobs">
      <div className="blob b1" />
      <div className="blob b2" />
      <div className="blob b3" />
      <div className="blob b4" />
      <div className="blob b5" />
    </div>
  );
}

export function ShaderBackground() {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [fallback, setFallback] = useState(false);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const gpu = (navigator as any).gpu;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (!gpu || reduced) {
      queueMicrotask(() => setFallback(true));
      return;
    }

    let disposed = false;
    let frame = 0;
    let observer: ResizeObserver | null = null;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let device: any = null;

    const start = async () => {
      const adapter = await gpu.requestAdapter();
      if (!adapter) return setFallback(true);
      const dev = await adapter.requestDevice();
      if (disposed) return dev.destroy?.();
      device = dev;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const context = canvas.getContext("webgpu") as any;
      if (!context) return setFallback(true);
      const format = gpu.getPreferredCanvasFormat();
      context.configure({ device: dev, format, alphaMode: "premultiplied" });
      const shader = dev.createShaderModule({ code: WGSL });
      const pipeline = await dev.createRenderPipelineAsync({
        layout: "auto",
        vertex: { module: shader, entryPoint: "vs_main" },
        fragment: { module: shader, entryPoint: "fs_main", targets: [{ format }] },
        primitive: { topology: "triangle-list" },
      });
      if (disposed) return;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const usage = (globalThis as any).GPUBufferUsage;
      const uniforms = UNIFORMS.slice();
      const buffer = dev.createBuffer({ size: uniforms.byteLength, usage: usage.UNIFORM | usage.COPY_DST });
      const bindGroup = dev.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries: [{ binding: 0, resource: { buffer } }],
      });
      const startedAt = performance.now();
      const draw = () => {
        if (disposed) return;
        if (!document.hidden) {
          uniforms[SIZE_WORD] = canvas.width;
          uniforms[SIZE_WORD + 1] = canvas.height;
          uniforms[TIME_WORD] = (performance.now() - startedAt) / 1000;
          dev.queue.writeBuffer(buffer, 0, uniforms);
          const encoder = dev.createCommandEncoder();
          const pass = encoder.beginRenderPass({
            colorAttachments: [
              { view: context.getCurrentTexture().createView(), loadOp: "clear", storeOp: "store", clearValue: { r: 1, g: 1, b: 1, a: 1 } },
            ],
          });
          pass.setPipeline(pipeline);
          pass.setBindGroup(0, bindGroup);
          pass.draw(3);
          pass.end();
          dev.queue.submit([encoder.finish()]);
        }
        frame = requestAnimationFrame(draw);
      };
      const resize = () => {
        const rect = canvas.getBoundingClientRect();
        const scale = Math.min(window.devicePixelRatio || 1, 1.5);
        canvas.width = Math.max(1, Math.round(rect.width * scale));
        canvas.height = Math.max(1, Math.round(rect.height * scale));
      };
      observer = new ResizeObserver(resize);
      observer.observe(canvas);
      resize();
      draw();
    };

    start().catch(() => setFallback(true));
    return () => {
      disposed = true;
      cancelAnimationFrame(frame);
      observer?.disconnect();
      device?.destroy?.();
    };
  }, []);

  return (
    <div aria-hidden="true" className="bg-layer">
      {fallback ? <BlobFallback /> : <canvas ref={canvasRef} className="bg-canvas" />}
      <svg className="bg-grain">
        <filter id="bg-grain">
          <feTurbulence type="fractalNoise" baseFrequency="0.8" numOctaves={2} stitchTiles="stitch" />
          <feColorMatrix type="saturate" values="0" />
        </filter>
        <rect width="100%" height="100%" filter="url(#bg-grain)" />
      </svg>
    </div>
  );
}

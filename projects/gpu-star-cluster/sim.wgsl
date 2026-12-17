// GPU Star Cluster — WGSL compute and draw shaders.
//
// Each frame the host dispatches, in order:
//   init_particles (only on reset) → clear_density → bin_particles
//   → density_to_field → blur_h / blur_v (several times) → integrate
//   → reduce_ke → reduce_sum
// Then it draws trails: vs_full/fs_fade, vs_particle/fs_particle, vs_full/fs_present.
//
// All resources are @group(0). Binding numbers match app.js.
// The uniform block is 96 bytes; field offsets match the writes in app.js.

struct Params {
  count: u32,            // 0
  grid: u32,             // 4
  mode: u32,             // 8
  seed: u32,             // 12
  dt: f32,               // 16
  gravity: f32,          // 20
  drag: f32,             // 24
  central: f32,          // 28
  swirl: f32,            // 32
  mouse_strength: f32,   // 36
  aspect: f32,           // 40
  point_size: f32,       // 44
  mouse: vec2f,          // 48
  screen: vec2f,         // 56
  color_scale: f32,      // 64
  max_speed: f32,        // 68
  persistence: f32,      // 72
  capacity: u32,         // 76
  reduce_count: u32,     // 80
  _pad0: u32,            // 84
  _pad1: vec2f,          // 88
}

const TAU: f32 = 6.28318530718;
const MASS: f32 = 1024.0;
const GRAVITY_GAIN: f32 = 0.0075;
const MOUSE_SOFTEN: f32 = 0.055;

@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var<storage, read_write> particles: array<vec4f>;
@group(0) @binding(2) var<storage, read_write> density: array<atomic<u32>>;
@group(0) @binding(3) var<storage, read_write> field_a: array<f32>;
@group(0) @binding(4) var<storage, read_write> field_b: array<f32>;
@group(0) @binding(5) var<storage, read_write> partials: array<f32>;
@group(0) @binding(6) var<storage, read_write> energy: array<f32>;
@group(0) @binding(7) var hist: texture_2d<f32>;
@group(0) @binding(8) var frame_tex: texture_2d<f32>;
// Vertex stage can only read storage buffers, so the draw pipeline binds the
// same particle buffer again here as read-only.
@group(0) @binding(9) var<storage, read> draw_particles: array<vec4f>;

fn imod(a: i32, m: i32) -> i32 {
  let r = a % m;
  return select(r, r + m, r < 0);
}

fn wrap_axis(x: f32, half: f32) -> f32 {
  let span = max(half, 0.05) * 2.0;
  return (x + half) - span * floor((x + half) / span) - half;
}

fn rand(i: u32, salt: u32) -> f32 {
  var n = (i + 1u) * 747796405u + params.seed * 2891336453u + salt * 277803737u;
  n = (n ^ (n >> 16u)) * 2246822519u;
  n = (n ^ (n >> 13u)) * 3266489917u;
  n = n ^ (n >> 16u);
  return f32(n >> 8u) / 16777216.0;
}

fn hash_u(n: u32) -> f32 {
  var x = n * 747796405u + 2891336453u;
  x = (x ^ (x >> 16u)) * 2246822519u;
  return f32(x >> 8u) / 16777216.0;
}

fn palette(t: f32) -> vec3f {
  let a = clamp(t, 0.0, 1.0);
  let violet = vec3f(0.482, 0.361, 1.0);
  let cyan = vec3f(0.0, 0.761, 0.820);
  let yellow = vec3f(1.0, 0.788, 0.235);
  let coral = vec3f(1.0, 0.353, 0.373);
  if (a < 0.45) {
    return mix(violet, cyan, a / 0.45);
  }
  if (a < 0.78) {
    return mix(cyan, yellow, (a - 0.45) / 0.33);
  }
  return mix(yellow, coral, (a - 0.78) / 0.22);
}

@compute @workgroup_size(256)
fn clear_density(@builtin(global_invocation_id) gid: vec3u) {
  let cells = params.grid * params.grid;
  if (gid.x >= cells) { return; }
  atomicStore(&density[gid.x], 0u);
}

fn splat(cell: vec2i, w: f32) {
  if (w <= 0.0) { return; }
  let g = i32(params.grid);
  let x = imod(cell.x, g);
  let y = imod(cell.y, g);
  let q = u32(w * MASS + 0.5);
  if (q == 0u) { return; }
  atomicAdd(&density[u32(y) * params.grid + u32(x)], q);
}

fn world_to_cell(pos: vec2f) -> vec2f {
  let aspect = max(params.aspect, 0.05);
  let u = pos.x / aspect * 0.5 + 0.5;
  let v = pos.y * 0.5 + 0.5;
  return vec2f(u - floor(u), v - floor(v)) * f32(params.grid);
}

@compute @workgroup_size(256)
fn bin_particles(@builtin(global_invocation_id) gid: vec3u) {
  if (gid.x >= params.count) { return; }
  let f = world_to_cell(particles[gid.x].xy);
  let x0 = i32(floor(f.x));
  let y0 = i32(floor(f.y));
  let tx = f.x - floor(f.x);
  let ty = f.y - floor(f.y);
  splat(vec2i(x0, y0), (1.0 - tx) * (1.0 - ty));
  splat(vec2i(x0 + 1, y0), tx * (1.0 - ty));
  splat(vec2i(x0, y0 + 1), (1.0 - tx) * ty);
  splat(vec2i(x0 + 1, y0 + 1), tx * ty);
}

@compute @workgroup_size(256)
fn density_to_field(@builtin(global_invocation_id) gid: vec3u) {
  let cells = params.grid * params.grid;
  if (gid.x >= cells) { return; }
  field_a[gid.x] = f32(atomicLoad(&density[gid.x])) / MASS;
}

fn sample_a(x: i32, y: i32) -> f32 {
  let g = i32(params.grid);
  return field_a[u32(imod(y, g)) * params.grid + u32(imod(x, g))];
}

fn sample_b(x: i32, y: i32) -> f32 {
  let g = i32(params.grid);
  return field_b[u32(imod(y, g)) * params.grid + u32(imod(x, g))];
}

@compute @workgroup_size(256)
fn blur_h(@builtin(global_invocation_id) gid: vec3u) {
  let cells = params.grid * params.grid;
  if (gid.x >= cells) { return; }
  let x = i32(gid.x % params.grid);
  let y = i32(gid.x / params.grid);
  field_b[gid.x] = sample_a(x, y) * 0.40
    + (sample_a(x - 1, y) + sample_a(x + 1, y)) * 0.20
    + (sample_a(x - 2, y) + sample_a(x + 2, y)) * 0.10;
}

@compute @workgroup_size(256)
fn blur_v(@builtin(global_invocation_id) gid: vec3u) {
  let cells = params.grid * params.grid;
  if (gid.x >= cells) { return; }
  let x = i32(gid.x % params.grid);
  let y = i32(gid.x / params.grid);
  field_a[gid.x] = sample_b(x, y) * 0.40
    + (sample_b(x, y - 1) + sample_b(x, y + 1)) * 0.20
    + (sample_b(x, y - 2) + sample_b(x, y + 2)) * 0.10;
}

@compute @workgroup_size(256)
fn integrate(@builtin(global_invocation_id) gid: vec3u) {
  if (gid.x >= params.count) { return; }
  var p = particles[gid.x];
  let aspect = max(params.aspect, 0.05);
  let f = world_to_cell(p.xy);
  let x = i32(floor(f.x));
  let y = i32(floor(f.y));
  let cell_x = (2.0 * aspect) / f32(max(params.grid, 1u));
  let cell_y = 2.0 / f32(max(params.grid, 1u));
  let ddx = sample_a(x + 1, y) - sample_a(x - 1, y);
  let ddy = sample_a(x, y + 1) - sample_a(x, y - 1);
  let grad = vec2f(ddx / cell_x, ddy / cell_y) * params.gravity * GRAVITY_GAIN;
  var acc = grad - p.xy * params.central + vec2f(-grad.y, grad.x) * params.swirl;

  let delta = params.mouse - p.xy;
  let r2 = dot(delta, delta) + MOUSE_SOFTEN * MOUSE_SOFTEN;
  let inv = inverseSqrt(r2);
  acc = acc + delta * (inv * inv * inv) * params.mouse_strength;

  var vel = p.zw + acc * params.dt;
  vel = vel * exp(-params.drag * params.dt);
  let sp = length(vel);
  if (sp > params.max_speed) {
    vel = vel * (params.max_speed / sp);
  }
  var pos = p.xy + vel * params.dt;
  pos.x = wrap_axis(pos.x, aspect);
  pos.y = wrap_axis(pos.y, 1.0);
  particles[gid.x] = vec4f(pos, vel);
}

@compute @workgroup_size(256)
fn init_particles(@builtin(global_invocation_id) gid: vec3u) {
  if (gid.x >= params.capacity) { return; }
  let aspect = max(params.aspect, 0.05);
  let i = gid.x;
  var pos = vec2f(0.0);
  var vel = vec2f(0.0);
  let mode = params.mode;

  if (mode == 1u) {
    let u = max(rand(i, 1u), 0.0001);
    let a = rand(i, 2u) * TAU;
    let mag = sqrt(-2.0 * log(u)) * 0.15;
    pos = vec2f(cos(a) * aspect, sin(a)) * mag;
    vel = vec2f(rand(i, 3u) - 0.5, rand(i, 4u) - 0.5) * 0.12;
  } else if (mode == 2u) {
    let left = (i & 1u) == 0u;
    let a = rand(i, 1u) * TAU;
    let r = sqrt(rand(i, 2u)) * 0.18;
    pos = vec2f(cos(a) * aspect, sin(a)) * r;
    pos.x = pos.x + select(0.58, -0.58, left) * aspect;
    vel = vec2f(select(-0.62, 0.62, left), (rand(i, 3u) - 0.5) * 0.06);
  } else if (mode == 3u) {
    let a = rand(i, 1u) * TAU;
    let r = 0.46 + (rand(i, 2u) - 0.5) * 0.045;
    pos = vec2f(cos(a) * aspect, sin(a)) * r;
    vel = vec2f(-sin(a) * aspect, cos(a)) * (r * 0.95);
  } else {
    let a = rand(i, 1u) * TAU;
    let r = sqrt(rand(i, 2u)) * 0.78;
    pos = vec2f(cos(a) * aspect, sin(a)) * r;
    let omega = 0.42 + 0.55 * (1.0 - r);
    vel = vec2f(-sin(a) * aspect, cos(a)) * (r * omega);
    vel = vel + vec2f(rand(i, 3u) - 0.5, rand(i, 4u) - 0.5) * 0.03;
  }

  particles[i] = vec4f(pos, vel);
}

var<workgroup> scratch: array<f32, 256>;

@compute @workgroup_size(256)
fn reduce_ke(
  @builtin(global_invocation_id) gid: vec3u,
  @builtin(local_invocation_index) li: u32,
  @builtin(workgroup_id) wg: vec3u,
) {
  var v = 0.0;
  if (gid.x < params.count) {
    let vel = particles[gid.x].zw;
    v = dot(vel, vel);
  }
  scratch[li] = v;
  workgroupBarrier();
  var offset = 128u;
  loop {
    if (offset == 0u) { break; }
    if (li < offset) {
      scratch[li] = scratch[li] + scratch[li + offset];
    }
    workgroupBarrier();
    offset = offset >> 1u;
  }
  if (li == 0u) {
    partials[wg.x] = scratch[0];
  }
}

@compute @workgroup_size(256)
fn reduce_sum(@builtin(local_invocation_index) li: u32) {
  var sum = 0.0;
  let steps = (params.reduce_count + 255u) / 256u;
  for (var s = 0u; s < steps; s = s + 1u) {
    let i = s * 256u + li;
    if (i < params.reduce_count) {
      sum = sum + partials[i];
    }
  }
  scratch[li] = sum;
  workgroupBarrier();
  var offset = 128u;
  loop {
    if (offset == 0u) { break; }
    if (li < offset) {
      scratch[li] = scratch[li] + scratch[li + offset];
    }
    workgroupBarrier();
    offset = offset >> 1u;
  }
  if (li == 0u) {
    energy[0] = scratch[0];
  }
}

struct ParticleOut {
  @builtin(position) clip: vec4f,
  @location(0) local: vec2f,
  @location(1) speed: f32,
  @location(2) bright: f32,
}

const QUAD: array<vec2f, 6> = array<vec2f, 6>(
  vec2f(-1.0, -1.0), vec2f(1.0, -1.0), vec2f(-1.0, 1.0),
  vec2f(-1.0, 1.0), vec2f(1.0, -1.0), vec2f(1.0, 1.0),
);

@vertex
fn vs_particle(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> ParticleOut {
  var out: ParticleOut;
  let p = draw_particles[ii];
  let local = QUAD[vi];
  let aspect = max(params.aspect, 0.05);
  let ndc = vec2f(p.x / aspect, p.y);
  let screen = max(params.screen, vec2f(1.0));
  let tw = hash_u(ii + params.seed);
  let radius = params.point_size * (0.65 + 0.7 * tw);
  out.clip = vec4f(ndc + local * radius * (vec2f(2.0) / screen), 0.0, 1.0);
  out.local = local;
  out.speed = length(p.zw);
  out.bright = 0.55 + 0.9 * tw;
  return out;
}

@fragment
fn fs_particle(in: ParticleOut) -> @location(0) vec4f {
  let r2 = dot(in.local, in.local);
  if (r2 > 1.0) { discard; }
  let t = clamp(in.speed / max(params.color_scale, 0.05), 0.0, 1.0);
  return vec4f(palette(t) * exp(-r2 * 2.6) * in.bright, 1.0);
}

struct FullOut {
  @builtin(position) clip: vec4f,
  @location(0) uv: vec2f,
}

@vertex
fn vs_full(@builtin(vertex_index) vi: u32) -> FullOut {
  var positions = array<vec2f, 3>(
    vec2f(-1.0, -1.0),
    vec2f(3.0, -1.0),
    vec2f(-1.0, 3.0),
  );
  var out: FullOut;
  let p = positions[vi];
  out.clip = vec4f(p, 0.0, 1.0);
  // NDC y is up; texture y is down.
  out.uv = vec2f(p.x * 0.5 + 0.5, -p.y * 0.5 + 0.5);
  return out;
}

@fragment
fn fs_fade(in: FullOut) -> @location(0) vec4f {
  let dims = textureDimensions(hist);
  let coord = clamp(vec2i(in.uv * vec2f(dims)), vec2i(0), vec2i(dims) - vec2i(1));
  return vec4f(textureLoad(hist, coord, 0).rgb * params.persistence, 1.0);
}

@fragment
fn fs_present(in: FullOut) -> @location(0) vec4f {
  let dims_u = textureDimensions(frame_tex);
  let base = clamp(vec2i(in.uv * vec2f(dims_u)), vec2i(0), vec2i(dims_u) - vec2i(1));
  let c = textureLoad(frame_tex, base, 0).rgb;
  let glow = (
    textureLoad(frame_tex, base + vec2i(2, 0), 0).rgb +
    textureLoad(frame_tex, base + vec2i(-2, 0), 0).rgb +
    textureLoad(frame_tex, base + vec2i(0, 2), 0).rgb +
    textureLoad(frame_tex, base + vec2i(0, -2), 0).rgb
  ) * 0.25;
  let mapped = (c + glow * 0.45) / (vec3f(1.0) + c + glow * 0.45);
  let vig = smoothstep(0.95, 0.28, length(in.uv - vec2f(0.5)));
  let bg = vec3f(0.055, 0.047, 0.122);
  return vec4f(mapped * vig + bg * (1.0 - vig), 1.0);
}

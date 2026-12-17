# GPU Star Cluster

A browser simulation of up to 262,144 stars. Gravity, motion, and a kinetic-energy reduction run in **WebGPU compute shaders** written in WGSL. The page draws the stars into a floating-point trail buffer and shows the frame rate, with GPU compute time when the browser exposes timestamp queries.

This is a self-contained demo for this site. It does not use CUDA and it does not need a build step.

## What runs where

**On the GPU**

- Stars are scattered into a density grid with atomic adds (a particle-mesh gravity step).
- A separable blur turns that grid into a smooth potential. The gradient is the gravitational acceleration, plus a central pull, a swirl term, and an optional pointer force.
- A compute shader integrates velocity and position and wraps stars toroidally.
- A workgroup reduction sums speed² so the page can show mean speed.
- Drawing is instanced quads into an `rgba16float` target, faded and tonemapped on the way to the screen.

**On the CPU**

- Pointer, keyboard, and slider input.
- One small uniform buffer written each frame, then command encoding and queue submit.
- Readback of the timestamp pair and the single energy value for the readout.

Reset positions are generated on the GPU from a seed. The CPU does not upload a particle list.

## Run it

The page is static. From the repository root:

```bash
python3 -m http.server 8080
```

Open `http://localhost:8080/projects/gpu-star-cluster/`.

On GitHub Pages, after this folder is merged, the page is:

`https://callmemrvirtuoso.github.io/projects/gpu-star-cluster/`

Do not open `index.html` as a `file://` URL. The page fetches `sim.wgsl` from the same origin.

You need a browser with WebGPU: current Chrome or Edge, or Safari 18 or newer. Firefox still hides WebGPU behind a preference. If WebGPU is missing, or no GPU adapter is available, the page says so instead of showing a blank canvas.

## Controls

- Drag on the view to attract. Shift-drag or right-drag to repel.
- Space pauses. R resets the current preset.
- Sliders change the star count, gravity, central pull, swirl, drag, trail length, point size, and pointer force.
- Presets: spiral galaxy, globular cluster, head-on collision, orbital ring.

Color is speed: violet is slow, then cyan, yellow, and coral.
